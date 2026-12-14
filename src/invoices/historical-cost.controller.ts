import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser, CurrentUserData } from '../auth/decorators';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { HistoricalCostQuery, PreviewHistoricalCostDto, SaveHistoricalCostDto } from './historical-cost.dto';
import { HistoricalCostService } from './historical-cost.service';

@Controller('invoices')
@UseGuards(JwtAuthGuard)
export class HistoricalCostController {
  constructor(private readonly costs: HistoricalCostService) {}

  @Get('historical-costs')
  async list(@CurrentUser() user: CurrentUserData, @Query() query: HistoricalCostQuery) {
    return { data: await this.costs.list(user.businessId, user.userId, query) };
  }

  @Get(':id/historical-costs')
  async detail(@CurrentUser() user: CurrentUserData, @Param('id') id: string) {
    return { data: await this.costs.detail(user.businessId, id, user.userId) };
  }

  @Post(':id/historical-costs/preview')
  async preview(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: PreviewHistoricalCostDto) {
    return { data: await this.costs.preview(user.businessId, id, user.userId, dto) };
  }

  @Post(':id/historical-costs')
  async save(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: SaveHistoricalCostDto) {
    return { data: await this.costs.save(user.businessId, id, user.userId, dto) };
  }
}
