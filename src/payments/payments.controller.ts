import { Roles } from '../roles/decorators/roles.decorator';
import {
  Controller,
  Get,
  Header,
  HttpCode,
  Post,
  Delete,
  Param,
  ParseUUIDPipe,
  Query,
  Body,
  UseGuards,
} from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { ConfirmPaymentCorrection, ReviewPaymentCorrection } from './payment-correction';
import { CancelPaymentDto, CreatePaymentDto } from './dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser, CurrentUserData } from '../auth/decorators';
import { Public } from '../auth/decorators/public.decorator';

@Controller('receipts')
export class PublicReceiptController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Public()
  @Get('public/:publicId')
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Robots-Tag', 'noindex, nofollow')
  async find(@Param('publicId') publicId: string) {
    return { data: await this.paymentsService.findPublicReceipt(publicId) };
  }
}

/**
 * Standalone payments controller for GET /payments (all payments for business)
 */
@Controller('payments')
@UseGuards(JwtAuthGuard)
export class PaymentsListController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Get()
  async findAll(@CurrentUser() user: CurrentUserData, @Query('includeCancelled') includeCancelled?: string) {
    const payments = await this.paymentsService.findAll(user.businessId, includeCancelled === 'true');
    return { data: payments };
  }
}

@Controller('invoices/:invoiceId/payments')
@UseGuards(JwtAuthGuard)
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Get('attempts/:key')
  @Header('Cache-Control', 'private, no-store')
  async findAttempt(
    @CurrentUser() user: CurrentUserData,
    @Param('invoiceId') invoiceId: string,
    @Param('key', new ParseUUIDPipe({ version: '4' })) key: string,
  ) {
    return { data: await this.paymentsService.findAttempt(user.businessId, invoiceId, key) };
  }

  /**
   * GET /invoices/:invoiceId/payments
   * List payments for an invoice
   */
  @Get()
  @Roles('admin', 'staff')
  async findAll(
    @CurrentUser() user: CurrentUserData,
    @Param('invoiceId') invoiceId: string,
  ) {
    const payments = await this.paymentsService.findByInvoice(
      user.businessId,
      invoiceId,
    );
    return { data: payments };
  }

  /**
   * GET /invoices/:invoiceId/payments/summary
   * Get payment summary
   */
  @Get('summary')
  @Roles('admin', 'staff')
  async getSummary(
    @CurrentUser() user: CurrentUserData,
    @Param('invoiceId') invoiceId: string,
  ) {
    const summary = await this.paymentsService.getSummary(
      user.businessId,
      invoiceId,
    );
    return { data: summary };
  }

  /**
   * POST /invoices/:invoiceId/payments
   * Record a payment
   */
  @Post()
  async create(
    @CurrentUser() user: CurrentUserData,
    @Param('invoiceId') invoiceId: string,
    @Body() dto: CreatePaymentDto,
  ) {
    const payment = await this.paymentsService.create(user.businessId, invoiceId, dto, user.userId);
    return { data: payment };
  }

  @Get(':id/correction/candidates')
  @Header('Cache-Control', 'private, no-store')
  correctionCandidates(
    @CurrentUser() user: CurrentUserData,
    @Param('invoiceId') invoiceId: string,
    @Param('id') id: string,
    @Query('q') q = '',
    @Query('page') page = '1',
    @Query('pageSize') pageSize = '20',
  ) {
    return this.paymentsService.correctionCandidates(user, invoiceId, id, q, Number(page), Number(pageSize));
  }

  @Get(':id/correction/requests/:requestId')
  @Header('Cache-Control', 'private, no-store')
  async correctionResult(
    @CurrentUser() user: CurrentUserData,
    @Param('invoiceId') invoiceId: string,
    @Param('id') id: string,
    @Param('requestId', new ParseUUIDPipe({ version: '4' })) requestId: string,
  ) {
    return { data: await this.paymentsService.correctionResult(user, invoiceId, id, requestId) };
  }

  @Post(':id/correction/preview')
  async previewCorrection(
    @CurrentUser() user: CurrentUserData,
    @Param('invoiceId') invoiceId: string,
    @Param('id') id: string,
    @Body() dto: ReviewPaymentCorrection,
  ) {
    return { data: await this.paymentsService.previewCorrection(user, invoiceId, id, dto) };
  }

  @Post(':id/correction')
  async correctPayment(
    @CurrentUser() user: CurrentUserData,
    @Param('invoiceId') invoiceId: string,
    @Param('id') id: string,
    @Body() dto: ConfirmPaymentCorrection,
  ) {
    return { data: await this.paymentsService.correctPayment(user, invoiceId, id, dto) };
  }

  @Post(':id/cancel')
  @HttpCode(200)
  async cancel(
    @CurrentUser() user: CurrentUserData,
    @Param('invoiceId') invoiceId: string,
    @Param('id') id: string,
    @Body() dto: CancelPaymentDto,
  ) {
    return { data: await this.paymentsService.cancel(user.businessId, invoiceId, id, user, { reason: dto?.reason }) };
  }

  // Older clients cannot supply a reason. Preserve their receipt and identify the reason as unavailable.
  @Delete(':id')
  async remove(
    @CurrentUser() user: CurrentUserData,
    @Param('invoiceId') invoiceId: string,
    @Param('id') id: string,
  ) {
    return { data: await this.paymentsService.cancel(user.businessId, invoiceId, id, user, null) };
  }
}
