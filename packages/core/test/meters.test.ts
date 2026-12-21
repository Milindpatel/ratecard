import { describe, expect, it } from 'vitest';
import { aggregate, MeterSchema, validateEventForMeter, type Meter, type UsageEvent } from '../src/index.js';

const ev = (
  id: string,
  ts: string,
  properties: UsageEvent['properties'],
  eventName = 'llm.request',
): UsageEvent => ({
  eventId: id,
  eventName,
  timestamp: new Date(ts),
  properties,
});

const events = [
  ev('a', '2026-04-01T00:00:00Z', { tokens: 100, model: 'large', user: 'u1' }),
  ev('b', '2026-04-02T00:00:00Z', { tokens: '250.5', model: 'small', user: 'u2' }),
  ev('c', '2026-04-03T00:00:00Z', { tokens: 50, model: 'large', user: 'u1' }),
  ev('d', '2026-04-03T00:00:00Z', { tokens: 7, model: 'large' }),
  ev('e', '2026-04-04T00:00:00Z', { seats: 3 }, 'seats.updated'),
];

const meter = (m: Partial<Meter>): Meter =>
  MeterSchema.parse({
    key: 'm',
    displayName: 'M',
    eventName: 'llm.request',
    aggregation: 'sum',
    valueProperty: 'tokens',
    ...m,
  });

describe('aggregate (reference implementation)', () => {
  it('sums, counts, maxes and filters', () => {
    expect(aggregate(meter({}), events).toString()).toBe('407.5');
    expect(aggregate(meter({ filters: { model: 'large' } }), events).toString()).toBe('157');
    expect(aggregate(meter({ aggregation: 'count', valueProperty: undefined }), events).toString()).toBe('4');
    expect(aggregate(meter({ aggregation: 'max' }), events).toString()).toBe('250.5');
  });

  it('counts unique values ignoring missing properties', () => {
    expect(aggregate(meter({ aggregation: 'unique_count', valueProperty: 'user' }), events).toString()).toBe(
      '2',
    );
  });

  it('takes the latest value, breaking timestamp ties by event id', () => {
    expect(aggregate(meter({ aggregation: 'latest' }), events).toString()).toBe('7');
    expect(
      aggregate(
        meter({ aggregation: 'latest', eventName: 'seats.updated', valueProperty: 'seats' }),
        events,
      ).toString(),
    ).toBe('3');
  });

  it('respects a half-open time window', () => {
    const w = { start: new Date('2026-04-02T00:00:00Z'), end: new Date('2026-04-03T00:00:00Z') };
    expect(aggregate(meter({}), events, w).toString()).toBe('250.5');
  });

  it('validates meter definitions', () => {
    expect(
      MeterSchema.safeParse({ key: 'x', displayName: 'x', eventName: 'e', aggregation: 'sum' }).success,
    ).toBe(false);
    expect(
      MeterSchema.safeParse({
        key: 'x',
        displayName: 'x',
        eventName: 'e',
        aggregation: 'count',
        valueProperty: 'v',
      }).success,
    ).toBe(false);
  });

  it('validates event values against numeric meters', () => {
    expect(validateEventForMeter(meter({}), { properties: { tokens: 'lots' } })).toMatch(/numeric/);
    expect(validateEventForMeter(meter({}), { properties: { tokens: -5 } })).toMatch(/negative/);
    expect(validateEventForMeter(meter({}), { properties: { tokens: true } })).toMatch(/numeric/);
    expect(validateEventForMeter(meter({}), { properties: {} })).toBeNull();
    expect(
      validateEventForMeter(meter({ aggregation: 'unique_count', valueProperty: 'user' }), {
        properties: { user: 'x' },
      }),
    ).toBeNull();
  });
});
