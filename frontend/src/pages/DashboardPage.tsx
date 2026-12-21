import { useMemo, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import * as api from '../api/resources';
import { formatDate, todayIsoDate } from '../lib/format';
import { LoadingState, ErrorBanner, EmptyState } from '../components/StatusBits';
import { TrendChart, TopProducts } from '../components/Charts';
import type { DashboardSnapshot, HeadlineFigures, PendingArrival } from '../api/types';
import { PartyDetail, type PartyRef } from '../components/PartyDetail';
import {
  Band,
  SectionHead,
  Money,
  Sparkline,
  MonthAccount,
  AgingStrip,
  RankedBars,
  ReorderBullets,
  SolvencyRule,
} from '../components/Ledger';
import { IconTasks } from '../components/icons';

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const kToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(new Date());
const pad = (n: number) => String(n).padStart(2, '0');
/** Last calendar day of a month, via the day-0-of-next-month trick. */
const lastDayOf = (year: number, month1: number) => new Date(Date.UTC(year, month1, 0)).getUTCDate();

/**
 * Chart period: one calendar month, a whole year, or hand-picked dates.
 * Months are the unit a shopkeeper closes their books in, so they are the
 * default rather than a rolling "last N days" window.
 */
function useTrend() {
  const today = kToday();
  const [year, setYear] = useState(Number(today.slice(0, 4)));
  // 0 is a sentinel for "the whole year"; 1-12 are real months.
  const [month, setMonth] = useState<number>(Number(today.slice(5, 7)));
  const [custom, setCustom] = useState(false);
  const [customFrom, setCustomFrom] = useState(`${today.slice(0, 7)}-01`);
  const [customTo, setCustomTo] = useState(today);

  const from = custom ? customFrom : month === 0 ? `${year}-01-01` : `${year}-${pad(month)}-01`;
  const to = custom
    ? customTo
    : month === 0
      ? `${year}-12-31`
      : `${year}-${pad(month)}-${pad(lastDayOf(year, month))}`;

  const { data } = useQuery({
    queryKey: ['dashboard-trend', from, to],
    queryFn: () => api.getDashboardTrend({ from, to }),
    staleTime: 0,
  });

  // A few years back is enough for a shop; the list stays short and scannable.
  const thisYear = Number(today.slice(0, 4));
  const years = [thisYear, thisYear - 1, thisYear - 2, thisYear - 3];

  const control = (
    <div className="chart-range">
      <select
        value={custom ? 'custom' : String(month)}
        onChange={(e) => {
          const v = e.target.value;
          if (v === 'custom') {
            setCustom(true);
          } else {
            setCustom(false);
            setMonth(Number(v));
          }
        }}
        aria-label="Chart month"
      >
        {MONTH_NAMES.map((name, i) => (
          <option key={name} value={i + 1}>{name}</option>
        ))}
        <option value="0">Whole year</option>
        <option value="custom">Custom dates…</option>
      </select>

      {!custom && (
        <select value={year} onChange={(e) => setYear(Number(e.target.value))} aria-label="Chart year">
          {years.map((y) => (
            <option key={y} value={y}>{y}</option>
          ))}
        </select>
      )}

      {custom && (
        <>
          <input type="date" value={customFrom} max={customTo} onChange={(e) => setCustomFrom(e.target.value)} />
          <input type="date" value={customTo} min={customFrom} onChange={(e) => setCustomTo(e.target.value)} />
        </>
      )}
    </div>
  );

  const subtitle = useMemo(() => {
    if (!data) return 'Loading…';
    if (custom) return `${from} to ${to}`;
    if (month === 0) return `${year} - every month`;
    return `${MONTH_NAMES[month - 1]} ${year}`;
  }, [data, custom, from, to, month, year]);

  return { points: data?.points ?? [], bucket: data?.bucket ?? 'day', control, subtitle };
}

export function DashboardPage() {
  const trend = useTrend();
  const [party, setParty] = useState<PartyRef | null>(null);

  const { data, isLoading, error } = useQuery({
    queryKey: ['dashboard'],
    queryFn: api.getDashboard,
    refetchInterval: 60_000,
    // The dashboard aggregates almost every table in the app, so any page can
    // invalidate it. Rather than depending on each one remembering to, treat it
    // as always stale: coming back to this screen refetches, full stop.
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
  });

  // Invoice-level balances, so receivables can be aged. The dashboard payload
  // only carries party totals, and "Rs 40,000 owed" means something very
  // different at 10 days than at 100.
  const { data: outstanding } = useQuery({
    queryKey: ['report', 'outstanding'],
    queryFn: () => api.getReport('outstanding'),
    staleTime: 0,
  });

  const aging = useMemo(() => {
    const sales = ((outstanding as { sales?: Array<{ invoiceDate: string; balance: string }> })?.sales) ?? [];
    const buckets = [
      { label: 'Under 30 days', amount: 0 },
      { label: '30 to 60', amount: 0 },
      { label: '60 to 90', amount: 0 },
      { label: 'Over 90 days', amount: 0 },
    ];
    const now = Date.now();
    for (const s of sales) {
      const days = Math.floor((now - new Date(s.invoiceDate).getTime()) / 86_400_000);
      const i = days < 30 ? 0 : days < 60 ? 1 : days < 90 ? 2 : 3;
      buckets[i].amount += Number(s.balance);
    }
    return buckets;
  }, [outstanding]);

  if (isLoading) return <LoadingState label="Loading dashboard…" />;
  if (error) return <ErrorBanner message="Could not load the dashboard." />;
  if (!data) return null;

  const f = data.finance;
  const salesSeries = data.salesTrend.map((d) => Number(d.sales));
  const expenseSeries = data.salesTrend.map((d) => Number(d.expenses));

  // "Cost of goods sold" and "net profit" are the accountant's words for
  // these rows. The figures are identical; only the labels changed.
  const monthRows = [
    { label: 'Money from sales', value: Number(data.month.revenue), kind: 'total' as const },
    { label: 'What the goods cost you', value: -Number(data.month.cogs), kind: 'cost' as const },
    { label: 'Running the shop', value: -Number(data.month.expenses), kind: 'cost' as const },
    { label: 'Left over', value: Number(data.month.netProfit), kind: 'result' as const },
  ];

  const lowStock = (data.lowStockProducts ?? []).map((p) => ({
    id: p.id,
    name: p.name,
    stock: Number(p.currentStock ?? 0),
    threshold: Number(p.minStockThreshold ?? 0),
    unit: p.unit,
  }));

  return (
    <div className="page-ledger">
      {/* ---- the page says what it is, in one word ---- */}
      <Band className="dateline-band">
        <div className="dateline">
          <h1>Dashboard</h1>
          <span>{formatDate(todayIsoDate())}</span>
        </div>
      </Band>

      {/* ---- 1. the question everyone opens this page to ask ---- */}
      <Band>
        <HeadlineCards
          fallback={data.kpi}
          stockValue={data.stockValue}
          netPosition={f.netPosition}
          receivable={Number(f.receivables.total)}
          payable={Number(f.payables.total)}
        />
      </Band>

      {/* ---- 2. anything that needs doing, before anything that is merely
               worth knowing. This used to sit two thirds of the way down the
               page, under a heading that gave no clue it was the actionable
               part. It only appears when there is something to act on. ---- */}
      <NeedsAttention data={data} />

      {/* ---- 3. today ---- */}
      <Band>
        <SectionHead title="Today" note="Against an ordinary day over the last two weeks." />
        <div className="figures">
          <div className="figure">
            <span className="label">Sold today</span>
            <span className="value"><Money value={data.today.sales} /></span>
            <Sparkline values={salesSeries} />
          </div>
          <div className="figure">
            <span className="label">Money received</span>
            <span className="value"><Money value={data.today.collections} /></span>
          </div>
          <div className="figure">
            <span className="label">Stock bought</span>
            <span className="value"><Money value={data.today.purchases} /></span>
          </div>
          <div className="figure">
            <span className="label">Money spent</span>
            <span className="value"><Money value={data.today.expenses} /></span>
            <Sparkline values={expenseSeries} />
          </div>
        </div>
      </Band>

      {/* ---- 4. the two sides of the khata ---- */}
      <Band>
        <div className="band-split">
          <div>
            <SectionHead title="Who owes you money" note="Farmers with an unpaid balance. Tap a name to open their account." />
            {aging.some((b) => b.amount > 0) && <AgingStrip buckets={aging} />}
            <RankedBars
              rows={f.receivables.parties}
              tone="green"
              onPick={(r) => setParty({ id: r.id, kind: 'FARMER', name: r.name })}
              empty="No farmer owes you anything today."
            />
          </div>
          <div>
            <SectionHead title="Who you owe" note="Companies waiting to be paid. Tap a name to open their ledger." />
            <RankedBars
              rows={f.payables.parties}
              tone="ink"
              onPick={(r) => setParty({ id: r.id, kind: 'SUPPLIER', name: r.name })}
              empty="You are square with every company."
            />
          </div>
        </div>
      </Band>

      {/* ---- 5. did the month make money ---- */}
      <Band>
        <SectionHead
          title="Did you make money this month?"
          note="What came in, what the goods cost, what running the shop cost, and what is actually left."
        />
        <MonthAccount rows={monthRows} />
      </Band>

      {/* ---- 6. the shape of trade ---- */}
      <Band>
        <SectionHead title="Sales and spending over time" note={trend.subtitle} aside={trend.control} />
        <TrendChart data={trend.points} bucket={trend.bucket} title="" subtitle="" control={null} />
      </Band>

      {/* ---- 7. stock and sellers ---- */}
      <Band>
        <div className="band-split">
          <div>
            <SectionHead title="Running low" note="What is at or below the level you said to reorder at." />
            <ReorderBullets rows={lowStock} />
          </div>
          <div>
            <SectionHead title="Best sellers this month" note="By how much money they brought in." />
            <TopProducts items={data.topProducts ?? []} heading={false} />
          </div>
        </div>
      </Band>

      {/* ---- 8. orders placed but not on the shelf ---- */}
      {data.pendingArrivals.length > 0 && (
        <Band>
          <SectionHead
            title="Ordered, not arrived yet"
            note="Paid for, perhaps - but not on the shelf, so not counted in your stock."
          />
          <PendingArrivals rows={data.pendingArrivals} />
        </Band>
      )}

      {/* ---- 9. reminders ---- */}
      <Band>
        <SectionHead title="Things to do" />
        {data.pendingTasks.length === 0 ? (
          <p className="ledger-empty">Nothing on your list.</p>
        ) : (
          <ul className="list-plain">
            {data.pendingTasks.map((t) => (
              <li key={t.id}>
                {t.title}
                {t.dueDate ? <span className="muted-3"> - due {formatDate(t.dueDate)}</span> : null}
              </li>
            ))}
          </ul>
        )}
        <Link to="/tasks" className="btn secondary small" style={{ marginTop: 'var(--s-3)' }}>
          <IconTasks size={14} />
          See all tasks
        </Link>
      </Band>

      {party && <PartyDetail party={party} onClose={() => setParty(null)} />}
    </div>
  );
}

/**
 * What needs doing today, in one list, at the top.
 *
 * The old page scattered this: expiry and stock warnings sat under "Calls on
 * your attention" two thirds of the way down, overdue invoices were never
 * surfaced at all, and waiting orders were a table at the very bottom. A
 * shopkeeper opening the shop wants one answer - is there anything I have to
 * deal with - and every one of these rows is a thing you can act on.
 *
 * Renders nothing at all on a clean day, which is the point: an empty section
 * headed "Needs your attention" trains people to ignore the heading.
 */
/** "1 bill is" / "3 bills are" - "(s)" is the sort of thing that makes a page feel unfinished. */
function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

function NeedsAttention({ data }: { data: DashboardSnapshot }) {
  const overdueOwed = data.overdueSales.reduce((sum, s) => sum + Number(s.balance), 0);

  const rows: Array<{ key: string; tone: 'bad' | 'warn' | 'info'; text: ReactNode; to: string }> = [];

  if (data.expiredCount > 0) {
    rows.push({
      key: 'expired',
      tone: 'bad',
      text: (
        <>
          <strong>{data.expiredCount}</strong> {plural(data.expiredCount, 'batch has', 'batches have')} expired -
          take {plural(data.expiredCount, 'it', 'them')} off the shelf
        </>
      ),
      to: '/products',
    });
  }
  if (data.outOfStockCount > 0) {
    rows.push({
      key: 'out',
      tone: 'bad',
      text: (
        <>
          <strong>{data.outOfStockCount}</strong> {plural(data.outOfStockCount, 'product is', 'products are')}{' '}
          finished - nothing left to sell
        </>
      ),
      to: '/products',
    });
  }
  if (data.overdueSales.length > 0) {
    rows.push({
      key: 'overdue',
      tone: 'bad',
      text: (
        <>
          <strong>{data.overdueSales.length}</strong>{' '}
          {plural(data.overdueSales.length, 'farmer bill is', 'farmer bills are')} past due -{' '}
          <Money value={overdueOwed} /> owed
        </>
      ),
      to: '/sales',
    });
  }
  if (data.expiringSoonCount > 0) {
    rows.push({
      key: 'expiring',
      tone: 'warn',
      text: (
        <>
          <strong>{data.expiringSoonCount}</strong> {plural(data.expiringSoonCount, 'batch expires', 'batches expire')}{' '}
          soon - sell {plural(data.expiringSoonCount, 'it', 'them')} first
        </>
      ),
      to: '/products',
    });
  }
  if (data.lowStockCount > 0) {
    rows.push({
      key: 'low',
      tone: 'warn',
      text: (
        <>
          <strong>{data.lowStockCount}</strong> {plural(data.lowStockCount, 'product is', 'products are')} running
          low - time to reorder
        </>
      ),
      to: '/products',
    });
  }
  if (data.overduePurchases.length > 0) {
    rows.push({
      key: 'payables',
      tone: 'warn',
      text: (
        <>
          <strong>{data.overduePurchases.length}</strong>{' '}
          {plural(data.overduePurchases.length, 'company bill is', 'company bills are')} past due
        </>
      ),
      to: '/company-ledger',
    });
  }
  if (data.pendingArrivalCount > 0) {
    rows.push({
      key: 'arrivals',
      tone: 'info',
      text: (
        <>
          <strong>{data.pendingArrivalCount}</strong>{' '}
          {plural(data.pendingArrivalCount, 'order has', 'orders have')} not arrived yet
        </>
      ),
      to: '/purchases',
    });
  }

  if (rows.length === 0) return null;

  return (
    <Band>
      <SectionHead title="Needs your attention" note="Tap any line to go and deal with it." />
      <ul className="todo-list">
        {rows.map((r) => (
          <li key={r.key}>
            <Link to={r.to} className={`todo-row ${r.tone}`}>
              <span className="todo-dot" aria-hidden="true" />
              <span className="todo-text">{r.text}</span>
              <span className="todo-go" aria-hidden="true">&rsaquo;</span>
            </Link>
          </li>
        ))}
      </ul>
    </Band>
  );
}

/**
 * The three figures the shop is actually asking for, said plainly.
 *
 * What was here before was "Cash & bank", "On the shelves" and "Net
 * position" - two of which are composites that need explaining, and one of
 * which ("net position") is a bookkeeping idea rather than a question anyone
 * walks in with. These three are each one unambiguous thing:
 *
 *   Cash in hand   - the drawer, now. Not the bank, and emphatically not
 *                    what customers owe: an "available cash" figure that
 *                    silently included receivables would be a lie you could
 *                    spend against.
 *   Total sale     - billed sales at their final, discounted amount.
 *   Total purchase - what was bought in, over the same window.
 *
 * Cash is a figure for today whatever period is chosen, which the card says
 * out loud rather than leaving the reader to assume otherwise. Stock value
 * and net position are kept as a quieter second line, because they were
 * genuinely useful - just not headline material.
 */
function HeadlineCards({
  fallback,
  stockValue,
  netPosition,
  receivable,
  payable,
}: {
  fallback: HeadlineFigures;
  stockValue: string;
  netPosition: string;
  receivable: number;
  payable: number;
}) {
  const [period, setPeriod] = useState<api.KpiPeriod>('month');

  // The dashboard payload already carries the month, so the default period
  // paints immediately and only a changed period costs a request.
  const { data } = useQuery({
    queryKey: ['dashboard-kpis', period],
    queryFn: () => api.getDashboardKpis({ period }),
    enabled: period !== 'month',
    staleTime: 0,
  });

  const kpi = period === 'month' ? fallback : data ?? fallback;
  const cash = Number(kpi.cashInHand);

  return (
    <div className="standing">
      <div className="standing-head">
        <span>Your money</span>
        <div className="chart-range">
          <select
            value={period}
            onChange={(e) => setPeriod(e.target.value as api.KpiPeriod)}
            aria-label="Period for sales and purchases"
          >
            <option value="today">Today</option>
            <option value="month">This month</option>
            <option value="year">This year</option>
            <option value="all">All time</option>
          </select>
        </div>
      </div>

      <div className="standing-figures">
        <div className={`standing-figure lead${cash < 0 ? ' short' : ''}`}>
          <span className="label">Cash in hand</span>
          <span className="value"><Money value={kpi.cashInHand} /></span>
          {/* A negative figure here is the books saying money left a drawer
              that was already empty. Saying "what you can spend today" over
              it is worse than saying nothing. */}
          <span className="sub">
            {cash < 0
              ? 'overdrawn - check the cash book on Accounts'
              : `in the drawer as at ${formatDate(todayIsoDate())}`}
          </span>
        </div>
        <div className="standing-figure">
          <span className="label">Total sale</span>
          <span className="value"><Money value={kpi.totalSale} /></span>
          <span className="sub">billed {kpi.period.label.toLowerCase()}, after discounts</span>
        </div>
        <div className="standing-figure">
          <span className="label">Total purchase</span>
          <span className="value"><Money value={kpi.totalPurchase} /></span>
          <span className="sub">bought in {kpi.period.label.toLowerCase()}</span>
        </div>
      </div>

      <div className="standing-aside">
        <span>
          In the bank <strong><Money value={kpi.bankBalance} /></strong>
        </span>
        <span>
          Stock on the shelves <strong><Money value={stockValue} /></strong>
        </span>
        <span>
          Business is worth <strong><Money value={netPosition} /></strong>
        </span>
      </div>

      <SolvencyRule receivable={receivable} payable={payable} />
    </div>
  );
}

/** Ordered and paid for, perhaps, but not on the shelf - so not in stock value. */
function PendingArrivals({ rows }: { rows: PendingArrival[] }) {
  return (
    <>
      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table className="data-table">
          <thead>
            <tr>
              <th>Supplier</th>
              <th>Ref</th>
              <th>Ordered</th>
              <th>Expected</th>
              <th className="text-right">Value</th>
              <th className="text-right">Still to pay</th>
              <th>Arrival</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td>{r.supplier}</td>
                <td className="cell-muted">{r.invoiceNumber}</td>
                <td className="cell-muted">{formatDate(r.invoiceDate)}</td>
                <td className="cell-muted">{r.expectedArrivalDate ? formatDate(r.expectedArrivalDate) : 'not given'}</td>
                <td className="text-right"><Money value={r.total} /></td>
                <td className="text-right"><Money value={r.balance} /></td>
                <td>
                  <span className={`badge ${r.arrivalStatus === 'PARTIAL' ? 'partial' : 'unpaid'}`}>
                    {r.arrivalStatus === 'PARTIAL' ? 'Part arrived' : 'Pending'}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted-3" style={{ fontSize: 12, marginTop: 8 }}>
        These are not counted in stock on hand or stock value - confirm arrival on the Purchases page.
      </p>
    </>
  );
}
