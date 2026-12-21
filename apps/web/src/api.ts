export interface CustomerSummary {
  id: string;
  externalId: string;
  name: string;
  currency: string;
  taxRateBps: number;
  subscriptionId: string | null;
  planKey: string | null;
  planVersion: number | null;
  currentPeriodEnd: string | null;
}

export interface InvoiceLine {
  kind: 'recurring' | 'usage' | 'adjustment';
  priceKey: string | null;
  meterKey: string | null;
  description: string;
  quantity: string;
  unitPrice: string | null;
  amountMinor: number;
  periodStart: string;
  periodEnd: string;
}

export interface InvoiceTotals {
  currency: string;
  periodStart: string;
  periodEnd: string;
  lines: InvoiceLine[];
  subtotalMinor: number;
  creditsMinor: number;
  taxMinor: number;
  totalMinor: number;
}

export interface Preview extends InvoiceTotals {
  status: 'draft';
  asOf: string;
  carryForwardCreditMinor: number;
}

export interface InvoiceSummary {
  id: string;
  number: string;
  periodStart: string;
  periodEnd: string;
  currency: string;
  subtotalMinor: number;
  creditsMinor: number;
  taxMinor: number;
  totalMinor: number;
  finalizedAt: string;
}

export interface InvoiceDetail extends InvoiceSummary, InvoiceTotals {
  correctedBy: { number: string; deltaMinor: number }[];
}

export interface Subscription {
  id: string;
  status: 'active' | 'canceled';
  currentPeriod: { index: number; start: string; end: string };
  cancelAtPeriodEnd: boolean;
  phases: {
    id: string;
    startsAt: string;
    endsAt: string | null;
    plan: { planKey: string; version: number };
  }[];
}

export interface Meter {
  key: string;
  displayName: string;
  aggregation: string;
}

export interface CreditGrant {
  id: string;
  amountMinor: number;
  remainingMinor: number;
  expiresAt: string | null;
  reason: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function createClient(apiKey: string) {
  async function get<T>(path: string): Promise<T> {
    const res = await fetch(path, { headers: { 'x-api-key': apiKey } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, body?.error?.message ?? res.statusText);
    return body as T;
  }
  return {
    customers: () => get<{ data: CustomerSummary[] }>('/v1/customers').then((r) => r.data),
    meters: () => get<{ data: Meter[] }>('/v1/meters').then((r) => r.data),
    subscription: (id: string) => get<Subscription>(`/v1/subscriptions/${id}`),
    preview: (id: string) => get<Preview>(`/v1/subscriptions/${id}/preview`),
    invoices: (customerId: string) =>
      get<{ data: InvoiceSummary[] }>(`/v1/invoices?customerId=${customerId}`).then((r) => r.data),
    invoice: (id: string) => get<InvoiceDetail>(`/v1/invoices/${id}`),
    credits: (customerId: string) =>
      get<{ data: CreditGrant[] }>(`/v1/customers/${customerId}/credit-grants`).then((r) => r.data),
    usage: (customerId: string, meter: string, from: string, to: string) =>
      get<{ data: { bucket: string; value: string }[] }>(
        `/v1/customers/${customerId}/usage?meter=${encodeURIComponent(meter)}&from=${from}&to=${to}`,
      ).then((r) => r.data),
  };
}

export type Client = ReturnType<typeof createClient>;
