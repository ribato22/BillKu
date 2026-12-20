import { Body, Controller, Get, Header, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser, CurrentUserData, Public } from '../auth/decorators';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CreateSalesReturnDto, PreviewSalesReturnDto, PreviewReturnRevisionDto, SaveReturnRevisionDto } from './dto/sales-return.dto';
import { SalesReturnsService } from './sales-returns.service';

@Controller()
@UseGuards(JwtAuthGuard)
export class SalesReturnsController {
  constructor(private readonly returns: SalesReturnsService) {}

  @Get('invoices/:id/returns')
  @Header('Cache-Control', 'private, no-store')
  async list(@CurrentUser() user: CurrentUserData, @Param('id') id: string) {
    return { data: await this.returns.list(user.businessId, id, user.userId) };
  }

  @Get('invoices/:id/returns/requests/:key')
  @Header('Cache-Control', 'private, no-store')
  async findRequest(@CurrentUser() user: CurrentUserData, @Param('id') id: string,
    @Param('key', new ParseUUIDPipe({ version: '4' })) key: string, @Query('revisionId') revisionId?: string) {
    return { data: await this.returns.findRequest(user.businessId, id, user.userId, key, revisionId) };
  }

  @Post('invoices/:id/returns/preview')
  async preview(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: PreviewSalesReturnDto) {
    return { data: await this.returns.preview(user.businessId, id, user.userId, dto) };
  }

  @Post('invoices/:id/returns')
  async create(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: CreateSalesReturnDto) {
    return { data: await this.returns.create(user.businessId, id, user.userId, dto) };
  }

  @Post('invoices/:id/returns/:returnId/revisions/preview')
  async previewRevision(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Param('returnId') returnId: string,
    @Body() dto: PreviewReturnRevisionDto) {
    return { data: await this.returns.previewRevision(user.businessId, id, returnId, user.userId, dto) };
  }

  @Post('invoices/:id/returns/:returnId/revisions')
  async revise(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Param('returnId') returnId: string,
    @Body() dto: SaveReturnRevisionDto) {
    return { data: await this.returns.revise(user.businessId, id, returnId, user.userId, dto) };
  }

  @Public()
  @Get('returns/public/:publicId')
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Robots-Tag', 'noindex, nofollow')
  async proof(@Param('publicId') publicId: string) {
    return { data: await this.returns.publicProof(publicId) };
  }
}
