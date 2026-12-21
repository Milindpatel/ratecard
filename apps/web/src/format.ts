const EXPONENTS: Record<string, number> = { JPY: 0 };

export function money(minor: number, currency: string): string {
  const exp = EXPONENTS[currency] ?? 2;
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
    minimumFractionDigits: exp,
    maximumFractionDigits: exp,
  }).format(minor / 10 ** exp);
}

export function quantity(value: string): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return value;
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 }).format(n);
}

export function shortDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

export function compact(value: number): string {
  return new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(value);
}

/** Fraction of [start, end) elapsed at `now`, clamped to [0, 1]. */
export function progress(start: string, end: string, now: Date): number {
  const s = Date.parse(start);
  const e = Date.parse(end);
  return Math.min(1, Math.max(0, (now.getTime() - s) / (e - s)));
}
