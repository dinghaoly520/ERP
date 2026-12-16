import { Controller, Get } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import * as fs from 'fs';
import * as path from 'path';
import { ACTION_LABEL_OVERRIDES, API_OPERATION_METADATA_KEY, ROUTE_MODULE_LABELS, logRowLabel, normalizeRoutePattern, resolveActionLabel, routeSubjectLabel } from './action-labels';

describe('一条请求记录的中文说法（慢接口榜、最近错误明细用）', () => {
  it('先按路由模式找中文动作名或所属功能，再按实际路径找；没有请求元信息也能按路径说出功能', () => {
    expect(logRowLabel('GET', '/api/work-arrangements/daily-plan', { action: '今日安排', route: '/work-arrangements/daily-plan' })).toBe('今日安排');
    expect(logRowLabel('GET', '/api/work-arrangements', { action: null, route: '/work-arrangements' })).toBe('工作安排列表'); // 纠偏表里的中文动作名
    expect(logRowLabel('POST', '/api/knowledge/k1/files', { action: null, route: '/knowledge/:id/files' })).toBe('知识库');
    expect(logRowLabel('GET', '/api/upload/files/nope', null)).toBe('文件上传下载');
  });

  it('请求当时记下的动作名（接口摘要）不用——那是写给开发看的，只取所属功能', () => {
    expect(logRowLabel('GET', '/api/expert/projects/p1/room-code', { action: '评标室口令查询（2026-09-20 spec §4）：:3007 主持人矩阵展示', route: '/expert/projects/:projectId/room-code' })).toBe('专家评标');
    expect(logRowLabel('GET', '/api/auth/admin/accounts/suppliers', { action: '供应商账号列表（只读视图，账号管理按公司分组用；带最近登录 IP）', route: '/auth/admin/accounts/suppliers' })).toBe('登录与账号');
  });

  it('都看不出是哪个功能时返回 null', () => {
    expect(logRowLabel('GET', '/api/nope-xyz', { action: 'x', route: '/nope-xyz' })).toBeNull();
    expect(logRowLabel('GET', '/api/nope-xyz', undefined)).toBeNull();
    expect(logRowLabel('GET', '/api/thing/x', { action: 'List things', route: '/thing/:id' })).toBeNull();
  });
});

describe('路由所属功能的中文名（系统健康页的报错榜、慢接口榜、最近错误用）', () => {
  it('有中文动作名的路由先说动作；没有的说所属功能——按路径第一段找', () => {
    // 纠偏表里有的
    expect(routeSubjectLabel('GET', '/api/project-management')).toBe('项目列表');
    // 指标里的路由模式不带 /api 前缀
    expect(routeSubjectLabel('POST', '/expert-admin/ocr-intake')).toBe('专家管理');
    // 操作日志里是带编号的实际路径
    expect(routeSubjectLabel('POST', '/api/knowledge/cmx2krmqg002luu9bzfsertjr/files')).toBe('知识库');
    expect(routeSubjectLabel('PATCH', '/api/auth/admin/accounts/u1')).toBe('登录与账号');
  });

  it('路径第一段对不上任何功能、或没有路径时返回 undefined——调用方显示原始路径', () => {
    expect(routeSubjectLabel('GET', '/api/does-not-exist-xyz')).toBeUndefined();
    expect(routeSubjectLabel('GET', undefined)).toBeUndefined();
    expect(routeSubjectLabel('GET', '')).toBeUndefined();
    expect(routeSubjectLabel('GET', '/api')).toBeUndefined();
  });

  it('每个控制器前缀的第一段都有功能中文名——新增控制器时在这里补一行', () => {
    const root = path.resolve(__dirname, '..');
    const seen = new Set<string>();
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(full); continue; }
        if (!entry.name.endsWith('.controller.ts') || entry.name.endsWith('.spec.ts')) continue;
        for (const m of fs.readFileSync(full, 'utf8').matchAll(/@Controller\(\s*(['"`])([^'"`]+)\1/g)) {
          seen.add(m[2].split('/')[0]);
        }
      }
    };
    walk(root);
    expect(seen.size).toBeGreaterThan(30); // 防止扫描口径失效后空集恒真
    const missing = [...seen].filter((seg) => !Object.prototype.hasOwnProperty.call(ROUTE_MODULE_LABELS, seg)).sort();
    expect(missing).toEqual([]);
  });
});

@Controller('thing')
class ProbeController {
  @ApiOperation({ summary: '真实摘要' })
  @Get(':id')
  one() {}
}

describe('中文动作名三级来源（设计稿 6.6）', () => {
  it('元信息键钉在真实的 @ApiOperation 装饰器上', () => {
    expect(Reflect.getMetadata(API_OPERATION_METADATA_KEY, ProbeController.prototype.one)).toMatchObject({ summary: '真实摘要' });
  });

  it('纠偏表优先于摘要，其次取摘要，都没有返回 undefined', () => {
    expect(resolveActionLabel('GET', '/api/project-management', 'List projects')).toBe('项目列表');
    expect(resolveActionLabel('GET', '/api/expert/projects', undefined)).toBe('我的评标项目列表');
    expect(resolveActionLabel('GET', '/api/expert/projects/:projectId', undefined)).toBe('评标项目详情');
    expect(resolveActionLabel('GET', '/api/thing/:id', '真实摘要')).toBe('真实摘要');
    expect(resolveActionLabel('GET', '/api/time', undefined)).toBe('服务器时间');
    expect(resolveActionLabel('GET', '/api/nope', undefined)).toBeUndefined();
    expect(resolveActionLabel('GET', '/api/nope', '')).toBeUndefined();
  });

  it('路由归一：补 /api 前缀、去结尾斜杠', () => {
    expect(normalizeRoutePattern('/api/project-management/')).toBe('/api/project-management');
    expect(normalizeRoutePattern('user-settings')).toBe('/api/user-settings');
    expect(normalizeRoutePattern(undefined)).toBeUndefined();
  });

  it('纠偏表覆盖设计稿附录 B 的全部路由，另加保存个人设置', () => {
    expect(Object.keys(ACTION_LABEL_OVERRIDES).sort()).toEqual([
      'GET /api/expert-admin/demand-rep-directory',
      'GET /api/expert/profile/contact-check',
      'GET /api/expert/projects',
      'GET /api/expert/projects/:projectId',
      'GET /api/expert/projects/:projectId/my-scores',
      'GET /api/knowledge',
      'GET /api/opening-hall/:projectId/messages',
      'GET /api/procurements',
      'GET /api/project-management',
      'GET /api/project-management/project-attributions',
      'GET /api/supplier-portal/award-letters',
      'GET /api/supplier-portal/bid-projects',
      'GET /api/supplier-portal/bid-projects/:id',
      'GET /api/supplier-portal/contracts',
      'GET /api/supplier-portal/dashboard-stats',
      'GET /api/supplier-portal/profile',
      'GET /api/supplier-portal/status',
      'GET /api/tender-review/review/stats/today',
      'GET /api/tender-review/rules',
      'GET /api/time',
      'GET /api/user-settings',
      'GET /api/work-arrangements',
      'GET /api/work-arrangements/daily-plan',
      'GET /api/work-arrangements/portrait',
      'PATCH /api/user-settings',
      'POST /api/project-management/:id/qualification-clauses/extract',
      'POST /api/supplier-portal/bid-projects/:id/qualification-clauses/check', // 2026-12-11 资格条款流：供应商端检验
      'POST /api/tender-sample',
      'POST /api/work-arrangements/daily-plan/refresh',
    ]);
  });
});
