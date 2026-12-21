import { Body, Controller, Get, Header, Param, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser, CurrentUserData } from '../auth/decorators';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { Roles } from '../roles/decorators/roles.decorator';
import { DrawerInput, DrawerService } from './drawer.service';
import type { ConfirmDrawerChange, DrawerChange } from './drawer-change';

@Controller('pos')
@UseGuards(JwtAuthGuard)
export class DrawerController {
  constructor(private readonly service: DrawerService) {}

  @Get('drawer-accounts')
  @Roles('cashier', 'supervisor')
  @Header('Cache-Control', 'private, no-store')
  async accounts(@CurrentUser() user: CurrentUserData, @Query('currencyCode') code?: string) {
    return { data: await this.service.accounts(user, code) };
  }

  @Get('sessions/:sessionId/drawer')
  @Roles('cashier', 'supervisor')
  @Header('Cache-Control', 'private, no-store')
  async list(@CurrentUser() user: CurrentUserData, @Param('sessionId') sessionId: string) {
    return { data: await this.service.list(user, sessionId) };
  }

  @Post('sessions/:sessionId/drawer/preview')
  @Roles('supervisor')
  @Header('Cache-Control', 'private, no-store')
  async source(@CurrentUser() user: CurrentUserData, @Param('sessionId') sessionId: string, @Body() body: DrawerInput) {
    return { data: await this.service.save(user, sessionId, body, true) };
  }

  @Post('sessions/:sessionId/drawer')
  @Roles('supervisor')
  async save(@CurrentUser() user: CurrentUserData, @Param('sessionId') sessionId: string, @Body() body: DrawerInput) {
    return { data: await this.service.save(user, sessionId, body) };
  }

  @Post('sessions/:sessionId/drawer/:id/change/preview')
  @Header('Cache-Control', 'private, no-store')
  async preview(@CurrentUser() user: CurrentUserData, @Param('sessionId') sessionId: string,
    @Param('id') id: string, @Body() body: DrawerChange) {
    return { data: await this.service.preview(user, sessionId, id, body) };
  }

  @Post('sessions/:sessionId/drawer/:id/change')
  @Header('Cache-Control', 'private, no-store')
  async change(@CurrentUser() user: CurrentUserData, @Param('sessionId') sessionId: string,
    @Param('id') id: string, @Body() body: ConfirmDrawerChange) {
    return { data: await this.service.change(user, sessionId, id, body) };
  }
}
