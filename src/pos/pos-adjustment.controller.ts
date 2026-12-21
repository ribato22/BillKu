import { Body, Controller, Get, Header, Param, Post, UseGuards } from '@nestjs/common';
import { CurrentUser, CurrentUserData } from '../auth/decorators';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { Roles } from '../roles/decorators/roles.decorator';
import { Adjustment, PosAdjustmentService, SaveAdjustment } from './pos-adjustment.service';

@Controller('pos/transactions/:id/adjustments')
@UseGuards(JwtAuthGuard)
@Roles('supervisor')
export class PosAdjustmentController {
  constructor(private readonly service: PosAdjustmentService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async detail(@CurrentUser() user: CurrentUserData, @Param('id') id: string) {
    return { data: await this.service.detail(user, id) };
  }

  @Post('preview')
  async preview(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: Adjustment) {
    return { data: await this.service.preview(user, id, dto) };
  }

  @Post()
  async save(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: SaveAdjustment) {
    return { data: await this.service.save(user, id, dto) };
  }
}
