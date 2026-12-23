/**
 * The Company Ledger: every rupee between this shop and a company it buys
 * from, on one screen.
 *
 * Four numbers are deliberately kept apart at the top, because the shop
 * conflating them is the whole reason this page exists:
 *
 *   Total purchases  - what they have billed us
 *   Total payments   - what we have sent them
 *   Outstanding      - what we still owe
 *   Credit / advance - what they are holding of ours
 *
 * Outstanding and credit are never both non-zero: an account is either owed
 * or in credit. Company expenses (freight, loading) are shown further down
 * and never touch any of the four - they are a cost of doing business, not
 * money owed to anyone.
 */
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as api from '../api/resources';
import type { Account, CompanyLedger, CompanyLedgerRow, CompanySummaryRow, LedgerRowType } from '../api/types';
import { formatMoney, formatDate, todayIsoDate } from '../lib/format';
import { LoadingState, ErrorBanner, EmptyState } from '../components/StatusBits';
import { Modal } from '../components/Modal';
import { AccountBalanceNote } from '../components/AccountBalanceNote';
import { ApiError } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { hasOwnerPowers } from '../api/types';
import { printReport } from '../components/PrintReport';
import { getBusiness } from '../lib/printBrand';
import { IconPrint, IconPayOut, IconSearch } from '../components/icons';

const TYPE_LABELS: Record<LedgerRowType, string> = {
  OPENING: 'Opening balance',
  PURCHASE: 'Purchase',
  PAYMENT: 'Payment',
  ADVANCE: 'Advance',
  RETURN: 'Return / credit',
  ADJUSTMENT: 'Adjustment',
  EXPENSE: 'Expense',
};

export function CompanyLedgerPage() {
  const [selected, setSelected] = useState<number | null>(null);
  const [search, setSearch] = useState('');

  const { data: companies, isLoading, error } = useQuery({
    queryKey: ['ledger-companies'],
    queryFn: () => api.listLedgerCompanies(),
    staleTime: 0,
  });

  const filtered = useMemo(() => {
    const all = companies ?? [];
    if (!search.trim()) return all;
    const q = search.trim().toLowerCase();
    return all.filter((c) => `${c.name} ${c.phone ?? ''} ${c.address ?? ''}`.toLowerCase().includes(q));
  }, [companies, search]);

  const totals = useMemo(() => {
    const all = companies ?? [];
    return {
      outstanding: all.reduce((sum, c) => sum + Number(c.outstanding), 0),
      credit: all.reduce((sum, c) => sum + Number(c.creditBalance), 0),
      purchases: all.reduce((sum, c) => sum + Number(c.totalPurchases), 0),
      payments: all.reduce((sum, c) => sum + Number(c.totalPayments), 0),
    };
  }, [companies]);

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Company Ledger</h1>
          <p className="subtitle">
            Purchases, payments, advances and credit for every company you buy from.
          </p>
        </div>
      </div>

      {isLoading && <LoadingState label="Opening the ledger…" />}
      {error && <ErrorBanner message="Could not load the company ledger." />}

      {companies && companies.length === 0 && (
        <EmptyState label="No companies yet. Add one on the Companies & Suppliers page." />
      )}

      {companies && companies.length > 0 && (
        <>
          <div className="stat-grid" style={{ marginBottom: 18 }}>
            <div className="stat-card">
              <div className="label">Total purchases</div>
              <div className="value">{formatMoney(totals.purchases)}</div>
              <div className="hint">billed to you, all companies</div>
            </div>
            <div className="stat-card">
              <div className="label">Total payments</div>
              <div className="value">{formatMoney(totals.payments)}</div>
              <div className="hint">sent to companies</div>
            </div>
            <div className={`stat-card${totals.outstanding > 0 ? ' danger' : ''}`}>
              <div className="label">Outstanding payable</div>
              <div className="value">{formatMoney(totals.outstanding)}</div>
              <div className="hint">what you still owe</div>
            </div>
            <div className="stat-card accent">
              <div className="label">Advance / credit held</div>
              <div className="value">{formatMoney(totals.credit)}</div>
              <div className="hint">your money, with them</div>
            </div>
          </div>

          <div className="toolbar">
            <input
              type="search"
              placeholder="Search company name or phone…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>

          {filtered.length === 0 ? (
            <EmptyState label="No company matches that search." />
          ) : (
            <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Company</th>
                    <th className="text-right">Purchases</th>
                    <th className="text-right">Payments</th>
                    <th className="text-right">Outstanding</th>
                    <th className="text-right">Credit held</th>
                    <th className="text-right">Expenses</th>
                    <th>Last dealt</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((c) => (
                    <CompanyRow key={c.id} company={c} onOpen={() => setSelected(c.id)} />
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <p className="muted-3" style={{ fontSize: 12.5, marginTop: 10 }}>
            Expenses are shown for context only. Freight, loading and delivery charges are running
            costs - they are never added to what a company is owed.
          </p>
        </>
      )}

      {selected !== null && <CompanyLedgerModal supplierId={selected} onClose={() => setSelected(null)} />}
    </div>
  );
}

function CompanyRow({ company, onOpen }: { company: CompanySummaryRow; onOpen: () => void }) {
  const outstanding = Number(company.outstanding);
  const credit = Number(company.creditBalance);

  return (
    <tr>
      <td>
        <button className="link-cell" onClick={onOpen} title={`Open ${company.name}'s ledger`}>
          {company.name}
        </button>
        {company.phone && <div className="cell-muted" style={{ fontSize: 11.5 }}>{company.phone}</div>}
      </td>
      <td className="text-right">{formatMoney(company.totalPurchases)}</td>
      <td className="text-right">{formatMoney(company.totalPayments)}</td>
      <td className="text-right">
        {outstanding > 0 ? <strong>{formatMoney(outstanding)}</strong> : <span className="cell-muted">-</span>}
      </td>
      <td className="text-right">
        {credit > 0 ? (
          <span className="badge paid">{formatMoney(credit)}</span>
        ) : (
          <span className="cell-muted">-</span>
        )}
      </td>
      <td className="text-right cell-muted">{formatMoney(company.relatedExpenses)}</td>
      <td className="cell-muted">
        {company.lastPurchaseDate ? formatDate(company.lastPurchaseDate) : 'never'}
      </td>
      <td>
        <div className="row" style={{ gap: 4, justifyContent: 'flex-end' }}>
          <button className="btn secondary small" onClick={onOpen}>
            Open ledger
          </button>
        </div>
      </td>
    </tr>
  );
}

/* ───────────────────────── one company ───────────────────────── */

type Panel = 'none' | 'pay' | 'advance' | 'adjust' | 'apply';

function CompanyLedgerModal({ supplierId, onClose }: { supplierId: number; onClose: () => void }) {
  const { user } = useAuth();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [type, setType] = useState('ALL');
  const [paymentStatus, setPaymentStatus] = useState('ALL');
  const [panel, setPanel] = useState<Panel>('none');

  const filters = { from: from || undefined, to: to || undefined, type, paymentStatus };

  const { data, isLoading, error } = useQuery({
    queryKey: ['company-ledger', supplierId, filters],
    queryFn: () => api.getCompanyLedger(supplierId, filters),
    staleTime: 0,
  });

  const credit = Number(data?.summary.creditBalance ?? 0);
  const unapplied = Number(data?.summary.unappliedPayments ?? 0);
  const outstanding = Number(data?.summary.outstanding ?? 0);

  function printLedger() {
    if (!data) return;
    printReport({
      title: 'Company Ledger',
      subtitle: data.company.name,
      dateRange:
        data.period.from || data.period.to
          ? `${data.period.from ? formatDate(data.period.from) : 'the start'} to ${
              data.period.to ? formatDate(data.period.to) : 'today'
            }`
          : 'All time',
      business: getBusiness(),
      party: {
        label: 'Company',
        name: data.company.name,
        phone: data.company.phone ?? undefined,
        village: data.company.address ?? undefined,
      },
      summary: [
        { label: 'Total purchases', value: formatMoney(data.summary.totalPurchases) },
        { label: 'Total payments', value: formatMoney(data.summary.totalPayments) },
        {
          label: outstanding > 0 ? 'Outstanding payable' : 'Advance / credit held',
          value: formatMoney(outstanding > 0 ? outstanding : credit),
          highlight: true,
        },
      ],
      sections: [
        {
          heading: 'Account',
          columns: [
            { key: 'date', label: 'Date' },
            { key: 'kind', label: 'Type' },
            { key: 'reference', label: 'Reference' },
            { key: 'description', label: 'Details' },
            { key: 'debit', label: 'Billed', money: true },
            { key: 'credit', label: 'Paid', money: true },
            { key: 'balance', label: 'Balance', money: true },
          ],
          rows: data.rows
            .filter((r) => r.type !== 'EXPENSE')
            .map((r) => ({
              date: formatDate(r.date),
              kind: TYPE_LABELS[r.type],
              reference: r.reference,
              description: r.description,
              debit: r.debit,
              credit: r.credit,
              balance: r.balance,
            })),
          emptyLabel: 'Nothing on this account yet.',
        },
        ...(data.rows.some((r) => r.type === 'EXPENSE')
          ? [
              {
                heading: 'Related expenses (not part of the balance)',
                columns: [
                  { key: 'date', label: 'Date' },
                  { key: 'reference', label: 'Category' },
                  { key: 'description', label: 'Details' },
                  { key: 'amount', label: 'Amount', money: true as const },
                ],
                rows: data.rows
                  .filter((r) => r.type === 'EXPENSE')
                  .map((r) => ({
                    date: formatDate(r.date),
                    reference: r.reference,
                    description: r.description,
                    amount: r.amount ?? '',
                  })),
                emptyLabel: '',
              },
            ]
          : []),
      ],
      note:
        outstanding > 0
          ? `${formatMoney(outstanding)} is still owed to ${data.company.name}.`
          : credit > 0
            ? `${formatMoney(credit)} is held by ${data.company.name} as advance credit.`
            : 'This account is fully settled.',
      signatures: true,
    });
  }

  return (
    <Modal title={data?.company.name ?? 'Company ledger'} onClose={onClose}>
      {isLoading && <LoadingState />}
      {error && <ErrorBanner message="Could not load this company's ledger." />}

      {data && (
        <>
          <div className="party-head">
            <div className="party-meta">
              {data.company.phone && <span>{data.company.phone}</span>}
              {data.company.address && <span>{data.company.address}</span>}
            </div>
            <div className="btn-row">
              <button className="btn secondary small" onClick={printLedger}>
                <IconPrint size={14} /> Print ledger
              </button>
              <button className="btn secondary small" onClick={() => setPanel('advance')}>
                Record advance
              </button>
              <button className="btn small" onClick={() => setPanel('pay')}>
                <IconPayOut size={14} /> Record payment
              </button>
            </div>
          </div>

          <LedgerSummary ledger={data} />

          {unapplied > 0 && data.openInvoices.length > 0 && (
            <div className="notice-info" style={{ marginTop: 14 }}>
              <strong>{formatMoney(unapplied)} is sitting unapplied.</strong> It has already left your
              account - putting it against an open invoice only records which invoice it paid for.{' '}
              <button type="button" className="btn small" onClick={() => setPanel('apply')}>
                Apply to an invoice
              </button>
            </div>
          )}

          {hasOwnerPowers(user) && (
            <div className="btn-row" style={{ marginTop: 12 }}>
              <button className="btn ghost small" onClick={() => setPanel('adjust')}>
                Record an adjustment
              </button>
            </div>
          )}

          <LedgerFilters
            from={from}
            to={to}
            type={type}
            paymentStatus={paymentStatus}
            onFrom={setFrom}
            onTo={setTo}
            onType={setType}
            onPaymentStatus={setPaymentStatus}
            count={data.rows.length}
          />

          {(from || to) && (
            <div className="period-strip">
              <span>
                Opening <strong>{formatMoney(data.period.openingBalance)}</strong>
              </span>
              <span>
                Billed <strong>{formatMoney(data.period.purchases)}</strong>
              </span>
              <span>
                Paid <strong>{formatMoney(data.period.payments)}</strong>
              </span>
              <span>
                Closing <strong>{formatMoney(data.period.closingBalance)}</strong>
              </span>
            </div>
          )}

          <LedgerTable rows={data.rows} />
        </>
      )}

      {panel === 'pay' && data && (
        <CompanyPaymentForm
          supplierId={supplierId}
          companyName={data.company.name}
          outstanding={outstanding}
          advance={false}
          onClose={() => setPanel('none')}
        />
      )}
      {panel === 'advance' && data && (
        <CompanyPaymentForm
          supplierId={supplierId}
          companyName={data.company.name}
          outstanding={outstanding}
          advance
          onClose={() => setPanel('none')}
        />
      )}
      {panel === 'apply' && data && (
        <ApplyCreditForm ledger={data} onClose={() => setPanel('none')} />
      )}
      {panel === 'adjust' && data && (
        <AdjustmentForm
          supplierId={supplierId}
          companyName={data.company.name}
          onClose={() => setPanel('none')}
        />
      )}
    </Modal>
  );
}

function LedgerSummary({ ledger }: { ledger: CompanyLedger }) {
  const outstanding = Number(ledger.summary.outstanding);
  const credit = Number(ledger.summary.creditBalance);

  return (
    <>
      <div className="section-label" style={{ marginTop: 16 }}>The position today</div>
      <div className="stat-grid">
        <div className="stat-card">
          <div className="label">Total purchases</div>
          <div className="value">{formatMoney(ledger.summary.totalPurchases)}</div>
          <div className="hint">what they billed you</div>
        </div>
        <div className="stat-card">
          <div className="label">Total payments</div>
          <div className="value">{formatMoney(ledger.summary.totalPayments)}</div>
          <div className="hint">what you sent them</div>
        </div>
        <div className={`stat-card${outstanding > 0 ? ' danger' : ''}`}>
          <div className="label">Outstanding payable</div>
          <div className="value">{formatMoney(outstanding)}</div>
          <div className="hint">{outstanding > 0 ? 'still to pay' : 'nothing owed'}</div>
        </div>
        <div className={`stat-card${credit > 0 ? ' accent' : ''}`}>
          <div className="label">Advance / credit</div>
          <div className="value">{formatMoney(credit)}</div>
          <div className="hint">
            {credit > 0 ? `${formatMoney(ledger.summary.unappliedPayments)} not yet on an invoice` : 'none held'}
          </div>
        </div>
      </div>

      {Number(ledger.summary.relatedExpenses) > 0 && (
        <p className="muted-3" style={{ fontSize: 12.5, marginTop: 8 }}>
          {formatMoney(ledger.summary.relatedExpenses)} of expenses (freight, loading and the like)
          are recorded against this company. They are running costs and are <strong>not</strong>{' '}
          included in any figure above.
        </p>
      )}
    </>
  );
}

function LedgerFilters({
  from,
  to,
  type,
  paymentStatus,
  onFrom,
  onTo,
  onType,
  onPaymentStatus,
  count,
}: {
  from: string;
  to: string;
  type: string;
  paymentStatus: string;
  onFrom: (v: string) => void;
  onTo: (v: string) => void;
  onType: (v: string) => void;
  onPaymentStatus: (v: string) => void;
  count: number;
}) {
  return (
    <div className="filter-bar" style={{ marginTop: 16 }}>
      <label className="field inline">
        <span>From</span>
        <input type="date" value={from} max={to || undefined} onChange={(e) => onFrom(e.target.value)} />
      </label>
      <label className="field inline">
        <span>To</span>
        <input type="date" value={to} min={from || undefined} onChange={(e) => onTo(e.target.value)} />
      </label>
      <label className="field inline">
        <span>Type</span>
        <select value={type} onChange={(e) => onType(e.target.value)}>
          <option value="ALL">Everything</option>
          <option value="PURCHASE">Purchases</option>
          <option value="PAYMENT">Payments</option>
          <option value="ADVANCE">Advances</option>
          <option value="RETURN">Returns &amp; credits</option>
          <option value="ADJUSTMENT">Adjustments</option>
          <option value="EXPENSE">Expenses</option>
        </select>
      </label>
      <label className="field inline">
        <span>Invoice status</span>
        <select value={paymentStatus} onChange={(e) => onPaymentStatus(e.target.value)}>
          <option value="ALL">Any</option>
          <option value="UNPAID">Unpaid</option>
          <option value="PARTIALLY_PAID">Part paid</option>
          <option value="PAID">Paid</option>
        </select>
      </label>
      <span className="filter-count">{count} entr{count === 1 ? 'y' : 'ies'}</span>
      {(from || to || type !== 'ALL' || paymentStatus !== 'ALL') && (
        <button
          type="button"
          className="btn ghost small"
          onClick={() => {
            onFrom('');
            onTo('');
            onType('ALL');
            onPaymentStatus('ALL');
          }}
        >
          Clear
        </button>
      )}
    </div>
  );
}

function LedgerTable({ rows }: { rows: CompanyLedgerRow[] }) {
  if (rows.length === 0) return <EmptyState label="Nothing on this account for those filters." />;

  return (
    <div className="card" style={{ padding: 0, overflowX: 'auto', marginTop: 12 }}>
      <table className="data-table">
        <thead>
          <tr>
            <th>Date</th>
            <th>Type</th>
            <th>Reference</th>
            <th>Details</th>
            <th>Method</th>
            <th className="text-right">Billed</th>
            <th className="text-right">Paid</th>
            <th className="text-right">Balance</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={`${r.type}-${r.id}`} className={r.type === 'EXPENSE' ? 'row-aside' : undefined}>
              <td>{formatDate(r.date)}</td>
              <td>
                <span className={`badge ${badgeTone(r.type)}`}>{TYPE_LABELS[r.type]}</span>
              </td>
              <td className="cell-muted">{r.reference}</td>
              <td>
                {r.description}
                {r.type === 'PURCHASE' && r.invoiceBalance != null && Number(r.invoiceBalance) > 0 && (
                  <div className="cell-muted" style={{ fontSize: 11.5 }}>
                    {formatMoney(r.invoiceBalance)} still owing on this invoice
                  </div>
                )}
                {(r.type === 'ADVANCE' || r.type === 'PAYMENT') &&
                  r.unapplied != null &&
                  Number(r.unapplied) > 0 && (
                    <div className="cell-muted" style={{ fontSize: 11.5 }}>
                      {formatMoney(r.unapplied)} not yet applied to an invoice
                    </div>
                  )}
              </td>
              <td className="cell-muted">
                {r.type === 'EXPENSE'
                  ? r.account ?? '-'
                  : r.method
                    ? `${r.method === 'BANK' ? 'Bank' : 'Cash'}${r.account ? ` - ${r.account}` : ''}`
                    : '-'}
              </td>
              {/* An expense shows its amount in its own column and leaves the
                  ledger columns blank, so no reader can mistake it for money
                  owed to the company. */}
              <td className="text-right">
                {r.type === 'EXPENSE' ? (
                  <span className="cell-muted">{formatMoney(r.amount)} expense</span>
                ) : r.debit ? (
                  formatMoney(r.debit)
                ) : (
                  ''
                )}
              </td>
              <td className="text-right">{r.credit ? formatMoney(r.credit) : ''}</td>
              <td className="text-right">
                {r.balance === '' ? <span className="cell-muted">-</span> : formatMoney(r.balance)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function badgeTone(type: LedgerRowType): string {
  if (type === 'ADVANCE') return 'paid';
  if (type === 'PAYMENT') return 'paid';
  if (type === 'PURCHASE') return 'unpaid';
  if (type === 'EXPENSE') return 'muted';
  return 'partial';
}

/* ───────────────────────── forms ───────────────────────── */

function CompanyPaymentForm({
  supplierId,
  companyName,
  outstanding,
  advance,
  onClose,
}: {
  supplierId: number;
  companyName: string;
  outstanding: number;
  advance: boolean;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const { data: accounts } = useQuery({ queryKey: ['accounts'], queryFn: api.listAccounts });
  const [amount, setAmount] = useState(advance ? '' : outstanding > 0 ? outstanding.toFixed(2) : '');
  const [accountId, setAccountId] = useState<number | ''>('');
  const [paymentDate, setPaymentDate] = useState(todayIsoDate());
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<string | null>(null);

  const entered = Number(amount || 0);
  const excess = advance ? entered : Math.max(0, entered - outstanding);

  const save = useMutation({
    mutationFn: () => {
      const method = (accounts ?? []).find((a: Account) => a.id === accountId)?.type === 'BANK' ? 'BANK' : 'CASH';
      return api.recordCompanyPayment(supplierId, {
        accountId: Number(accountId),
        amount: entered,
        method,
        paymentDate,
        notes: notes || undefined,
        advance,
      });
    },
    onSuccess: () => {
      onClose();
      for (const k of ['company-ledger', 'ledger-companies', 'suppliers', 'purchases', 'accounts', 'dashboard']) {
        qc.invalidateQueries({ queryKey: [k] });
      }
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Could not record that payment.'),
  });

  return (
    <Modal
      title={advance ? `Advance to ${companyName}` : `Pay ${companyName}`}
      onClose={onClose}
    >
      {error && <ErrorBanner message={error} />}

      <p className="muted" style={{ marginTop: 0 }}>
        {advance ? (
          <>
            Money sent before there is anything to put it against. It is held as credit on this
            company's account until a purchase uses it - <strong>no invoice is invented for it</strong>,
            and no stock is created.
          </>
        ) : (
          <>
            <strong>{formatMoney(outstanding)}</strong> outstanding. Applied to the oldest invoices
            first; anything over that is kept as credit.
          </>
        )}
      </p>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          if (!accountId) return setError('Choose which account the money comes from.');
          if (entered <= 0) return setError('Enter an amount.');
          save.mutate();
        }}
      >
        <div className="form-grid">
          <div className="field">
            <label htmlFor="cl-amount">Amount</label>
            <input
              id="cl-amount"
              type="number"
              step="0.01"
              min="0"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              autoFocus
              required
            />
          </div>
          <div className="field">
            <label htmlFor="cl-account">Paid from</label>
            <select
              id="cl-account"
              value={accountId}
              onChange={(e) => setAccountId(e.target.value ? Number(e.target.value) : '')}
              required
            >
              <option value="">Choose…</option>
              {(accounts ?? []).map((a: Account) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
            <AccountBalanceNote
              account={(accounts ?? []).find((a: Account) => a.id === accountId)}
              amount={entered}
              direction="out"
            />
          </div>
          <div className="field">
            <label htmlFor="cl-date">Date</label>
            <input id="cl-date" type="date" value={paymentDate} onChange={(e) => setPaymentDate(e.target.value)} required />
          </div>
          <div className="field">
            <label htmlFor="cl-note">Note</label>
            <input
              id="cl-note"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder={advance ? 'e.g. sent ahead of the urea order' : ''}
            />
          </div>
        </div>

        {excess > 0 && (
          <div className="notice-info" style={{ marginTop: 12 }}>
            {formatMoney(excess)} will be held as <strong>company credit</strong>, ready to put
            against a future purchase. Nothing is lost.
          </div>
        )}

        <div className="btn-row" style={{ justifyContent: 'flex-end', marginTop: 16 }}>
          <button type="button" className="btn secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn" disabled={save.isPending}>
            {save.isPending ? 'Saving…' : advance ? 'Record advance' : 'Record payment'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function ApplyCreditForm({ ledger, onClose }: { ledger: CompanyLedger; onClose: () => void }) {
  const qc = useQueryClient();
  const [purchaseId, setPurchaseId] = useState<number | ''>(ledger.openInvoices[0]?.id ?? '');
  const [amount, setAmount] = useState('');
  const [error, setError] = useState<string | null>(null);

  const invoice = ledger.openInvoices.find((i) => i.id === purchaseId);
  const available = Number(ledger.summary.unappliedPayments);
  const mostThatFits = invoice ? Math.min(available, Number(invoice.balance)) : 0;

  const save = useMutation({
    mutationFn: () =>
      api.applyCompanyCredit(ledger.company.id, {
        purchaseId: Number(purchaseId),
        amount: amount ? Number(amount) : undefined,
      }),
    onSuccess: () => {
      onClose();
      for (const k of ['company-ledger', 'ledger-companies', 'suppliers', 'purchases', 'dashboard']) {
        qc.invalidateQueries({ queryKey: [k] });
      }
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Could not apply that credit.'),
  });

  return (
    <Modal title="Apply credit to an invoice" onClose={onClose}>
      {error && <ErrorBanner message={error} />}
      <p className="muted" style={{ marginTop: 0 }}>
        <strong>{formatMoney(available)}</strong> has been paid to {ledger.company.name} without
        being matched to an invoice. This only records which invoice it settled -{' '}
        <strong>no further money leaves your account.</strong>
      </p>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          if (!purchaseId) return setError('Choose an invoice.');
          save.mutate();
        }}
      >
        <div className="form-grid">
          <div className="field">
            <label htmlFor="ac-invoice">Invoice</label>
            <select
              id="ac-invoice"
              value={purchaseId}
              onChange={(e) => setPurchaseId(e.target.value ? Number(e.target.value) : '')}
              required
            >
              <option value="">Choose…</option>
              {ledger.openInvoices.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.invoiceNumber} - {formatDate(i.invoiceDate)} - {formatMoney(i.balance)} owing
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="ac-amount">Amount</label>
            <input
              id="ac-amount"
              type="number"
              step="0.01"
              min="0"
              max={mostThatFits || undefined}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder={mostThatFits ? mostThatFits.toFixed(2) : ''}
            />
            <span className="hint">
              Leave blank to apply as much as fits ({formatMoney(mostThatFits)}).
            </span>
          </div>
        </div>

        <div className="btn-row" style={{ justifyContent: 'flex-end', marginTop: 16 }}>
          <button type="button" className="btn secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn" disabled={save.isPending || !purchaseId}>
            {save.isPending ? 'Applying…' : 'Apply credit'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/**
 * A correction with no money behind it.
 *
 * Owner-only, and it insists on a reason, because this is the one entry that
 * changes what a company is owed without anything having happened in the real
 * world. A year later the reason is the only thing that explains the figure.
 */
function AdjustmentForm({
  supplierId,
  companyName,
  onClose,
}: {
  supplierId: number;
  companyName: string;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [direction, setDirection] = useState<'DEBIT' | 'CREDIT'>('CREDIT');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [adjustmentDate, setAdjustmentDate] = useState(todayIsoDate());
  const [error, setError] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: () =>
      api.recordCompanyAdjustment(supplierId, {
        direction,
        amount: Number(amount),
        reason: reason.trim(),
        adjustmentDate,
      }),
    onSuccess: () => {
      onClose();
      for (const k of ['company-ledger', 'ledger-companies', 'suppliers', 'dashboard']) {
        qc.invalidateQueries({ queryKey: [k] });
      }
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Could not record that adjustment.'),
  });

  return (
    <Modal title={`Adjust ${companyName}'s account`} onClose={onClose}>
      {error && <ErrorBanner message={error} />}
      <p className="muted" style={{ marginTop: 0 }}>
        For a credit note, an agreed write-down, or a wrong opening balance.{' '}
        <strong>No money moves</strong> - if cash or bank is involved, record a payment instead.
      </p>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          if (Number(amount) <= 0) return setError('Enter an amount.');
          if (!reason.trim()) return setError('Say what this adjustment is for.');
          save.mutate();
        }}
      >
        <div className="field">
          <label>What is this?</label>
          <div className="segmented">
            <button
              type="button"
              className={direction === 'CREDIT' ? 'active' : ''}
              onClick={() => setDirection('CREDIT')}
            >
              Reduce what we owe
            </button>
            <button
              type="button"
              className={direction === 'DEBIT' ? 'active' : ''}
              onClick={() => setDirection('DEBIT')}
            >
              Increase what we owe
            </button>
          </div>
        </div>

        <div className="form-grid" style={{ marginTop: 12 }}>
          <div className="field">
            <label htmlFor="adj-amount">Amount</label>
            <input
              id="adj-amount"
              type="number"
              step="0.01"
              min="0"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              required
            />
          </div>
          <div className="field">
            <label htmlFor="adj-date">Date</label>
            <input
              id="adj-date"
              type="date"
              value={adjustmentDate}
              onChange={(e) => setAdjustmentDate(e.target.value)}
              required
            />
          </div>
          <div className="field" style={{ gridColumn: '1 / -1' }}>
            <label htmlFor="adj-reason">Reason</label>
            <input
              id="adj-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. credit note for a damaged carton"
              required
            />
          </div>
        </div>

        <div className="btn-row" style={{ justifyContent: 'flex-end', marginTop: 16 }}>
          <button type="button" className="btn secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn" disabled={save.isPending}>
            {save.isPending ? 'Saving…' : 'Record adjustment'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
