import { Decimal } from 'decimal.js';

/**
 * Decimal arithmetic for billing. Unit prices can be tiny (e.g. $0.0000025 per token), so all
 * intermediate maths is done in arbitrary-precision decimals and only line totals are rounded,
 * once, to the currency's minor unit with banker's rounding (half-even).
 */
export const Dec = Decimal.clone({
  precision: 50,
  rounding: Decimal.ROUND_HALF_EVEN,
  toExpNeg: -30,
  toExpPos: 40,
});
export type Dec = InstanceType<typeof Dec>;

export type Numeric = string | number | Dec;

export function dec(value: Numeric): Dec {
  return value instanceof Dec ? value : new Dec(value);
}

/** ISO-4217 minor unit exponents for the currencies ratecard supports. */
export const CURRENCY_EXPONENTS = {
  USD: 2,
  CAD: 2,
  EUR: 2,
  GBP: 2,
  AUD: 2,
  INR: 2,
  JPY: 0,
} as const;

export type Currency = keyof typeof CURRENCY_EXPONENTS;
export const CURRENCIES = Object.keys(CURRENCY_EXPONENTS) as Currency[];

export function isCurrency(value: string): value is Currency {
  return Object.hasOwn(CURRENCY_EXPONENTS, value);
}

/** Convert a major-unit decimal amount (e.g. 12.345 USD) into integer minor units (1234 cents). */
export function toMinor(major: Numeric, currency: Currency): number {
  const exp = CURRENCY_EXPONENTS[currency];
  const minor = dec(major).times(new Dec(10).pow(exp)).toDecimalPlaces(0, Dec.ROUND_HALF_EVEN);
  const asNumber = minor.toNumber();
  if (!Number.isSafeInteger(asNumber)) {
    throw new RangeError(`amount ${dec(major).toString()} ${currency} exceeds safe integer range`);
  }
  return asNumber === 0 ? 0 : asNumber; // normalise -0
}

export function fromMinor(minor: number, currency: Currency): Dec {
  return new Dec(minor).div(new Dec(10).pow(CURRENCY_EXPONENTS[currency]));
}

export function formatMinor(minor: number, currency: Currency): string {
  const exp = CURRENCY_EXPONENTS[currency];
  const sign = minor < 0 ? '-' : '';
  return `${sign}${fromMinor(Math.abs(minor), currency).toFixed(exp)} ${currency}`;
}

/** Round half-even of an integer-minor amount times a basis-point rate. */
export function applyBps(minor: number, bps: number): number {
  return new Dec(minor).times(bps).div(10_000).toDecimalPlaces(0, Dec.ROUND_HALF_EVEN).toNumber() || 0;
}
