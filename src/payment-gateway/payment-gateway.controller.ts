import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  UseGuards,
  Req,
  HttpCode,
  Headers,
  Header,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { Public } from '../auth/decorators/public.decorator';
import { PaymentGatewayService } from './payment-gateway.service';
import { CreateGatewayConfigDto, UpdateGatewayConfigDto, CreatePaymentLinkDto } from './dto';
import { PaymentGatewayProvider } from '@prisma/client';

interface AuthRequest extends Request {
  user: { businessId: string; userId: string };
}

@Controller()
export class PaymentGatewayController {
  constructor(private readonly paymentGatewayService: PaymentGatewayService) {}

  // ============== Gateway Config Endpoints ==============

  @Get('payment-gateway/config')
  @UseGuards(JwtAuthGuard)
  async getConfigs(@Req() req: AuthRequest) {
    return this.paymentGatewayService.getConfigs(req.user.businessId);
  }

  @Get('payment-gateway/providers')
  @UseGuards(JwtAuthGuard)
  getSupportedProviders() {
    return {
      supported: this.paymentGatewayService.getSupportedProviders(),
      all: Object.values(PaymentGatewayProvider),
    };
  }

  @Post('payment-gateway/config')
  @UseGuards(JwtAuthGuard)
  async createConfig(@Req() req: AuthRequest, @Body() dto: CreateGatewayConfigDto) {
    return this.paymentGatewayService.createConfig(req.user.businessId, dto);
  }

  @Patch('payment-gateway/config/:id')
  @UseGuards(JwtAuthGuard)
  async updateConfig(
    @Req() req: AuthRequest,
    @Param('id') id: string,
    @Body() dto: UpdateGatewayConfigDto,
  ) {
    return this.paymentGatewayService.updateConfig(req.user.businessId, id, dto);
  }

  @Delete('payment-gateway/config/:id')
  @UseGuards(JwtAuthGuard)
  async deleteConfig(@Req() req: AuthRequest, @Param('id') id: string) {
    return this.paymentGatewayService.deleteConfig(req.user.businessId, id);
  }

  // ============== Payment Link Endpoints ==============

  @Get('payment-gateway/recovery')
  @UseGuards(JwtAuthGuard)
  @Header('Cache-Control', 'private, no-store')
  async recovery(@Req() req: AuthRequest) {
    return { data: await this.paymentGatewayService.listRecovery(req.user.businessId, req.user.userId) };
  }

  @Post('payment-gateway/recovery/:linkId/check')
  @UseGuards(JwtAuthGuard)
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async check(@Req() req: AuthRequest, @Param('linkId') linkId: string) {
    return { data: await this.paymentGatewayService.checkSettlement(linkId, { type: 'owner',
      businessId: req.user.businessId, userId: req.user.userId }) };
  }

  @Get('payment-gateway/pending')
  @UseGuards(JwtAuthGuard)
  @Header('Cache-Control', 'private, no-store')
  async listPending(@Req() req: AuthRequest) {
    return { data: await this.paymentGatewayService.listPending(req.user.businessId, req.user.userId) };
  }

  @Post('payment-gateway/pending/:linkId/retry')
  @UseGuards(JwtAuthGuard)
  @HttpCode(200)
  async retryPending(@Req() req: AuthRequest, @Param('linkId') linkId: string) {
    return { data: await this.paymentGatewayService.retryPending(req.user.businessId, req.user.userId, linkId) };
  }

  @Post('invoices/:invoiceId/payment-link')
  @UseGuards(JwtAuthGuard)
  async createPaymentLink(
    @Req() req: AuthRequest,
    @Param('invoiceId') invoiceId: string,
    @Body() dto: CreatePaymentLinkDto,
  ) {
    return this.paymentGatewayService.createPaymentLink(req.user.businessId, invoiceId, dto);
  }

  @Get('invoices/:invoiceId/payment-link')
  @UseGuards(JwtAuthGuard)
  async getPaymentLink(
    @Req() req: AuthRequest,
    @Param('invoiceId') invoiceId: string,
  ) {
    return this.paymentGatewayService.getPaymentLink(req.user.businessId, invoiceId);
  }

  @Delete('payment-links/:id')
  @UseGuards(JwtAuthGuard)
  async cancelPaymentLink(@Req() req: AuthRequest, @Param('id') id: string) {
    return this.paymentGatewayService.cancelPaymentLink(req.user.businessId, id);
  }
}

// Separate controller for public webhook endpoints
@Controller('webhooks')
export class WebhookController {
  constructor(private readonly paymentGatewayService: PaymentGatewayService) {}

  @Post('midtrans')
  @HttpCode(200)
  async midtransWebhook(@Body() payload: unknown) {
    return this.paymentGatewayService.processWebhook(PaymentGatewayProvider.MIDTRANS, payload);
  }

  @Post('xendit')
  @HttpCode(200)
  async xenditWebhook(
    @Body() payload: unknown,
    @Headers('x-callback-token') signature?: string,
  ) {
    return this.paymentGatewayService.processWebhook(
      PaymentGatewayProvider.XENDIT,
      payload,
      signature,
    );
  }

  @Post('doku')
  @HttpCode(200)
  async dokuWebhook(
    @Body() payload: unknown,
    @Headers('signature') signature?: string,
  ) {
    return this.paymentGatewayService.processWebhook(
      PaymentGatewayProvider.DOKU,
      payload,
      signature,
    );
  }
}

// Public controller for customer payment page
@Controller('pay')
export class PublicPaymentController {
  constructor(private readonly paymentGatewayService: PaymentGatewayService) {}

  // A customer has no business session. The service requires the same
  // unrevoked, unexpired bearer link as the public checkout.
  @Public()
  @Post(':linkId/check')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Robots-Tag', 'noindex, nofollow')
  async checkSettlement(@Param('linkId') linkId: string) {
    return { data: await this.paymentGatewayService.checkSettlement(linkId, { type: 'customer' }) };
  }

  @Get(':linkId')
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Robots-Tag', 'noindex, nofollow')
  async getPaymentDetails(@Param('linkId') linkId: string) {
    return this.paymentGatewayService.getPaymentLinkById(linkId);
  }
}
