import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Response } from 'express';
import { ReportsService } from './reports.service';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser, CurrentUserData } from '../auth/decorators';
import { IsArray, IsBoolean, IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength, ValidateNested } from 'class-validator';
import { Type, Transform } from 'class-transformer';
import { MonthlyCloseService, type CloseRequest } from './monthly-close.service';
import { AccountTarget, CorrectInput, AssignInput, OpeningBalancesService, OpeningInput } from './opening-balances.service';
import { ConfirmTransferChange, InternalTransfersService, TransferChange, TransferInput } from './internal-transfers.service';
import { CashCountsService, CountInput, ConfirmCount } from './cash-counts.service';

class CashCountDto {
  @IsString() @MaxLength(128) accountId!: string;
  @Transform(({ obj }) => obj.amount) @Matches(/^(0|[1-9]\d{0,29})$/) amount!: string;
}

class BankBalanceDto {
  @IsString() @MaxLength(128) accountId!: string;
  @Transform(({ obj }) => obj.amount) @Matches(/^(0|-?[1-9]\d{0,29})$/) amount!: string;
}

class SaveClosureDto implements CloseRequest {
  @IsIn(['close', 'reopen']) action!: 'close' | 'reopen';
  @IsString() @Matches(/^[1-9]\d{3}-(0[1-9]|1[0-2])$/) month!: string;
  @IsUUID() requestId!: string;
  @IsString() @Matches(/^[a-f0-9]{64}$/) expectedVersion!: string;
  @Transform(({ obj }) => obj.acknowledgeWarnings) @IsOptional() @IsBoolean() acknowledgeWarnings?: boolean;
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => CashCountDto) cashCounts?: CashCountDto[];
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => BankBalanceDto) bankBalances?: BankBalanceDto[];
  @IsOptional() @IsString() @MaxLength(300) reason?: string;
}

@Controller('reports')
@UseGuards(JwtAuthGuard)
export class ReportsController {
  constructor(private readonly reportsService: ReportsService, private readonly closing: MonthlyCloseService,
    private readonly openings: OpeningBalancesService, private readonly transfers: InternalTransfersService,
    private readonly counts: CashCountsService) {}

  @Get('cash-counts/:id/available')
  @Header('Cache-Control', 'private, no-store')
  async availableCash(@CurrentUser() user: CurrentUserData, @Param('id') id: string) {
    return { data: await this.counts.available(user, id) };
  }

  @Get('cash-counts/:id')
  @Header('Cache-Control', 'private, no-store')
  async cashPosition(@CurrentUser() user: CurrentUserData, @Param('id') id: string) {
    return { data: await this.counts.get(user, id) };
  }

  @Post('cash-counts/:id/preview')
  @Header('Cache-Control', 'private, no-store')
  async previewCount(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() input: CountInput) {
    return { data: await this.counts.review(user, id, input) };
  }

  @Post('cash-counts/:id')
  async saveCount(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() input: ConfirmCount) {
    return { data: await this.counts.review(user, id, input, input) };
  }

  @Get('cash-counts/:id/requests/:key')
  @Header('Cache-Control', 'private, no-store')
  async countStatus(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Param('key', ParseUUIDPipe) key: string) {
    return { data: await this.counts.status(user, id, key) };
  }

  @Get('internal-transfers')
  @Header('Cache-Control', 'private, no-store')
  async internalTransfers(@CurrentUser() user: CurrentUserData, @Query('currencyCode') code: string) {
    return { data: await this.transfers.list(user, code) };
  }

  @Post('internal-transfers/preview')
  @Header('Cache-Control', 'private, no-store')
  async previewCashTransfer(@CurrentUser() user: CurrentUserData, @Body() dto: TransferInput) {
    return { data: await this.transfers.save(user, dto, true) };
  }

  @Post('internal-transfers')
  async saveTransfer(@CurrentUser() user: CurrentUserData, @Body() dto: TransferInput) {
    return { data: await this.transfers.save(user, dto) };
  }

  @Get(['internal-transfers/requests/:key', 'internal-transfers/:id/correction/requests/:key'])
  @Header('Cache-Control', 'private, no-store')
  async transferRequest(
    @CurrentUser() user: CurrentUserData,
    @Param('key', ParseUUIDPipe) key: string,
    @Param('id') id?: string,
  ) {
    return { data: await this.transfers.findRequest(user, key, id) };
  }

  @Post('internal-transfers/:id/correction/preview')
  async previewTransfer(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: TransferChange) {
    return { data: await this.transfers.revise(user, id, dto) };
  }

  @Post('internal-transfers/:id/correction')
  async reviseTransfer(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: ConfirmTransferChange) {
    return { data: await this.transfers.revise(user, id, dto, dto) };
  }

  @Get('cash-accounts')
  @Header('Cache-Control', 'private, no-store')
  async accounts(@CurrentUser() user: CurrentUserData, @Query('currencyCode') code: string) {
    return { data: await this.openings.accounts(user.businessId, code) };
  }

  @Post('cash-accounts/assign')
  async assign(@CurrentUser() user: CurrentUserData, @Body() dto: AssignInput) {
    return { data: await this.openings.assign(user, dto) };
  }

  @Post('cash-accounts/correction/preview')
  async previewMove(@CurrentUser() user: CurrentUserData, @Body() dto: AccountTarget) {
    return { data: await this.openings.correct(user, dto) };
  }

  @Post('cash-accounts/correction')
  async move(@CurrentUser() user: CurrentUserData, @Body() dto: CorrectInput) {
    return { data: await this.openings.correct(user, dto, dto) };
  }

  @Get('opening-balances')
  @Header('Cache-Control', 'private, no-store')
  async openingBalances(@CurrentUser() user: CurrentUserData, @Query('currencyCode') code?: string) {
    return { data: await this.openings.list(user, code) };
  }

  @Post('opening-balances')
  async saveOpening(@CurrentUser() user: CurrentUserData, @Body() dto: OpeningInput) {
    return { data: await this.openings.save(user, dto) };
  }

  @Get('monthly-close')
  @Header('Cache-Control', 'private, no-store')
  async monthlyClose(@CurrentUser() user: CurrentUserData, @Query('month') month: string) {
    return { data: await this.closing.preview(user, month) };
  }

  @Get('monthly-close/requests/:key')
  @Header('Cache-Control', 'private, no-store')
  async monthlyCloseRequest(@CurrentUser() user: CurrentUserData, @Param('key') key: string) {
    return { data: await this.closing.findRequest(user, key) };
  }

  @Get('monthly-close/:id')
  @Header('Cache-Control', 'private, no-store')
  async archive(@CurrentUser() user: CurrentUserData, @Param('id') id: string) {
    return { data: await this.closing.archive(user, id) };
  }

  @Post('monthly-close')
  async saveMonthlyClose(@CurrentUser() user: CurrentUserData, @Body() dto: SaveClosureDto) {
    return { data: await this.closing.save(user, dto) };
  }

  /**
   * GET /reports/dashboard
   * Get dashboard summary
   */
  @Get('dashboard')
  async getDashboard(@CurrentUser() user: CurrentUserData, @Query('currencyCode') currency?: string) {
    const data = await this.reportsService.getDashboard(user.businessId, currency);
    return { data };
  }

  /**
   * GET /reports/revenue
   * Get revenue report
   */
  @Get('revenue')
  async getRevenueReport(
    @CurrentUser() user: CurrentUserData,
    @Query('currencyCode') currencyCode?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    const data = await this.reportsService.getRevenueReport(user.businessId, {
      startDate, endDate, currencyCode,
    });
    return { data };
  }

  /**
   * GET /reports/aging
   * Get aging report
   */
  @Get('aging')
  async getAgingReport(@CurrentUser() user: CurrentUserData, @Query('currencyCode') currency?: string) {
    const data = await this.reportsService.getAgingReport(user.businessId, currency);
    return { data };
  }

  /**
   * GET /reports/export/invoices
   * Export invoices as CSV
   */
  @Get('export/invoices')
  @Header('Cache-Control', 'private, no-store')
  async exportInvoices(
    @CurrentUser() user: CurrentUserData,
    @Query('currencyCode') currencyCode?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('status') status?: string,
    @Query('q') search?: string,
    @Res() res?: Response,
  ) {
    const { csv, count, pendingCount } = await this.reportsService.exportInvoicesCSV(
      user.businessId,
      { startDate, endDate, status, currencyCode, search },
    );

    if (res) {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('X-Invoice-Count', String(count));
      res.setHeader('X-Invoice-Pending-Count', String(pendingCount));
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="invoices-${jakartaDateKey(new Date())}.csv"`,
      );
      return res.send(csv);
    }

    return { data: { csv, count, pendingCount } };
  }

  /**
   * GET /reports/chart-data
   * Get chart data for dashboard visualization
   */
  @Get('chart-data')
  async getChartData(
    @CurrentUser() user: CurrentUserData,
    @Query('currencyCode') currencyCode?: string,
    @Query('months') months?: string,
  ) {
    const data = await this.reportsService.getChartData(
      user.businessId,
      months ? parseInt(months, 10) : 6, currencyCode,
    );
    return { data };
  }

  /**
   * GET /reports/recent-invoices
   * Get recent invoices for dashboard
   */
  @Get('recent-invoices')
  async getRecentInvoices(
    @CurrentUser() user: CurrentUserData,
    @Query('currencyCode') currencyCode?: string,
    @Query('limit') limit?: string,
  ) {
    const data = await this.reportsService.getRecentInvoices(
      user.businessId,
      limit ? parseInt(limit, 10) : 5, currencyCode,
    );
    return { data };
  }

  /**
   * GET /reports/profit-loss
   * Profit & Loss statement
   */
  @Get('profit-loss')
  async getProfitLoss(
    @CurrentUser() user: CurrentUserData,
    @Query('currencyCode') currencyCode?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const data = await this.reportsService.getProfitLoss(user.businessId, { from, to, currencyCode });
    return { data };
  }

  /**
   * GET /reports/balance-sheet
   * Simplified balance sheet
   */
  @Get('balance-sheet')
  @Header('Cache-Control', 'private, no-store')
  async getBalanceSheet(@CurrentUser() user: CurrentUserData, @Query('currencyCode') currency?: string,
    @Query('asOf') asOf?: string) {
    const data = await this.reportsService.getBalanceSheet(user.businessId, currency, asOf);
    return { data };
  }

  /**
   * GET /reports/cash-flow
   * Cash Flow Statement
   */
  @Get('cash-flow')
  async getCashFlow(
    @CurrentUser() user: CurrentUserData,
    @Query('currencyCode') currencyCode?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const data = await this.reportsService.getCashFlowStatement(user.businessId, { from, to, currencyCode });
    return { data };
  }

  /**
   * GET /reports/general-ledger
   * General Ledger (Buku Besar)
   */
  @Get('general-ledger')
  async getGeneralLedger(
    @CurrentUser() user: CurrentUserData,
    @Query('currencyCode') currencyCode?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    const data = await this.reportsService.getGeneralLedger(user.businessId, {
      from, to, currencyCode,
      page: page ? parseInt(page, 10) : 1,
      limit: limit ? parseInt(limit, 10) : 50,
    });
    return { data };
  }
}
