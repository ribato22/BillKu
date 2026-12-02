import { Controller, Delete, Get, Header, Param, Post, UseGuards } from '@nestjs/common';
import { CurrentUser, CurrentUserData, Public } from '../auth/decorators';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CustomerStatementsService } from './customer-statements.service';

@Controller('customers/:id/statement-link')
@UseGuards(JwtAuthGuard)
export class CustomerStatementLinksController {
  constructor(private readonly statements: CustomerStatementsService) {}

  @Get()
  async find(@CurrentUser() user: CurrentUserData, @Param('id') id: string) {
    return { data: await this.statements.getLink(user.businessId, id) };
  }

  @Post()
  async publish(@CurrentUser() user: CurrentUserData, @Param('id') id: string) {
    return { data: await this.statements.publish(user.businessId, id, user.userId) };
  }

  @Delete()
  async revoke(@CurrentUser() user: CurrentUserData, @Param('id') id: string) {
    return { data: await this.statements.revoke(user.businessId, id, user.userId) };
  }
}

@Controller('statements')
export class PublicStatementsController {
  constructor(private readonly statements: CustomerStatementsService) {}

  @Public()
  @Get('public/:publicId')
  @Header('Cache-Control', 'private, no-store')
  async find(@Param('publicId') publicId: string) {
    return { data: await this.statements.publicStatement(publicId) };
  }
}
