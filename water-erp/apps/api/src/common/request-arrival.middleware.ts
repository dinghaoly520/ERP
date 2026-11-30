import type { NextFunction, Request, Response } from 'express';

/** 请求到达打点（2026-11-25 spec §4.1）：记下请求头到达 API 的时刻，项目管理慢接口据此计算等待预算。
 *
 *  等待上限从请求到达起算，不从任务开始起算：附件上传在轮到后台任务之前，先要花时间接收请求体和落盘
 *  （上限 500 MB），固定等一段会让大文件撞上门户代理的时限。所以这个中间件必须挂在解析请求体的中间件
 *  之前（main.ts 里 app.use(json(...)) 之前）；没挂的请求无从扣减，取整段等待上限。 */
export function markRequestArrival(req: Request, res: Response, next: NextFunction): void {
  (req as Request & { arrivedAt?: number }).arrivedAt = Date.now();
  next();
}
