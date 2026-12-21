import { describe, expect, it } from 'vitest';
import { compact, money, progress, quantity, shortDate } from './format';

describe('format helpers', () => {
  it('formats minor units per currency exponent', () => {
    expect(money(123456, 'USD')).toBe('$1,234.56');
    expect(money(-500, 'CAD')).toBe('-CA$5.00');
    expect(money(1500, 'JPY')).toBe('¥1,500');
  });

  it('formats quantities and compact numbers', () => {
    expect(quantity('1234567.123456')).toBe('1,234,567.1235');
    expect(quantity('n/a')).toBe('n/a');
    expect(compact(12_400_000)).toBe('12.4M');
  });

  it('renders UTC dates and period progress', () => {
    expect(shortDate('2026-04-01T00:00:00Z')).toBe('Apr 1, 2026');
    expect(progress('2026-04-01T00:00:00Z', '2026-05-01T00:00:00Z', new Date('2026-04-16T00:00:00Z'))).toBe(
      0.5,
    );
    expect(progress('2026-04-01T00:00:00Z', '2026-05-01T00:00:00Z', new Date('2027-01-01T00:00:00Z'))).toBe(
      1,
    );
  });
});
