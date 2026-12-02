import { Injectable, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma, ResetPeriod } from '@prisma/client';

const DEFAULT_PATTERN = 'INV-{YYYY}{MM}-{SEQ:4}';

// Constants
const ALLOWED_LITERAL = /^[A-Z0-9\-_/.]*$/;
const MAX_RESULT_LENGTH = 32;
const MAX_SEQUENCE = 99999999;

// Error codes
export const InvoiceNumberingErrors = {
  PATTERN_INVALID_CHARS: 'PATTERN_INVALID_CHARS',
  PATTERN_TOO_LONG: 'PATTERN_TOO_LONG',
  PATTERN_MISSING_SEQ: 'PATTERN_MISSING_SEQ',
  PATTERN_MULTIPLE_SEQ: 'PATTERN_MULTIPLE_SEQ',
  PATTERN_CONFLICT_YEAR: 'PATTERN_CONFLICT_YEAR',
  PATTERN_DATE_WITHOUT_YEAR: 'PATTERN_DATE_WITHOUT_YEAR',
  PATTERN_MONTH_REQUIRED: 'PATTERN_MONTH_REQUIRED',
  PATTERN_YEAR_REQUIRED: 'PATTERN_YEAR_REQUIRED',
  SEQ_PADDING_INVALID: 'SEQ_PADDING_INVALID',
  BIZ_SLUG_EMPTY: 'BIZ_SLUG_EMPTY',
  SEQ_OVERFLOW: 'SEQ_OVERFLOW',
} as const;

export type InvoiceNumberingError =
  (typeof InvoiceNumberingErrors)[keyof typeof InvoiceNumberingErrors];

export interface ValidationResult {
  ok: boolean;
  error?: InvoiceNumberingError;
}

export interface PreviewResult {
  ok: boolean;
  error?: InvoiceNumberingError;
  value?: string;
}

@Injectable()
export class InvoiceNumberingService {
  constructor(private prisma: PrismaService) {}

  /**
   * Sanitize business name to a safe slug for use in invoice numbers
   */
  sanitizeBizSlug(name: string | null | undefined): string {
    const source = typeof name === 'string' ? name : '';
    const upper = source.toUpperCase();
    const dashed = upper.replace(/\s+/g, '-');
    const cleaned = dashed.replace(/[^A-Z0-9-]/g, '');
    return cleaned;
  }

  /**
   * Validate an invoice numbering pattern
   */
  validatePattern(
    pattern: string,
    resetPeriod: ResetPeriod,
    bizName?: string,
  ): ValidationResult {
    if (typeof pattern !== 'string' || pattern.length === 0) {
      return { ok: false, error: InvoiceNumberingErrors.PATTERN_INVALID_CHARS };
    }

    // Check for SEQ token
    const seqMatches = [...pattern.matchAll(/\{SEQ:(\d+)\}/g)];
    if (seqMatches.length === 0) {
      return { ok: false, error: InvoiceNumberingErrors.PATTERN_MISSING_SEQ };
    }
    if (seqMatches.length > 1) {
      return { ok: false, error: InvoiceNumberingErrors.PATTERN_MULTIPLE_SEQ };
    }

    // Validate SEQ padding
    const seqPad = Number(seqMatches[0][1]);
    if (!Number.isInteger(seqPad) || seqPad < 2 || seqPad > 8) {
      return { ok: false, error: InvoiceNumberingErrors.SEQ_PADDING_INVALID };
    }

    // Check for date tokens
    const hasYYYY = pattern.includes('{YYYY}');
    const hasYY = pattern.includes('{YY}');
    const hasMM = pattern.includes('{MM}');
    const hasDD = pattern.includes('{DD}');
    const hasBIZ = pattern.includes('{BIZ}');

    // Cannot have both YYYY and YY
    if (hasYYYY && hasYY) {
      return { ok: false, error: InvoiceNumberingErrors.PATTERN_CONFLICT_YEAR };
    }

    // MM and DD require a year token
    if ((hasMM || hasDD) && !(hasYYYY || hasYY)) {
      return {
        ok: false,
        error: InvoiceNumberingErrors.PATTERN_DATE_WITHOUT_YEAR,
      };
    }

    // Reset period validations
    if (resetPeriod === 'monthly' && !hasMM) {
      return { ok: false, error: InvoiceNumberingErrors.PATTERN_MONTH_REQUIRED };
    }

    if (resetPeriod === 'yearly' && !(hasYYYY || hasYY)) {
      return { ok: false, error: InvoiceNumberingErrors.PATTERN_YEAR_REQUIRED };
    }

    // BIZ token requires non-empty business name
    if (hasBIZ) {
      const slug = this.sanitizeBizSlug(bizName);
      if (!slug) {
        return { ok: false, error: InvoiceNumberingErrors.BIZ_SLUG_EMPTY };
      }
    }

    // Check for invalid characters in literal parts
    const stripped = pattern
      .replace(/\{YYYY\}/g, '')
      .replace(/\{YY\}/g, '')
      .replace(/\{MM\}/g, '')
      .replace(/\{DD\}/g, '')
      .replace(/\{BIZ\}/g, '')
      .replace(/\{SEQ:\d+\}/g, '');

    // Check for unknown tokens (leftover braces)
    if (/[{}]/.test(stripped)) {
      return { ok: false, error: InvoiceNumberingErrors.PATTERN_INVALID_CHARS };
    }

    // Check for invalid literal characters
    if (!ALLOWED_LITERAL.test(stripped)) {
      return { ok: false, error: InvoiceNumberingErrors.PATTERN_INVALID_CHARS };
    }

    return { ok: true };
  }

  /**
   * Preview the next invoice number without committing
   */
  previewNumber(
    pattern: string,
    resetPeriod: ResetPeriod,
    issueDate: Date | string | undefined,
    sequence: number,
    bizName?: string,
  ): PreviewResult {
    // Validate first
    const validation = this.validatePattern(pattern, resetPeriod, bizName);
    if (!validation.ok) {
      return validation;
    }

    // Validate sequence
    const seq = Number(sequence);
    if (!Number.isInteger(seq) || seq < 0) {
      return { ok: false, error: InvoiceNumberingErrors.SEQ_PADDING_INVALID };
    }

    if (seq > MAX_SEQUENCE) {
      return { ok: false, error: InvoiceNumberingErrors.SEQ_OVERFLOW };
    }

    // Get padding from pattern
    const seqMatch = pattern.match(/\{SEQ:(\d+)\}/);
    const pad = Number(seqMatch![1]);
    const paddedSeq = seq.toString().padStart(pad, '0');

    // Parse date
    const date = issueDate ? new Date(issueDate) : new Date();
    const result = this.formatParts(pattern, date, bizName, paddedSeq);

    if (result.length > MAX_RESULT_LENGTH) {
      return { ok: false, error: InvoiceNumberingErrors.PATTERN_TOO_LONG };
    }

    return { ok: true, value: result };
  }

  private formatParts(pattern: string, date: Date, bizName: string | undefined, sequence: string) {
    const iso = date.toISOString();
    return pattern
      .replace(/\{YYYY\}/g, iso.slice(0, 4)).replace(/\{YY\}/g, iso.slice(2, 4))
      .replace(/\{MM\}/g, iso.slice(5, 7)).replace(/\{DD\}/g, iso.slice(8, 10))
      .replace(/\{BIZ\}/g, this.sanitizeBizSlug(bizName)).replace(/\{SEQ:\d+\}/g, sequence);
  }

  /**
   * Get the period key for a given date and reset period
   */
  getPeriodKey(date: Date, resetPeriod: ResetPeriod): string {
    const year = date.getUTCFullYear();
    const month = String(date.getUTCMonth() + 1).padStart(2, '0');

    switch (resetPeriod) {
      case 'yearly':
        return `${year}`;
      case 'monthly':
        return `${year}-${month}`;
      case 'none':
      default:
        return 'none';
    }
  }

  /**
   * Get the invoice numbering rule for a business
   */
  async getRule(businessId: string) {
    return this.prisma.invoiceNumberRule.findUnique({
      where: { businessId },
    });
  }

  /**
   * Create or update the invoice numbering rule for a business
   */
  async upsertRule(
    businessId: string,
    pattern: string,
    resetPeriod: ResetPeriod,
    bizName?: string,
  ) {
    if (pattern.includes('{BIZ}') && bizName === undefined) {
      bizName = (await this.prisma.business.findUniqueOrThrow({ where: { id: businessId }, select: { name: true } })).name;
    }
    const validation = this.validatePattern(pattern, resetPeriod, bizName);
    if (!validation.ok) {
      throw new BadRequestException({
        code: validation.error,
        message: `Invalid invoice pattern: ${validation.error}`,
      });
    }

    return this.prisma.invoiceNumberRule.upsert({
      where: { businessId },
      update: {
        pattern,
        resetPeriod,
      },
      create: {
        businessId,
        pattern,
        resetPeriod,
        lastSequence: 0,
        lastPeriodKey: null,
      },
    });
  }

  private async nextAvailable(
    tx: Prisma.TransactionClient,
    businessId: string,
    date: Date,
    rule: { pattern: string; resetPeriod: ResetPeriod; lastPeriodKey: string | null; lastSequence: number },
    bizName: string,
  ) {
    const periodKey = this.getPeriodKey(date, rule.resetPeriod);
    const counter = await tx.invoiceNumberPeriod.findUnique({ where: { businessId_periodKey: { businessId, periodKey } } });
    let last = counter?.lastSequence ?? 0;
    if (!counter) {
      // Older releases kept only the most recent period's counter, and some issuers bypassed it.
      last = rule.lastPeriodKey === periodKey ? rule.lastSequence : 0;
      const year = date.getUTCFullYear();
      const month = rule.resetPeriod === 'monthly' ? date.getUTCMonth() : 0;
      const span = rule.resetPeriod === 'monthly' ? 1 : 12;
      const issueDate = rule.resetPeriod === 'none' ? undefined : {
        gte: new Date(Date.UTC(year, month, 1)), lt: new Date(Date.UTC(year, month + span, 1)),
      };
      const history = await tx.invoice.findMany({ where: { businessId, issueDate }, select: { invoiceNumber: true, issueDate: true } });
      for (const invoice of history) {
        const [prefix, suffix] = this.formatParts(rule.pattern, invoice.issueDate, bizName, '#').split('#');
        if (suffix === undefined || !invoice.invoiceNumber.startsWith(prefix) || !invoice.invoiceNumber.endsWith(suffix)) continue;
        const digits = invoice.invoiceNumber.slice(prefix.length, invoice.invoiceNumber.length - suffix.length);
        if (/^\d{1,8}$/.test(digits)) last = Math.max(last, Number(digits));
      }
    }
    // Also handle edited dates, changed rules, and imported numbers that resemble this period.
    for (let sequence = last + 1; ; sequence++) {
      const preview = this.previewNumber(rule.pattern, rule.resetPeriod, date, sequence, bizName);
      if (!preview.ok) throw new BadRequestException({ code: preview.error, message: 'Invalid invoice number' });
      const value = preview.value!;
      const exists = await tx.invoice.findUnique({
        where: { businessId_invoiceNumber: { businessId, invoiceNumber: value } }, select: { id: true },
      });
      if (!exists) return { periodKey, sequence, value };
    }
  }

  async allocate(tx: Prisma.TransactionClient, businessId: string, issueDate: Date): Promise<string> {
    const rule = await tx.invoiceNumberRule.upsert({
      where: { businessId }, update: {}, create: { businessId, pattern: DEFAULT_PATTERN, resetPeriod: 'monthly' },
      include: { business: { select: { name: true } } },
    });
    const { periodKey, sequence, value } = await this.nextAvailable(tx, businessId, issueDate, rule, rule.business.name);
    await tx.invoiceNumberPeriod.upsert({
      where: { businessId_periodKey: { businessId, periodKey } }, update: { lastSequence: sequence },
      create: { businessId, periodKey, lastSequence: sequence },
    });
    return value;
  }

  async previewNextNumber(businessId: string, issueDate?: Date | string, bizName?: string): Promise<PreviewResult> {
    const rule = await this.prisma.invoiceNumberRule.findUnique({
      where: { businessId }, include: { business: { select: { name: true } } },
    });
    const config = rule ?? { pattern: DEFAULT_PATTERN, resetPeriod: 'monthly', lastSequence: 0, lastPeriodKey: null };
    const next = await this.nextAvailable(this.prisma, businessId, issueDate ? new Date(issueDate) : new Date(), config, bizName ?? rule?.business.name ?? '');
    return { ok: true, value: next.value };
  }
}
