import { z } from 'zod';
import { Dec } from './money.js';

export const AGGREGATIONS = ['sum', 'count', 'max', 'unique_count', 'latest'] as const;
export type Aggregation = (typeof AGGREGATIONS)[number];

const identifier = z.string().regex(/^[a-z][a-z0-9_.-]{0,62}$/, 'lowercase identifier (a-z, 0-9, _ . -)');
const propertyName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/, 'property name');

export const MeterSchema = z
  .object({
    key: identifier,
    displayName: z.string().min(1).max(120),
    eventName: identifier,
    aggregation: z.enum(AGGREGATIONS),
    /** Property whose value is aggregated. Not used by `count`. */
    valueProperty: propertyName.optional(),
    /** Only events whose properties equal these values (compared as strings) are counted. */
    filters: z.record(propertyName, z.string().max(200)).default({}),
  })
  .superRefine((m, ctx) => {
    if (m.aggregation !== 'count' && !m.valueProperty) {
      ctx.addIssue({
        code: 'custom',
        path: ['valueProperty'],
        message: `${m.aggregation} needs a valueProperty`,
      });
    }
    if (m.aggregation === 'count' && m.valueProperty) {
      ctx.addIssue({
        code: 'custom',
        path: ['valueProperty'],
        message: 'count meters do not take a valueProperty',
      });
    }
  });
export type Meter = z.infer<typeof MeterSchema>;

export type PropertyValue = string | number | boolean | null;

export interface UsageEvent {
  eventId: string;
  eventName: string;
  timestamp: Date;
  properties: Record<string, PropertyValue>;
}

/** Aggregations whose value property must be numeric. */
export function isNumericAggregation(aggregation: Aggregation): boolean {
  return aggregation === 'sum' || aggregation === 'max' || aggregation === 'latest';
}

const NUMERIC = /^-?\d+(\.\d+)?$/;

/** String form of a property value as PostgreSQL's `->>` operator renders it. */
export function propertyText(value: PropertyValue | undefined): string | null {
  if (value === undefined || value === null) return null;
  return typeof value === 'string' ? value : String(value);
}

export function numericProperty(value: PropertyValue | undefined): Dec | null {
  const text = propertyText(value);
  if (text === null) return null;
  if (!NUMERIC.test(text)) throw new TypeError(`property value ${JSON.stringify(value)} is not numeric`);
  return new Dec(text);
}

/** Validate an event against a meter it feeds; returns an error message or null. */
export function validateEventForMeter(meter: Meter, event: Pick<UsageEvent, 'properties'>): string | null {
  if (!meter.valueProperty || !isNumericAggregation(meter.aggregation)) return null;
  const raw = event.properties[meter.valueProperty];
  if (raw === undefined || raw === null) return null;
  const text = propertyText(raw);
  if (text === null || typeof raw === 'boolean' || !NUMERIC.test(text)) {
    return `property "${meter.valueProperty}" must be numeric for meter ${meter.key}`;
  }
  if (new Dec(text).isNegative() && meter.aggregation === 'sum') {
    return `property "${meter.valueProperty}" must not be negative for sum meter ${meter.key}`;
  }
  return null;
}

export function eventMatches(meter: Meter, event: UsageEvent): boolean {
  if (event.eventName !== meter.eventName) return false;
  return Object.entries(meter.filters).every(([k, v]) => propertyText(event.properties[k]) === v);
}

/**
 * Reference (in-memory) implementation of meter aggregation. The API aggregates in SQL for scale;
 * an integration test property-checks that both implementations agree on random event streams.
 */
export function aggregate(meter: Meter, events: UsageEvent[], window?: { start: Date; end: Date }): Dec {
  const matching = events.filter(
    (e) => eventMatches(meter, e) && (!window || (e.timestamp >= window.start && e.timestamp < window.end)),
  );
  const prop = meter.valueProperty;
  switch (meter.aggregation) {
    case 'count':
      return new Dec(matching.length);
    case 'sum':
      return matching.reduce((acc, e) => acc.plus(numericProperty(e.properties[prop!]) ?? 0), new Dec(0));
    case 'max': {
      const values = matching
        .map((e) => numericProperty(e.properties[prop!]))
        .filter((v): v is Dec => v !== null);
      return values.length ? Dec.max(...values) : new Dec(0);
    }
    case 'unique_count': {
      const distinct = new Set(
        matching.map((e) => propertyText(e.properties[prop!])).filter((v): v is string => v !== null),
      );
      return new Dec(distinct.size);
    }
    case 'latest': {
      const withValue = matching.filter((e) => propertyText(e.properties[prop!]) !== null);
      const latest = withValue.reduce<UsageEvent | null>((best, e) => {
        if (!best) return e;
        const dt = e.timestamp.getTime() - best.timestamp.getTime();
        return dt > 0 || (dt === 0 && e.eventId > best.eventId) ? e : best;
      }, null);
      return latest ? (numericProperty(latest.properties[prop!]) ?? new Dec(0)) : new Dec(0);
    }
  }
}
