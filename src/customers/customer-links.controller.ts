import { Body, Controller, Get, Header, Param, Post, UseGuards } from '@nestjs/common';
import { CurrentUser, CurrentUserData } from '../auth/decorators';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CustomerLinksService } from './customer-links.service';
import { ManageCustomerLinkDto } from './dto';

@Controller('customers/:id/links')
@UseGuards(JwtAuthGuard)
export class CustomerLinksController {
  constructor(private readonly links: CustomerLinksService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async list(@CurrentUser() user: CurrentUserData, @Param('id') id: string) {
    return { data: await this.links.list(user.businessId, id) };
  }

  @Post()
  @Header('Cache-Control', 'private, no-store')
  async manage(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: ManageCustomerLinkDto) {
    return { data: await this.links.manage(user.businessId, id, user.userId, dto) };
  }
}
