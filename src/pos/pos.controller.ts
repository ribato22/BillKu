import { BadRequestException, Controller, Get, Post, Param, Body, Query, UseGuards } from '@nestjs/common';
import { PosService } from './pos.service';
import type { SaleInput } from './sale';
import type { BarcodeInput } from './barcode';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser, CurrentUserData } from '../auth/decorators';

@Controller('pos')
@UseGuards(JwtAuthGuard)
export class PosController {
  constructor(private readonly service: PosService) {}

  // Sessions
  @Post('sessions/open')
  async openSession(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: { cashierId?: string; cashierName?: string; openingCash?: number },
  ) {
    if (dto?.cashierId && dto.cashierId !== user.userId) throw new BadRequestException('Identitas kasir tidak sesuai.');
    const sessionDto = {
      cashierId: user.userId,
      cashierName: dto?.cashierName || user.email,
      openingCash: dto?.openingCash,
    };
    const data = await this.service.openSession(user.businessId, sessionDto);
    return { data };
  }

  @Post('sessions/:id/close')
  async closeSession(@CurrentUser() user: CurrentUserData, @Param('id') id: string,
    @Body() body: { closingCash?: number; expectedTotalTx?: number; expectedVersion?: string }) {
    const data = await this.service.closeSession(user.businessId, id, body?.closingCash, body?.expectedTotalTx, body?.expectedVersion);
    return { data };
  }

  @Get('sessions/active')
  async getActiveSession(@CurrentUser() user: CurrentUserData, @Query('cashierId') cashierId?: string) {
    if (cashierId && cashierId !== user.userId) throw new BadRequestException('Identitas kasir tidak sesuai.');
    const data = await this.service.getActiveSession(user.businessId, user.userId);
    return { data };
  }

  @Get('sessions')
  async getSessions(@CurrentUser() user: CurrentUserData, @Query('page') page?: number, @Query('limit') limit?: number) {
    return this.service.getSessions(user.businessId, { page, limit });
  }

  // Transactions
  @Get('transactions/search')
  async searchReceipts(@CurrentUser() user: CurrentUserData, @Query('q') q: string) {
    return { data: await this.service.searchReceipts(user.businessId, q) };
  }

  @Get('requests/:requestId')
  async getRequest(@CurrentUser() user: CurrentUserData, @Param('requestId') requestId: string) {
    return { data: await this.service.getRequest(user.businessId, requestId) };
  }

  @Post('sessions/:sessionId/transactions')
  async createTransaction(@CurrentUser() user: CurrentUserData, @Param('sessionId') sessionId: string, @Body() dto: SaleInput) {
    const data = await this.service.createTransaction(user.businessId, sessionId, dto);
    return { data };
  }

  @Get('sessions/:sessionId/transactions')
  async getTransactions(@CurrentUser() user: CurrentUserData, @Param('sessionId') sessionId: string) {
    const data = await this.service.getTransactions(user.businessId, sessionId);
    return { data };
  }

  // Product lookup for POS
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
