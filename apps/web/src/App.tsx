import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  createClient,
  type Client,
  type CreditGrant,
  type CustomerSummary,
  type InvoiceDetail,
  type InvoiceSummary,
  type InvoiceTotals,
  type Meter,
  type Preview,
  type Subscription,
} from './api';
import { compact, money, progress, quantity, shortDate } from './format';

const KEY_STORAGE = 'ratecard.apiKey';

function readKey(): string {
  try {
    return localStorage.getItem(KEY_STORAGE) ?? '';
  } catch {
    return '';
  }
}

function saveKey(key: string) {
  try {
    localStorage.setItem(KEY_STORAGE, key);
  } catch {
    /* storage unavailable: key lives for this session only */
  }
}

export function App() {
  const [apiKey, setApiKey] = useState(readKey);
  const client = useMemo(() => (apiKey ? createClient(apiKey) : null), [apiKey]);
  const [customers, setCustomers] = useState<CustomerSummary[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!client) return;
    client
      .customers()
      .then((list) => {
        setCustomers(list);
        setError(null);
        setSelected((cur) => cur ?? list[0]?.id ?? null);
      })
      .catch((e: Error) => setError(e.message));
  }, [client]);

  if (!client) return <KeyGate onKey={(k) => (saveKey(k), setApiKey(k))} />;

  const customer = customers.find((c) => c.id === selected) ?? null;
  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark">▦</span> ratecard
        </div>
        <div className="sidebar-label">Customers</div>
        <ul className="customer-list">
          {customers.map((c) => (
            <li key={c.id}>
              <button className={c.id === selected ? 'active' : ''} onClick={() => setSelected(c.id)}>
                <span className="cust-name">{c.name}</span>
                <span className="cust-meta">
                  {c.planKey ? `${c.planKey} v${c.planVersion}` : 'no subscription'} · {c.currency}
                </span>
              </button>
            </li>
          ))}
          {customers.length === 0 && !error && (
            <li className="muted pad">No customers yet — run the seed script.</li>
          )}
        </ul>
        <button
          className="link-button"
          onClick={() => {
            saveKey('');
            setApiKey('');
          }}
        >
          Change API key
        </button>
      </aside>
      <main className="main">
        {error && <div className="banner error">{error}</div>}
        {customer && <CustomerView key={customer.id} client={client} customer={customer} />}
      </main>
    </div>
  );
}

function KeyGate({ onKey }: { onKey: (key: string) => void }) {
  const [value, setValue] = useState('');
  return (
    <div className="gate">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (value.trim()) onKey(value.trim());
        }}
      >
        <div className="brand big">
          <span className="brand-mark">▦</span> ratecard
        </div>
        <p className="muted">Usage-based billing console. Enter the API key configured on the server.</p>
        <input autoFocus placeholder="x-api-key" value={value} onChange={(e) => setValue(e.target.value)} />
        <button type="submit">Open console</button>
        <p className="hint">
          Local demo key: <code>rc_demo_key_change_me</code>
        </p>
      </form>
    </div>
  );
}

interface CustomerData {
  subscription: Subscription | null;
  preview: Preview | null;
  invoices: InvoiceSummary[];
  credits: CreditGrant[];
  meters: Meter[];
}

function CustomerView({ client, customer }: { client: Client; customer: CustomerSummary }) {
  const [data, setData] = useState<CustomerData | null>(null);
  const [openInvoice, setOpenInvoice] = useState<InvoiceDetail | null>(null);

  const load = useCallback(async () => {
    const [subscription, preview, invoices, credits, meters] = await Promise.all([
      customer.subscriptionId ? client.subscription(customer.subscriptionId) : Promise.resolve(null),
      customer.subscriptionId ? client.preview(customer.subscriptionId) : Promise.resolve(null),
      client.invoices(customer.id),
      client.credits(customer.id),
      client.meters(),
    ]);
    setData({ subscription, preview, invoices, credits, meters });
  }, [client, customer]);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 15_000);
    return () => clearInterval(t);
  }, [load]);

  if (!data) return <div className="muted pad">Loading…</div>;
  const { subscription, preview, invoices, credits, meters } = data;
  const creditBalance = credits.reduce((s, c) => s + c.remainingMinor, 0);

  return (
    <div className="customer">
      <header className="customer-header">
        <div>
          <h1>{customer.name}</h1>
          <div className="muted mono">
            {customer.externalId} · {customer.currency} · tax {(customer.taxRateBps / 100).toFixed(2)}%
          </div>
        </div>
        <div className="kpis">
          <Kpi
            label="Current period (draft)"
            value={preview ? money(preview.totalMinor, customer.currency) : '—'}
          />
          <Kpi label="Credit balance" value={money(creditBalance, customer.currency)} />
          <Kpi label="Invoices" value={String(invoices.length)} />
        </div>
      </header>

      {subscription && <PeriodStrip subscription={subscription} />}

      <div className="grid">
        <section className="card span-2">
          <div className="card-head">
            <h2>Live invoice preview</h2>
            {preview && (
              <span className="muted mono">
                as of {new Date(preview.asOf).toUTCString().slice(5, 22)} UTC
              </span>
            )}
          </div>
          {preview ? <InvoiceTable invoice={preview} /> : <p className="muted">No active subscription.</p>}
        </section>

        <section className="card span-2">
          <UsageChart client={client} customer={customer} meters={meters} />
        </section>

        <section className="card">
          <div className="card-head">
            <h2>Invoices</h2>
          </div>
          <table className="table compact">
            <tbody>
              {invoices.map((inv) => (
                <tr
                  key={inv.id}
                  className="clickable"
                  onClick={() => void client.invoice(inv.id).then(setOpenInvoice)}
                >
                  <td className="mono">{inv.number}</td>
                  <td className="muted">{shortDate(inv.periodStart)}</td>
                  <td className="num">{money(inv.totalMinor, inv.currency)}</td>
                </tr>
              ))}
              {invoices.length === 0 && (
                <tr>
                  <td className="muted">Nothing finalized yet.</td>
                </tr>
              )}
            </tbody>
          </table>
        </section>

        <section className="card">
          <div className="card-head">
            <h2>Prepaid credits</h2>
          </div>
          <table className="table compact">
            <tbody>
              {credits.map((c) => (
                <tr key={c.id}>
                  <td>
                    {c.reason}
                    <div className="muted small">
                      {c.expiresAt ? `expires ${shortDate(c.expiresAt)}` : 'no expiry'}
                    </div>
                  </td>
                  <td className="num">
                    {money(c.remainingMinor, customer.currency)}
                    <div className="muted small">of {money(c.amountMinor, customer.currency)}</div>
                  </td>
                </tr>
              ))}
              {credits.length === 0 && (
                <tr>
                  <td className="muted">No credit grants.</td>
                </tr>
              )}
            </tbody>
          </table>
        </section>
      </div>

      {openInvoice && (
        <div className="modal-backdrop" onClick={() => setOpenInvoice(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="card-head">
              <h2 className="mono">{openInvoice.number}</h2>
              <button className="link-button" onClick={() => setOpenInvoice(null)}>
                Close
              </button>
            </div>
            <p className="muted">
              {shortDate(openInvoice.periodStart)} – {shortDate(openInvoice.periodEnd)} · finalized{' '}
              {shortDate(openInvoice.finalizedAt)}
            </p>
            <InvoiceTable invoice={openInvoice} />
            {openInvoice.correctedBy.length > 0 && (
              <p className="banner info">
                Late usage for this period was billed on{' '}
                {openInvoice.correctedBy
                  .map((c) => `${c.number} (${money(c.deltaMinor, openInvoice.currency)})`)
                  .join(', ')}
                .
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function Kpi({ label, value }: { label: string; value: string }) {
  return (
    <div className="kpi">
      <div className="kpi-label">{label}</div>
      <div className="kpi-value">{value}</div>
    </div>
  );
}

function PeriodStrip({ subscription }: { subscription: Subscription }) {
  const { start, end } = subscription.currentPeriod;
  const now = new Date();
  const s = Date.parse(start);
  const e = Date.parse(end);
  const segments = subscription.phases
    .map((p) => ({
      label: `${p.plan.planKey} v${p.plan.version}`,
      from: Math.max(s, Date.parse(p.startsAt)),
      to: Math.min(e, p.endsAt ? Date.parse(p.endsAt) : e),
    }))
    .filter((x) => x.to > x.from);
  return (
    <div className="period">
      <div className="period-labels">
        <span>
          Period {subscription.currentPeriod.index + 1}: {shortDate(start)} → {shortDate(end)}
        </span>
        <span className="muted">
          {subscription.cancelAtPeriodEnd ? 'cancels at period end' : subscription.status}
        </span>
      </div>
      <div className="period-bar">
        {segments.map((seg, i) => (
          <div
            key={i}
            className={`period-seg seg-${i % 3}`}
            style={{
              left: `${((seg.from - s) / (e - s)) * 100}%`,
              width: `${((seg.to - seg.from) / (e - s)) * 100}%`,
            }}
            title={seg.label}
          >
            {seg.label}
          </div>
        ))}
        <div className="period-now" style={{ left: `${progress(start, end, now) * 100}%` }} />
      </div>
    </div>
  );
}

export function InvoiceTable({ invoice }: { invoice: InvoiceTotals }) {
  const cur = invoice.currency;
  return (
    <table className="table">
      <thead>
        <tr>
          <th>Description</th>
          <th className="num">Qty</th>
          <th className="num">Unit price</th>
          <th className="num">Amount</th>
        </tr>
      </thead>
      <tbody>
        {invoice.lines.map((l, i) => (
          <tr key={i} className={`line-${l.kind}`}>
            <td>
              {l.description}
              {l.kind === 'adjustment' && <span className="tag">correction</span>}
            </td>
            <td className="num mono">{l.kind === 'recurring' ? '' : quantity(l.quantity)}</td>
            <td className="num mono">{l.unitPrice ?? ''}</td>
            <td className="num mono">{money(l.amountMinor, cur)}</td>
          </tr>
        ))}
      </tbody>
      <tfoot>
        <tr>
          <td colSpan={3}>Subtotal</td>
          <td className="num mono">{money(invoice.subtotalMinor, cur)}</td>
        </tr>
        {invoice.creditsMinor > 0 && (
          <tr>
            <td colSpan={3}>Prepaid credits</td>
            <td className="num mono">−{money(invoice.creditsMinor, cur)}</td>
          </tr>
        )}
        <tr>
          <td colSpan={3}>Tax</td>
          <td className="num mono">{money(invoice.taxMinor, cur)}</td>
        </tr>
        <tr className="total">
          <td colSpan={3}>Total due</td>
          <td className="num mono">{money(invoice.totalMinor, cur)}</td>
        </tr>
      </tfoot>
    </table>
  );
}

function UsageChart({
  client,
  customer,
  meters,
}: {
  client: Client;
  customer: CustomerSummary;
  meters: Meter[];
}) {
  const [meter, setMeter] = useState(meters[0]?.key ?? '');
  const [points, setPoints] = useState<{ bucket: string; value: number }[]>([]);

  useEffect(() => {
    if (!meter) return;
    const to = new Date();
    const from = new Date(to.getTime() - 35 * 86_400_000);
    let cancelled = false;
    client
      .usage(customer.id, meter, from.toISOString(), to.toISOString())
      .then(
        (data) => !cancelled && setPoints(data.map((d) => ({ bucket: d.bucket, value: Number(d.value) }))),
      )
      .catch(() => !cancelled && setPoints([]));
    return () => {
      cancelled = true;
    };
  }, [client, customer.id, meter]);

  const max = Math.max(1, ...points.map((p) => p.value));
  const W = 720;
  const H = 160;
  const barW = points.length ? W / points.length : W;
  return (
    <>
      <div className="card-head">
        <h2>Daily usage</h2>
        <select value={meter} onChange={(e) => setMeter(e.target.value)}>
          {meters.map((m) => (
            <option key={m.key} value={m.key}>
              {m.displayName} ({m.aggregation})
            </option>
          ))}
        </select>
      </div>
      {points.length === 0 ? (
        <p className="muted">No usage in the last 35 days.</p>
      ) : (
        <svg className="chart" viewBox={`0 0 ${W} ${H + 18}`} role="img" aria-label="daily usage">
          <line x1="0" x2={W} y1={H} y2={H} className="axis" />
          <text x="2" y="10" className="axis-label">
            {compact(max)}
          </text>
          {points.map((p, i) => {
            const h = (p.value / max) * (H - 14);
            return (
              <g key={p.bucket}>
                <rect x={i * barW + 1} y={H - h} width={Math.max(1, barW - 2)} height={h} className="bar">
                  <title>
                    {shortDate(p.bucket)}: {quantity(String(p.value))}
                  </title>
                </rect>
                {i % 7 === 0 && (
                  <text x={i * barW + 1} y={H + 14} className="axis-label">
                    {shortDate(p.bucket).replace(/, \d{4}$/, '')}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      )}
    </>
  );
}
