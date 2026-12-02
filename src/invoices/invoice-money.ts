/** Use the precision captured when the invoice was issued, including for old documents. */
export function invoiceAmount(amount: bigint, minorUnit: number, localized = true): string {
  const absolute = amount < 0n ? -amount : amount;
  const divisor = 10n ** BigInt(minorUnit);
  const whole = absolute / divisor;
  let result = localized ? whole.toLocaleString('id-ID') : whole.toString();
  if (minorUnit) {
    result += (localized ? ',' : '.') + (absolute % divisor).toString().padStart(minorUnit, '0');
  }
  return (amount < 0n ? '-' : '') + result;
}

export function invoiceMoney(invoice: {
  currencyMinorUnit: number; currency: { symbol: string; symbolPosition: string };
}, amount: bigint): string {
  const value = invoiceAmount(amount, invoice.currencyMinorUnit);
  return invoice.currency.symbolPosition === 'suffix'
    ? value + ' ' + invoice.currency.symbol : invoice.currency.symbol + value;
}

/** Document templates store their symbol separately from the formatted amount. */
export function documentMoney(currency: { symbol: string; symbolPosition: string; minorUnit: number }) {
  const invoice = { currency, currencyMinorUnit: currency.minorUnit };
  return {
    symbol: currency.symbol,
    amount: (minor: number) => invoiceAmount(BigInt(Math.round(minor)), currency.minorUnit),
    format: (minor: number) => invoiceMoney(invoice, BigInt(Math.round(minor))),
  };
}
