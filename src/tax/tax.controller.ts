import { Controller, Get, Query, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';
import { TaxService } from './tax.service';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser, CurrentUserData } from '../auth/decorators';

@Controller('tax')
@UseGuards(JwtAuthGuard)
export class TaxController {
  constructor(private readonly taxService: TaxService) {}

  /**
   * GET /tax/summary
   * PPN Tax Summary with monthly breakdown
   */
  @Get('summary')
  async getTaxSummary(
    @CurrentUser() user: CurrentUserData,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('currencyCode') currencyCode?: string,
  ) {
    const data = await this.taxService.getTaxSummary(user.businessId, { from, to, currencyCode });
    return { data };
  }

  /**
   * GET /tax/efaktur-export
   * Export FK and OF records using the same filters as the VAT summary.
   */
  @Get('efaktur-export')
  async exportEFaktur(
    @CurrentUser() user: CurrentUserData,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Res() res?: Response,
    @Query('currencyCode') currencyCode?: string,
    @Query('expectedVersion') expectedVersion?: string,
  ) {
    const result = await this.taxService.generateEFakturCSV(user.businessId, { from, to, currencyCode, expectedVersion });

    if (res) {
      const suffix = result.currencyCode === 'IDR' ? '' : '-' + result.currencyCode;
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="efaktur${suffix}-${jakartaDateKey(new Date())}.csv"`,
      );
      return res.send(result.csv);
    }

    return { data: result };
  }
}
