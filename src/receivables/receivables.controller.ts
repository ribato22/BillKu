import { Roles } from '../roles/decorators/roles.decorator';
import {
  Controller,
  Get,
  Param, Post, Query,
  UseGuards,
} from '@nestjs/common';
import { ReceivablesService } from './receivables.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser, CurrentUserData } from '../auth/decorators';

@Controller('receivables')
@UseGuards(JwtAuthGuard)
export class ReceivablesController {
  constructor(private readonly receivablesService: ReceivablesService) {}

  /**
   * GET /receivables/summary
   * Get total outstanding and overdue amounts
   */
  @Get('summary')
  @Roles('admin', 'staff')
  async getSummary(@CurrentUser() user: CurrentUserData, @Query('currencyCode') currency?: string) {
    const summary = await this.receivablesService.getSummary(user.businessId, currency);
    return { data: summary };
  }

  /**
   * GET /receivables/aging
   * Get aging buckets report
   */
  @Get('aging')
  async getAging(@CurrentUser() user: CurrentUserData, @Query('currencyCode') currency?: string, @Query('details') details?: string) {
    const aging = await this.receivablesService.getAging(user.businessId, currency, details === 'true');
    return { data: aging };
  }

  @Post('reconciliation/:id/reopen')
  async reopen(@CurrentUser() user: CurrentUserData, @Param('id') id: string) {
    return { data: await this.receivablesService.reopen(user.businessId, user.userId, id) };
  }
}
