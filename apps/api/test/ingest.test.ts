import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { customerWithSubscription, seedCatalog, setupHarness, tokenEvent, type Harness } from './harness.js';

let h: Harness;
beforeAll(async () => {
  h = await setupHarness('2026-04-10T12:00:00Z');
  await seedCatalog(h);
  await customerWithSubscription(h, 'acme');
});
afterAll(() => h.close());

describe('event ingestion', () => {
  it('accepts a batch and is idempotent on (customer, eventId)', async () => {
    const events = [
      tokenEvent('acme', '2026-04-10T10:00:00Z', 100, 'a1'),
      tokenEvent('acme', '2026-04-10T11:00:00Z', 50, 'a2'),
    ];
    const first = await h.call('POST', '/v1/events', { events });
    expect(first.status).toBe(202);
    expect(first.body).toEqual({ accepted: 2, duplicates: 0, rejected: [] });
    const again = await h.call('POST', '/v1/events', { events });
    expect(again.body).toEqual({ accepted: 0, duplicates: 2, rejected: [] });
  });

  it('treats property key order as irrelevant but rejects a reused id with a different payload', async () => {
    const e = {
      eventId: 'k1',
      customerId: 'acme',
      eventName: 'llm.request',
      timestamp: '2026-04-10T10:00:00Z',
      properties: { tokens: 5, model: 'x' },
    };
    await h.call('POST', '/v1/events', { events: [e] });
    const reordered = await h.call('POST', '/v1/events', {
      events: [{ ...e, properties: { model: 'x', tokens: 5 } }],
    });
    expect(reordered.body.duplicates).toBe(1);
    const changed = await h.call('POST', '/v1/events', { events: [{ ...e, properties: { tokens: 6 } }] });
    expect(changed.status).toBe(422);
    expect(changed.body.rejected[0].reason).toMatch(/idempotency conflict/);
  });

  it('validates each event independently', async () => {
    const res = await h.call('POST', '/v1/events', {
      events: [
        tokenEvent('acme', '2026-04-10T10:00:00Z', 1, 'ok-1'),
        tokenEvent('ghost', '2026-04-10T10:00:00Z', 1, 'ghost-1'),
        tokenEvent('acme', '2026-01-01T00:00:00Z', 1, 'too-old'),
        tokenEvent('acme', '2026-04-11T00:00:00Z', 1, 'future'),
        { ...tokenEvent('acme', '2026-04-10T10:00:00Z', 1, 'nan'), properties: { tokens: 'lots' } },
        { ...tokenEvent('acme', '2026-04-10T10:00:00Z', 1, 'neg'), properties: { tokens: -3 } },
        { eventId: 'bad-shape', customerId: 'acme' },
        tokenEvent('acme', '2026-04-10T10:00:00Z', 1, 'dup-in-batch'),
        tokenEvent('acme', '2026-04-10T10:00:00Z', 2, 'dup-in-batch'),
      ],
    });
    expect(res.status).toBe(202);
    expect(res.body.accepted).toBe(2);
    expect(res.body.rejected.map((r: { index: number }) => r.index)).toEqual([1, 2, 3, 4, 5, 6, 8]);
    const reasons = res.body.rejected.map((r: { reason: string }) => r.reason).join('\n');
    expect(reasons).toMatch(/unknown customer ghost/);
    expect(reasons).toMatch(/late window/);
    expect(reasons).toMatch(/future/);
    expect(reasons).toMatch(/must be numeric/);
    expect(reasons).toMatch(/must not be negative/);
  });

  it('caps batch size', async () => {
    const events = Array.from({ length: 1001 }, (_, i) =>
      tokenEvent('acme', '2026-04-10T10:00:00Z', 1, `cap-${i}`),
    );
    expect((await h.call('POST', '/v1/events', { events })).status).toBe(400);
  });

  it('serves a usage time series for dashboards', async () => {
    const res = await h.call(
      'GET',
      '/v1/customers/acme/usage?meter=tokens&from=2026-04-09T00:00:00Z&to=2026-04-11T00:00:00Z',
    );
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([{ bucket: '2026-04-10T00:00:00.000Z', value: '157' }]);
    const hourly = await h.call(
      'GET',
      '/v1/customers/acme/usage?meter=tokens&from=2026-04-10T00:00:00Z&to=2026-04-11T00:00:00Z&granularity=hour',
    );
    expect(hourly.body.data.map((p: { value: string }) => p.value)).toEqual(['107', '50']);
    expect(
      (
        await h.call(
          'GET',
          '/v1/customers/acme/usage?meter=nope&from=2026-04-09T00:00:00Z&to=2026-04-11T00:00:00Z',
        )
      ).status,
    ).toBe(404);
  });
});
