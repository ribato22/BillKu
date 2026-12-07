import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { UpdateBusinessDto } from './dto';

function taxIdForCountry(value: string | null | undefined, current: string | null, country: string | null) {
  if (value === undefined || value === current) return value;
  const text = value?.trim();
  if (!text) return null;
  if (!['indonesia', 'id', 'idn'].includes(country?.trim().toLowerCase() ?? '')) return text;
  const digits = text.replace(/[. -]/g, '');
  if (!/^\d{15,16}$/.test(digits)) throw new BadRequestException('NPWP harus terdiri dari 15 atau 16 digit.');
  return digits;
}

@Injectable()
export class BusinessService {
  constructor(private prisma: PrismaService) {}

  async getMemberProfile(businessId: string) {
    return this.prisma.business.findUniqueOrThrow({
      where: { id: businessId },
      select: { id: true, name: true, logoUrl: true, defaultCurrencyCode: true, defaultCurrency: true },
    });
  }

  /**
   * Get business by ID
   */
  async findOne(businessId: string) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      include: {
        defaultCurrency: true,
        invoiceNumberRule: true,
      },
    });

    if (!business) {
      throw new NotFoundException('Business not found');
    }

    return {
      id: business.id,
      name: business.name,
      email: business.email,
      phone: business.phone,
      address: business.address,
      city: business.city,
      state: business.state,
      postalCode: business.postalCode,
      country: business.country,
      taxId: business.taxId,
      defaultTaxEnabled: business.defaultTaxEnabled,
      defaultTaxRateBps: business.defaultTaxRateBps,
      website: business.website,
      logoUrl: business.logoUrl,
      bankName: business.bankName,
      bankAccountNumber: business.bankAccountNumber,
      bankAccountName: business.bankAccountName,
      defaultCurrencyCode: business.defaultCurrencyCode,
      defaultCurrency: business.defaultCurrency
        ? {
            code: business.defaultCurrency.code,
            name: business.defaultCurrency.name,
            symbol: business.defaultCurrency.symbol,
            minorUnit: business.defaultCurrency.minorUnit,
          }
        : null,
      invoiceNumbering: business.invoiceNumberRule
        ? {
            pattern: business.invoiceNumberRule.pattern,
            resetPeriod: business.invoiceNumberRule.resetPeriod,
          }
        : null,
      createdAt: business.createdAt,
      updatedAt: business.updatedAt,
    };
  }

  /**
   * Update business
   */
  async update(businessId: string, data: UpdateBusinessDto) {
    const updated = await this.prisma.$transaction(async tx => {
      const existing = await tx.business.findUnique({
        where: { id: businessId }, select: { country: true, taxId: true },
      });

      if (!existing) {
        throw new NotFoundException('Business not found');
      }

      if (data.defaultCurrencyCode) {
        const currency = await tx.currency.findUnique({
          where: { code: data.defaultCurrencyCode },
        });

        if (!currency) {
          throw new BadRequestException(
            `Currency ${data.defaultCurrencyCode} not found`,
          );
        }
      }

      return tx.business.update({
        where: { id: businessId },
        data: {
          name: data.name,
          email: data.email,
          phone: data.phone,
          address: data.address,
          city: data.city,
          state: data.state,
          postalCode: data.postalCode,
          country: data.country,
          taxId: taxIdForCountry(data.taxId, existing.taxId, data.country === undefined ? existing.country : data.country),
          defaultTaxEnabled: data.defaultTaxEnabled,
          defaultTaxRateBps: data.defaultTaxRateBps,
          website: data.website,
          logoUrl: data.logoUrl,
          bankName: data.bankName,
          bankAccountNumber: data.bankAccountNumber,
          bankAccountName: data.bankAccountName,
          defaultCurrencyCode: data.defaultCurrencyCode,
        },
        include: {
          defaultCurrency: true,
        },
      });
    });

    return {
      id: updated.id,
      name: updated.name,
      email: updated.email,
      phone: updated.phone,
      address: updated.address,
      city: updated.city,
      state: updated.state,
      postalCode: updated.postalCode,
      country: updated.country,
      taxId: updated.taxId,
      defaultTaxEnabled: updated.defaultTaxEnabled,
      defaultTaxRateBps: updated.defaultTaxRateBps,
      website: updated.website,
      logoUrl: updated.logoUrl,
      bankName: updated.bankName,
      bankAccountNumber: updated.bankAccountNumber,
      bankAccountName: updated.bankAccountName,
      defaultCurrencyCode: updated.defaultCurrencyCode,
      defaultCurrency: updated.defaultCurrency
        ? {
            code: updated.defaultCurrency.code,
            name: updated.defaultCurrency.name,
            symbol: updated.defaultCurrency.symbol,
            minorUnit: updated.defaultCurrency.minorUnit,
          }
        : null,
      updatedAt: updated.updatedAt,
    };
  }

  /**
   * Get available currencies
   */
  async getCurrencies() {
    return this.prisma.currency.findMany({
      orderBy: { code: 'asc' },
    });
  }
}
