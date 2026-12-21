import { BadRequestException, Controller, Get, Post, Param, Body, Query, UseGuards } from '@nestjs/common';
import { PosService } from './pos.service';
import type { ReviewInput } from './handover';
import type { SaleInput } from './sale';
import type { BarcodeInput } from './barcode';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser, CurrentUserData } from '../auth/decorators';

import { Roles } from '../roles/decorators/roles.decorator';

function shiftOwner(user: CurrentUserData) {
  return user.role === 'owner' ? undefined : user.userId;
}

@Controller('pos')
@UseGuards(JwtAuthGuard)
export class PosController {
  constructor(private readonly service: PosService) {}

  // Sessions
  @Roles('cashier', 'supervisor')
  @Get('sessions/handover')
  async handover(@CurrentUser() user: CurrentUserData, @Query('drawerAccountId') drawerAccountId: string) {
    return { data: await this.service.handover(user.businessId, drawerAccountId) };
  }

  @Post('sessions/:id/review')
  async review(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: ReviewInput) {
    return { data: await this.service.reviewSession(user.businessId, id, user.userId, dto) };
  }

  @Roles('cashier', 'supervisor')
  @Post('sessions/open')
  async openSession(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: { cashierId?: string; cashierName?: string; openingCash?: number; drawerAccountId?: string; previousSessionId?: string; handoverVersion?: string; openingReason?: string },
  ) {
    if (dto?.cashierId && dto.cashierId !== user.userId) throw new BadRequestException('Identitas kasir tidak sesuai.');
    const sessionDto = {
      cashierId: user.userId,
      cashierName: user.role === 'owner' && dto?.cashierName || user.email,
      previousSessionId: dto?.previousSessionId, handoverVersion: dto?.handoverVersion, openingReason: dto?.openingReason,
      openingCash: dto?.openingCash, drawerAccountId: dto?.drawerAccountId,
    };
    const data = await this.service.openSession(user.businessId, sessionDto);
    return { data };
  }

  @Roles('cashier', 'supervisor')
  @Post('sessions/:id/close')
  async closeSession(@CurrentUser() user: CurrentUserData, @Param('id') id: string,
    @Body() body: { closingCash?: number; closingReason?: string; expectedTotalTx?: number; expectedVersion?: string }) {
    const data = await this.service.closeSession(user.businessId, id, body?.closingCash, body?.expectedTotalTx, body?.expectedVersion, shiftOwner(user), body?.closingReason);
    return { data: user.role === 'owner' ? data : { ...data, review: null } };
  }

  @Roles('cashier', 'supervisor')
  @Get('sessions/active')
  async getActiveSession(@CurrentUser() user: CurrentUserData, @Query('cashierId') cashierId?: string) {
    if (cashierId && cashierId !== user.userId) throw new BadRequestException('Identitas kasir tidak sesuai.');
    const data = await this.service.getActiveSession(user.businessId, user.userId);
    return { data };
  }

  @Roles('cashier', 'supervisor')
  @Get('sessions')
  async getSessions(@CurrentUser() user: CurrentUserData, @Query('page') page?: number, @Query('limit') limit?: number) {
    const result = await this.service.getSessions(user.businessId, { page, limit }, shiftOwner(user));
    return user.role === 'owner' ? result : { ...result, data: result.data.map(row => ({ ...row, review: null })) };
  }

  // Transactions
  @Roles('cashier', 'supervisor')
  @Get('transactions/search')
  async searchReceipts(@CurrentUser() user: CurrentUserData, @Query('q') q: string) {
    return { data: await this.service.searchReceipts(user.businessId, q, user.role === 'cashier' ? user.userId : undefined) };
  }

  @Roles('cashier', 'supervisor')
  @Get('requests/:requestId')
  async getRequest(@CurrentUser() user: CurrentUserData, @Param('requestId') requestId: string) {
    return { data: await this.service.getRequest(user.businessId, requestId, shiftOwner(user)) };
  }

  @Roles('cashier', 'supervisor')
  @Post('sessions/:sessionId/transactions')
  async createTransaction(@CurrentUser() user: CurrentUserData, @Param('sessionId') sessionId: string, @Body() dto: SaleInput) {
    const data = await this.service.createTransaction(user.businessId, sessionId, dto, user.userId);
    return { data };
  }

  @Roles('cashier', 'supervisor')
  @Get('sessions/:sessionId/transactions')
  async getTransactions(@CurrentUser() user: CurrentUserData, @Param('sessionId') sessionId: string) {
    const data = await this.service.getTransactions(user.businessId, sessionId, shiftOwner(user));
    return { data };
  }

  // Product lookup for POS
  @Roles('cashier', 'supervisor')
  @Get('products/search')
  async searchProducts(@CurrentUser() user: CurrentUserData, @Query('q') q: string) {
    const data = await this.service.searchProducts(user.businessId, q || '');
    return { data };
  }

  @Post('products/:id/barcode')
  async setBarcode(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() input: BarcodeInput) {
    return { data: await this.service.setBarcode(user.businessId, user.userId, id, input) };
  }
}
