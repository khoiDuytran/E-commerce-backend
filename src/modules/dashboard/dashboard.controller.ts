import { Controller, Get, UseGuards } from '@nestjs/common';
import { DashboardService } from './dashboard.service.js';
import { Roles } from '../../decorator/customize.js';
import { UserRole } from '../../common/enums/user-role.enum.js';
import { RolesGuard } from '../../auth/passport/roles.guard.js';
import { CacheService } from '../../core/cache/cache.service.js';

// Thống kê quét toàn bộ đơn hàng: cache ngắn, chấp nhận số liệu trễ tối đa 30 giây
const STATS_CACHE_TTL_SECONDS = 30;

@Controller('dashboard')
export class DashboardController {
  constructor(
    private readonly dashboardService: DashboardService,
    private readonly cacheService: CacheService,
  ) {}

  @Get('stats')
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN)
  getStats() {
    return this.cacheService.getOrSet(
      'dashboard:stats',
      STATS_CACHE_TTL_SECONDS,
      () => this.dashboardService.getStats(),
    );
  }
}

