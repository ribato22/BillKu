import { Body, Controller, Get, Header, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser, CurrentUserData } from '../auth/decorators';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PosConfirmation, PosSelection, PosUnlink } from './bank-pos.dto';
import { BankPosService } from './bank-pos.service';

@Controller('bank-reconciliation')
@UseGuards(JwtAuthGuard)
export class BankPosController {
  constructor(private readonly bank: BankPosService) {}

  @Get('qris-pending')
  @Header('Cache-Control', 'private, no-store')
  async pending(@CurrentUser() user: CurrentUserData, @Query('page') page = '1', @Query('pageSize') size = '20') {
    return { data: await this.bank.pending(user, Number(page), Number(size)) };
  }

  @Get(':id/pos-candidates')
  @Header('Cache-Control', 'private, no-store')
  async candidates(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Query('q') q = '',
    @Query('page') page = '1', @Query('pageSize') size = '20',
    @Query('qrisFrom') from?: string, @Query('qrisTo') to?: string) {
    const range = from === undefined && to === undefined ? undefined : { from: from ?? '', to: to ?? '' };
    return { data: await this.bank.candidates(user, id, q, Number(page), Number(size), range) };
  }

  @Get(':id/pos')
  @Header('Cache-Control', 'private, no-store')
  async detail(@CurrentUser() user: CurrentUserData, @Param('id') id: string) {
    return { data: await this.bank.detail(user, id) };
  }

  @Post(':id/pos/preview')
  async preview(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: PosSelection) {
    return { data: await this.bank.preview(user, id, dto) };
  }

  @Post(':id/pos')
  async match(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: PosConfirmation) {
    return { data: await this.bank.match(user, id, dto) };
  }

  @Post(':id/pos/status')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async matchStatus(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: PosConfirmation) {
    return { data: await this.bank.status(user, id, dto) };
  }

  @Post(':id/pos/unlink/status')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async unlinkStatus(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: PosUnlink) {
    return { data: await this.bank.status(user, id, dto) };
  }

  @Post(':id/pos/unlink')
  async unlink(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: PosUnlink) {
    return { data: await this.bank.unlink(user, id, dto) };
  }
}
