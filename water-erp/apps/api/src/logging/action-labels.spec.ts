import { Controller, Get } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { ACTION_LABEL_OVERRIDES, API_OPERATION_METADATA_KEY, normalizeRoutePattern, resolveActionLabel } from './action-labels';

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
      'GET /api/platform-push/pending',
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
      'POST /api/tender-sample',
      'POST /api/work-arrangements/daily-plan/refresh',
    ]);
  });
});
