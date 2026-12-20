import { Controller, Get, Post, Patch, Delete, Param, Body, Query, UseGuards, ParseIntPipe, Header, ParseUUIDPipe } from '@nestjs/common';
import { PurchaseOrdersService } from './purchase-orders.service';
import {
  CorrectPurchaseReturnDto, PreviewReturnCorrectionDto,
  CorrectPurchaseReceiptDto, CorrectReturnSettlementDto, CorrectSupplierPaymentDto, CreatePurchaseOrderDto, PurchaseReturnDto,
  ReceivePurchaseDto, SettlePurchaseReturnDto, SupplierPaymentDto, UpdatePurchaseOrderDto,
} from './dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser, CurrentUserData } from '../auth/decorators';

@Controller('purchase-orders')
@UseGuards(JwtAuthGuard)
export class PurchaseOrdersController {
  constructor(private readonly service: PurchaseOrdersService) {}

  @Get()
  async findAll(
    @CurrentUser() user: CurrentUserData,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.findAll(user.businessId, {
      status,
      page: page ? Number(page) : 1,
      limit: limit ? Number(limit) : 20,
    });
  }

  @Get('payables')
  async payables(@CurrentUser() user: CurrentUserData) {
    return { data: await this.service.payables(user.businessId) };
  }

  @Get('requests/:kind/:key')
  @Header('Cache-Control', 'private, no-store')
  async findRequest(
    @CurrentUser() user: CurrentUserData, @Param('kind') kind: string, @Param('key', new ParseUUIDPipe()) key: string,
    @Query('orderId') orderId?: string, @Query('targetId') targetId?: string, @Query('returnId') returnId?: string,
  ) {
    return { data: await this.service.findRequest(user.businessId, kind, key, { orderId, targetId, returnId }) };
  }

  @Get(':id')
  async findOne(@CurrentUser() user: CurrentUserData, @Param('id') id: string) {
    const data = await this.service.findOne(user.businessId, id);
    return { data };
  }

  @Post()
  async create(@CurrentUser() user: CurrentUserData, @Body() dto: CreatePurchaseOrderDto) {
    const data = await this.service.create(user.businessId, dto);
    return { data };
  }

  @Patch(':id')
  async update(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: UpdatePurchaseOrderDto) {
    const data = await this.service.update(user.businessId, id, dto);
    return { data };
  }

  @Delete(':id')
  async remove(@CurrentUser() user: CurrentUserData, @Param('id') id: string) {
    return this.service.remove(user.businessId, id);
  }

  @Post(':id/receive')
  async receiveStock(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: ReceivePurchaseDto) {
    const data = await this.service.receiveStock(user.businessId, id, dto);
    return { data, message: `Purchase Order ${data.orderNumber} received. Stock adjusted for tracked products.` };
  }

  @Post(':id/payments')
  async paySupplier(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: SupplierPaymentDto) {
    return { data: await this.service.paySupplier(user.businessId, id, dto) };
  }

  @Post(':id/payments/:paymentId/corrections')
  async correctSupplierPayment(
    @CurrentUser() user: CurrentUserData, @Param('id') id: string, @Param('paymentId') paymentId: string,
    @Body() dto: CorrectSupplierPaymentDto,
  ) {
    return { data: await this.service.correctSupplierPayment(user.businessId, id, paymentId, dto) };
  }

  @Post(':id/receipts/:receiptItemId/corrections')
  async correctReceipt(
    @CurrentUser() user: CurrentUserData, @Param('id') id: string,
    @Param('receiptItemId', ParseIntPipe) receiptItemId: number,
    @Body() dto: CorrectPurchaseReceiptDto,
  ) {
    return { data: await this.service.correctReceipt(user.businessId, id, receiptItemId, dto) };
  }

  @Post(':id/receipts/:receiptItemId/returns')
  async returnPurchase(
    @CurrentUser() user: CurrentUserData, @Param('id') id: string,
    @Param('receiptItemId', ParseIntPipe) receiptItemId: number, @Body() dto: PurchaseReturnDto,
  ) {
    return { data: await this.service.returnPurchase(user.businessId, id, receiptItemId, dto) };
  }

  @Post(':id/returns/:returnId/corrections/preview')
  @Header('Cache-Control', 'private, no-store')
  async previewReturnCorrection(
    @CurrentUser() user: CurrentUserData, @Param('id') id: string,
    @Param('returnId') returnId: string, @Body() dto: PreviewReturnCorrectionDto,
  ) {
    return { data: await this.service.previewReturnCorrection(user.businessId, id, returnId, dto) };
  }

  @Post(':id/returns/:returnId/corrections')
  async correctReturn(
    @CurrentUser() user: CurrentUserData, @Param('id') id: string,
    @Param('returnId') returnId: string, @Body() dto: CorrectPurchaseReturnDto,
  ) {
    return { data: await this.service.correctReturn(user.businessId, id, returnId, dto) };
  }

  @Post(':id/returns/:returnId/settle')
  async settleReturn(
    @CurrentUser() user: CurrentUserData, @Param('id') id: string,
    @Param('returnId') returnId: string, @Body() dto: SettlePurchaseReturnDto,
  ) {
    return { data: await this.service.settleReturn(user.businessId, id, returnId, dto) };
  }

  @Post(':id/returns/:returnId/settlements/:settlementId/corrections')
  async correctReturnSettlement(
    @CurrentUser() user: CurrentUserData, @Param('id') id: string, @Param('returnId') returnId: string,
    @Param('settlementId') settlementId: string, @Body() dto: CorrectReturnSettlementDto,
  ) {
    return { data: await this.service.correctReturnSettlement(user.businessId, id, returnId, settlementId, dto) };
  }
}
