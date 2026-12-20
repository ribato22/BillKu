import {
  Controller,
  Get,
  Post,
  Delete,
  Body,
  Header,
  ParseUUIDPipe,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { DeliveryNotesService } from './delivery-notes.service';
import { ConfirmDeliveryNoteDto, CorrectDeliveryItemDto, CreateDeliveryNoteDto } from './dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser, CurrentUserData } from '../auth/decorators';
import { AuditService } from '../audit/audit.service';

@Controller('delivery-notes')
@UseGuards(JwtAuthGuard)
export class DeliveryNotesController {
  constructor(
    private readonly deliveryNotesService: DeliveryNotesService,
    private readonly auditService: AuditService,
  ) {}

  @Get()
  async findAll(@CurrentUser() user: CurrentUserData, @Query('invoiceId') invoiceId?: string) {
    const data = await this.deliveryNotesService.findAll(user.businessId, invoiceId);
    return { data };
  }

  @Get('requests/:key')
  @Header('Cache-Control', 'private, no-store')
  async findRequest(
    @CurrentUser() user: CurrentUserData,
    @Param('key', new ParseUUIDPipe({ version: '4' })) key: string,
    @Query('invoiceId') invoiceId?: string,
  ) {
    return { data: await this.deliveryNotesService.findRequest(user.businessId, key, invoiceId) };
  }

  @Get(':id')
  async findOne(
    @CurrentUser() user: CurrentUserData,
    @Param('id') id: string,
  ) {
    const data = await this.deliveryNotesService.findOne(user.businessId, id);
    return { data };
  }

  @Get('invoice/:invoiceId/lines')
  async invoiceLines(@CurrentUser() user: CurrentUserData, @Param('invoiceId') invoiceId: string) {
    return { data: await this.deliveryNotesService.invoiceLines(user.businessId, invoiceId) };
  }

  @Post(':id/confirm')
  async confirm(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: ConfirmDeliveryNoteDto) {
    return { data: await this.deliveryNotesService.confirm(user.businessId, id, user.userId, dto) };
  }

  @Post()
  async create(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: CreateDeliveryNoteDto,
  ) {
    const data = await this.deliveryNotesService.create(user.businessId, dto, user.userId);
    return { data };
  }

  @Post(':id/items/:itemId/corrections')
  async correctItem(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Param('itemId') itemId: string,
    @Body() dto: CorrectDeliveryItemDto) {
    return { data: await this.deliveryNotesService.correctItem(user.businessId, id, itemId, user.userId, dto) };
  }

  @Delete(':id')
  async remove(
    @CurrentUser() user: CurrentUserData,
    @Param('id') id: string,
  ) {
    await this.deliveryNotesService.remove(user.businessId, id);
    await this.auditService.log({
      businessId: user.businessId,
      userId: user.userId,
      action: 'delete',
      resource: 'delivery-note',
      resourceId: id,
    });
    return { data: { success: true } };
  }
}
