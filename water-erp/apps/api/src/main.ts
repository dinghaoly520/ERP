import { NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import * as cookieParser from 'cookie-parser';
import { json, urlencoded } from 'express';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { createAppLogger, redirectConsoleToLogger } from './logging/app-logger';
import { assertFieldSecretForProduction } from './common/crypto/sm-field-crypto';
import { ensurePortFree } from './common/port-preflight';
import { assertKmsSecretForProduction } from './common/crypto/envelope-crypto';
import { parseFlexibleDate } from './common/parse-date.util';
import { markRequestArrival } from './common/request-arrival.middleware';
import { createShutdownHandler, installGracefulShutdown } from './common/graceful-shutdown';
import {
  configureHttpServerTimeouts,
  parseTrustProxy,
} from './common/trust-proxy.util';
import { PORTS } from '@water-erp/config';

// 统一行格式的日志器：全库 `new Logger(…)` 都经 overrideLogger 落到它上面，裸 console.* 也转交过来
const appLogger = createAppLogger('api');
Logger.overrideLogger(appLogger);
redirectConsoleToLogger();

// 全局未捕获异常/拒绝 —— 记录崩溃原因，避免静默退出
const crashLogger = new Logger('ProcessCrash');
process.on('uncaughtException', (err) => {
  crashLogger.error(`未捕获异常: ${err.message}`, err.stack);
  // 不 process.exit — 让 NestJS 自行处理
});
process.on('unhandledRejection', (reason) => {
  crashLogger.error(`未处理的 Promise 拒绝: ${reason}`, (reason as Error)?.stack);
});

// 停机信号（2026-12-18）：容器里的接口是 1 号进程，不接信号的话 docker stop 每次都要等满宽限期再强杀。
// 在创建应用之前就接上——启动途中被停也直接退出；应用建出来后先关服务再退，超过 8 秒没关完就直接退。
let currentApp: INestApplication | null = null;
installGracefulShutdown(
  process,
  createShutdownHandler({
    close: async () => { await currentApp?.close(); },
    logger: new Logger('Shutdown'),
  }),
);

function corsOrigins(): string[] {
  // 生产通过 CORS_ORIGINS 逗号分隔配置真实域名；未设置时回退到本地门户端口
  const envOrigins = process.env.CORS_ORIGINS;
  if (envOrigins) {
    return envOrigins.split(',').map((o) => o.trim()).filter(Boolean);
  }
  const origins: string[] = [];
  for (const port of Object.values(PORTS)) {
    origins.push(`http://localhost:${port}`, `http://127.0.0.1:${port}`);
  }
  return origins;
}

async function bootstrap() {
  // 敏感字段国密加密主密钥守卫（等保+密评）：生产缺失/<32 字符拒绝启动（口径同 JWT_SECRET）
  assertFieldSecretForProduction();
  // KMS 主密钥守卫（2026-10-12）：信封包裹/招标文件/通用上传密封共用，缺失拒绝启动
  assertKmsSecretForProduction();

  // 关闭 NestJS 内置 bodyParser（默认 json 上限仅 100kb），改用显式上限，
  // 否则 OCR 证件识别等 base64 图片请求（>75KB 原图即超限）会在进入 handler 前被 413 拒绝。
  const app = await NestFactory.create(AppModule, { bodyParser: false, logger: appLogger });
  currentApp = app; // 停机处理关的是它（见文件顶部）
  const logger = new Logger('Bootstrap');
  const bodyLimit = process.env.HTTP_BODY_LIMIT || '10mb';
  // 请求到达打点（2026-11-25）：项目管理慢接口的等待预算从请求头到达起算，须早于一切请求体解析
  app.use(markRequestArrival);
  app.use(json({ limit: bodyLimit }));
  app.use(urlencoded({ extended: true, limit: bodyLimit }));

  // 信任代理头（X-Forwarded-For 等），使 req.ip 返回真实客户端 IP。
  // 反代后须设 TRUST_PROXY=1（信任一跳），否则 req.ip 显示为代理 IP，限流/审计失真。
  // 注意：process.env 均为字符串，须转为数字/布尔，否则 Express 5 compileTrust 不识别 `'1'`。
  const trustProxy = parseTrustProxy(process.env.TRUST_PROXY);
  app.getHttpAdapter().getInstance().set('trust proxy', trustProxy);
  logger.log(`Trust proxy: ${String(trustProxy)} (${typeof trustProxy})`);

  app.setGlobalPrefix('api');
  app.use(cookieParser());
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));

  // 安全响应头：HSTS（需 HTTPS 生效）、X-Frame-Options（防点击劫持）、
  // X-Content-Type-Options（防 MIME 嗅探）、CSP（XSS 纵深）。
  // CSP 起步宽松（unsafe-inline），生产隐藏 Swagger 后再迭代收紧。
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", "'unsafe-inline'"], // Swagger UI 内联；生产隐藏 Swagger 后可收紧
          styleSrc: ["'self'", "'unsafe-inline'"], // Tailwind v4 内联样式
          imgSrc: ["'self'", 'data:', 'blob:', 'https:'], // MinIO / data URI
          fontSrc: ["'self'", 'data:'],
          connectSrc: ["'self'", 'https:', 'wss:', 'ws:'], // WebSocket + API
          mediaSrc: ["'self'", 'blob:', 'https:'], // 视频背景
          frameSrc: ["'self'"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
          upgradeInsecureRequests: [], // HSTS 配套
        },
      },
      crossOriginEmbedderPolicy: false, // 避免破坏跨域资源嵌入
    }),
  );

  // 开发/测试环境允许任意跨域来源（局域网设备访问）；
  // 生产环境仅允许 CORS_ORIGINS 或 fallback localhost 列表。
  const isProduction = process.env.NODE_ENV === 'production';
  const corsOrigin = isProduction
    ? corsOrigins()
    : (origin: string | undefined, cb: (err: Error | null, allow: boolean) => void) => {
        // 允许 localhost、127.0.0.1、局域网 IP（192.168./10./172.16-31.）及任意 origin
        cb(null, true);
      };
  app.enableCors({
    origin: corsOrigin,
    credentials: true,
  });
  if (isProduction) {
    logger.log(`CORS origins: ${corsOrigins().join(', ')}`);
  } else {
    logger.log('CORS: all origins allowed (non-production mode)');
  }

  // Swagger API 文档 —— 仅非生产环境挂载，生产隐藏避免接口面泄露
  if (process.env.NODE_ENV !== 'production') {
    const config = new DocumentBuilder()
      .setTitle('智慧水发·招采ERP系统')
      .setDescription('四川省水利发展集团有限公司电子招标采购平台 API 文档')
      .setVersion('1.0')
      .addCookieAuth('token')
      .build();
    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api/docs', app, document);
  }

  const port = process.env.PORT || PORTS.api;
  // dev 叠树防护（2026-10-16）：listen 前预检——端口被占（残树/并行实例）快速失败退出，
  // 杜绝 EADDRINUSE 下 bootstrap 挂起成半死子进程；恢复口径 pnpm dev:kill && pnpm dev
  try {
    await ensurePortFree(port);
  } catch {
    logger.error(`端口 ${port} 已被占用——存在残留实例或并行启动，请先执行 pnpm dev:kill 后重试`);
    process.exit(1);
  }
  await app.listen(port);
  const httpTimeouts = configureHttpServerTimeouts(app.getHttpServer());
  logger.log(
    `API running on http://localhost:${port} ` +
      `(requestTimeout=${httpTimeouts.requestTimeout}ms, keepAliveTimeout=${httpTimeouts.keepAliveTimeout}ms)`,
  );
  // 时区口径自检（2026-11-09 生产 +8h 实录）：业务墙上时间按北京时间(+8)解析、与宿主时区解耦。
  // 启动即跑真实解析器——生产日志一眼判定所跑构建是否含修复（462cb58b 期望 06:30:00.000Z；
  // 出现 14:30:00.000Z = 旧构建在跑，dist 未重建）。
  const tzProbe = parseFlexibleDate('2026年11月20日14:30');
  const hostOffset = -new Date().getTimezoneOffset() / 60;
  logger.log(
    `时区自检：宿主 TZ=${process.env.TZ || '(系统默认)'} 偏移 ${hostOffset >= 0 ? '+' : ''}${hostOffset}h；` +
      `parseFlexibleDate("2026年11月20日14:30") → ${tzProbe?.toISOString() ?? 'null'}（期望 2026-11-20T06:30:00.000Z）`,
  );
  if (process.env.NODE_ENV !== 'production') {
    logger.log(`Swagger docs at http://localhost:${port}/api/docs`);
  }
}
bootstrap();
