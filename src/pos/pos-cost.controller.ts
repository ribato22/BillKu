import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser, CurrentUserData } from '../auth/decorators';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PosCostQuery, PosCostService, PreviewPosCost, SavePosCost } from './pos-cost.service';

@Controller('pos/costs')
@UseGuards(JwtAuthGuard)
export class PosCostController {
  constructor(private readonly costs: PosCostService) {}

  @Get()
  async list(@CurrentUser() user: CurrentUserData, @Query() query: PosCostQuery) {
    return { data: await this.costs.list(user, query) };
  }

  @Post(':id/preview')
  async preview(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() body: PreviewPosCost) {
    return { data: await this.costs.preview(user, id, body) };
  }

  @Post(':id')
  async save(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() body: SavePosCost) {
    return { data: await this.costs.save(user, id, body) };
  }
}
