import { Roles } from '../roles/decorators/roles.decorator';
import {
  Controller,
  Get,
  Header,
  Post,
  Patch,
  Delete,
  Param,
  ParseUUIDPipe,
  Body,
  Query,
  UseGuards,
  ForbiddenException,
} from '@nestjs/common';
import { ProductsService } from './products.service';
import { ArchiveProductDto, CreateProductDto, UpdateProductDto, AdjustStockDto, StockCountDto } from './dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser, CurrentUserData } from '../auth/decorators';
import { AuditService } from '../audit/audit.service';

function catalogView<T extends { unitCost: number | null; unitCostCurrencyCode: string | null; stockValue: string | null;
  costVersion: string; appliedCostVersion?: string | null }>(user: CurrentUserData, product: T) {
  if (user.role === 'owner') return product;
  const { unitCost, unitCostCurrencyCode, stockValue, costVersion, appliedCostVersion, ...sellingDetails } = product;
  return sellingDetails;
}

function checkCostEdit(user: CurrentUserData, dto: UpdateProductDto) {
  const editing = dto.unitCost !== undefined || dto.unitCostCurrencyCode !== undefined ||
    dto.expectedCostVersion !== undefined || dto.costRequestId !== undefined;
  if (user.role !== 'owner' && editing) {
    throw new ForbiddenException('Hanya pemilik yang dapat mengubah harga perolehan.');
  }
  return editing;
}

@Controller('products')
@UseGuards(JwtAuthGuard)
export class ProductsController {
  constructor(
    private readonly productsService: ProductsService,
    private readonly auditService: AuditService,
  ) {}

  /**
   * GET /products
   * List products with pagination
   */
  @Get()
  @Header('Cache-Control', 'private, no-store')
  @Roles('admin', 'staff')
  async findAll(
    @CurrentUser() user: CurrentUserData,
    @Query('page') page?: number,
    @Query('pageSize') pageSize?: number,
    @Query('search') search?: string,
    @Query('lowStock') lowStock?: string,
    @Query('includeArchived') includeArchived?: string,
  ) {
    const result = await this.productsService.findAll(user.businessId, {
      page,
      pageSize,
      search,
      lowStock: lowStock === 'true',
      includeArchived: includeArchived === 'true',
    });
    return { ...result, data: result.data.map(product => catalogView(user, product)) };
  }

  /**
   * GET /products/stock-summary
   * Get stock summary + low stock alerts
   */
  @Get('stock-summary')
  @Roles('admin', 'staff')
  async getStockSummary(@CurrentUser() user: CurrentUserData) {
    const data = await this.productsService.getStockSummary(user.businessId);
    return { data };
  }

  /**
   * GET /products/:id
   * Get a single product
   */
  @Get(':id')
  @Header('Cache-Control', 'private, no-store')
  @Roles('admin', 'staff')
  async findOne(
    @CurrentUser() user: CurrentUserData,
    @Param('id') id: string,
  ) {
    const product = await this.productsService.findOne(user.businessId, id);
    return { data: catalogView(user, product) };
  }

  /**
   * POST /products
   * Create a new product
   */
  @Post()
  @Roles('admin')
  async create(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: CreateProductDto,
  ) {
    checkCostEdit(user, dto);
    const product = await this.productsService.create(user.businessId, user.userId, dto);
    return { data: catalogView(user, product) };
  }

  /**
   * PATCH /products/:id
   * Update a product
   */
  @Patch(':id')
  @Roles('admin')
  async update(
    @CurrentUser() user: CurrentUserData,
    @Param('id') id: string,
    @Body() dto: UpdateProductDto,
  ) {
    if (checkCostEdit(user, dto)) {
      // Cost edits and their audit record commit together. A retry must not
      // create a second audit entry, even after subsequent purchases.
      const product = await this.productsService.update(user.businessId, id, dto, user.userId, 'review-cost');
      return { data: catalogView(user, product) };
    }
    const product = await this.productsService.update(user.businessId, id, dto, user.userId);
    await this.auditService.log({
      businessId: user.businessId,
      userId: user.userId,
      action: 'update',
      resource: 'product',
      resourceId: id,
      changes: dto as unknown as Record<string, unknown>,
    });
    return { data: catalogView(user, product) };
  }

  /**
   * Archive or restore a catalog entry without changing its stock.
   */
  @Patch(':id/archive')
  async archive(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: ArchiveProductDto) {
    return { data: await this.productsService.setArchived(user.businessId, id, user.userId, dto.archived) };
  }

  /**
   * POST /products/:id/adjust-stock
   * Adjust stock for a product
   */
  @Post(':id/adjust-stock')
  async adjustStock(
    @CurrentUser() user: CurrentUserData,
    @Param('id') id: string,
    @Body() dto: AdjustStockDto,
  ) {
    return { data: await this.productsService.changeStock(user.businessId, id, user.userId, dto) };
  }

  @Post(':id/stock-count')
  async count(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: StockCountDto) {
    return { data: await this.productsService.changeStock(user.businessId, id, user.userId, dto) };
  }

  @Get(':id/stock-requests/:key')
  @Header('Cache-Control', 'private, no-store')
  async stockRequest(@CurrentUser() user: CurrentUserData, @Param('id') id: string,
    @Param('key', new ParseUUIDPipe({ version: '4' })) key: string) {
    return { data: await this.productsService.findStockRequest(user.businessId, id, user.userId, key) };
  }

  @Get(':id/stock-card')
  async card(@CurrentUser() user: CurrentUserData, @Param('id') id: string,
    @Query('page') page = '1', @Query('limit') limit = '30') {
    return { data: await this.productsService.stockCard(user.businessId, id, Number(page), Number(limit)) };
  }

  /**
   * DELETE /products/:id
   * Delete a product
   */
  @Delete(':id')
  async remove(
    @CurrentUser() user: CurrentUserData,
    @Param('id') id: string,
  ) {
    await this.productsService.remove(user.businessId, id);
    await this.auditService.log({
      businessId: user.businessId,
      userId: user.userId,
      action: 'delete',
      resource: 'product',
      resourceId: id,
    });
    return { data: { success: true } };
  }
}
