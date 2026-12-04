import { Roles } from '../roles/decorators/roles.decorator';
import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  UseGuards,
} from '@nestjs/common';
import { CustomersService } from './customers.service';
import { CreateCustomerDto, UpdateCustomerDto } from './dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser, CurrentUserData } from '../auth/decorators';
import { AuditService } from '../audit/audit.service';

@Controller('customers')
@UseGuards(JwtAuthGuard)
export class CustomersController {
  constructor(
    private readonly customersService: CustomersService,
    private readonly auditService: AuditService,
  ) {}

  /**
   * GET /customers
   * List customers with pagination
   */
  @Get()
  @Roles('admin', 'staff')
  async findAll(
    @CurrentUser() user: CurrentUserData,
    @Query('page') page?: number,
    @Query('pageSize') pageSize?: number,
    @Query('search') search?: string,
  ) {
    const result = await this.customersService.findAll(user.businessId, {
      page,
      pageSize,
      search,
    });
    return result;
  }

  /**
   * GET /customers/:id
   * Get a single customer
   */
  @Get(':id')
  @Roles('admin', 'staff')
  async findOne(
    @CurrentUser() user: CurrentUserData,
    @Param('id') id: string,
  ) {
    const customer = await this.customersService.findOne(user.businessId, id);
    return { data: customer };
  }

  /**
   * POST /customers
   * Create a new customer
   */
  @Post()
  @Roles('admin')
  async create(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: CreateCustomerDto,
  ) {
    const customer = await this.customersService.create(user.businessId, dto);
    await this.auditService.log({
      businessId: user.businessId,
      userId: user.userId,
      action: 'create',
      resource: 'customer',
      resourceId: customer.id,
      changes: { name: dto.name, email: dto.email },
    });
    return { data: customer };
  }

  /**
   * PATCH /customers/:id
   * Update a customer
   */
  @Patch(':id')
  @Roles('admin')
  async update(
    @CurrentUser() user: CurrentUserData,
    @Param('id') id: string,
    @Body() dto: UpdateCustomerDto,
  ) {
    const customer = await this.customersService.update(
      user.businessId,
      id,
      dto,
    );
    await this.auditService.log({
      businessId: user.businessId,
      userId: user.userId,
      action: 'update',
      resource: 'customer',
      resourceId: id,
      changes: dto as unknown as Record<string, unknown>,
    });
    return { data: customer };
  }

  /**
   * DELETE /customers/:id
   * Soft delete a customer
   */
  @Delete(':id')
  async remove(
    @CurrentUser() user: CurrentUserData,
    @Param('id') id: string,
  ) {
    await this.customersService.remove(user.businessId, id);
    await this.auditService.log({
      businessId: user.businessId,
      userId: user.userId,
      action: 'delete',
      resource: 'customer',
      resourceId: id,
    });
    return { data: { success: true } };
  }
}

