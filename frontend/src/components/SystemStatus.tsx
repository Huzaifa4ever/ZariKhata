import { useQuery } from '@tanstack/react-query';
import * as api from '../api/resources';
import { formatBytes, formatDateTime, formatDuration, timeAgo } from '../lib/format';
import { ErrorBanner } from './StatusBits';
import { IconAlert } from './icons';

/**
 * How the installation itself is doing: backups, how much data there is, what
 * the API is being asked to do, and the machine it runs on.
 *
 * Visible to the owner and to the super admin. The owner needs to be able to
 * see that last night's backup ran without phoning anybody; the administrator
 * needs the same screen when they are the one being phoned.
 *
 * One rule governs every figure here: a number that cannot be trusted at face
 * value says so next to itself. The request counts are labelled with when
 * counting began, because they start again on every deploy. The page-view
 * figure prints the reason it is missing rather than a zero. An empty backup
 * list says "no backups recorded", not "0 KB". Infrastructure pages lose their
 * value the moment somebody learns to distrust one number on them.
 */
export function SystemStatus() {
  const { data, isLoading, error } = useQuery({
    queryKey: ['system'],
    queryFn: api.getSystemSnapshot,
    // Fresh enough to be worth reading, idle enough not to be a load in itself.
    refetchInterval: 60_000,
  });

  if (error) return <ErrorBanner message={error instanceof Error ? error.message : 'Could not load system information'} />;
  if (isLoading || !data) return <div className="card"><p className="muted" style={{ margin: 0 }}>Loading system information…</p></div>;

  return (
    <div className="settings-layout">
      {/* Backups first and on the wider side. It is the only thing on this
          page that can quietly stop working and cost something real. */}
      <div className="settings-col">
        <BackupsCard backups={data.backups} />
        <DatabaseCard database={data.database} />
      </div>
      <div className="settings-col">
        <ApiCard api={data.api} rateLimitPerMinute={data.server.rateLimitPerMinute} />
        <FrontendCard />
        <ServerCard server={data.server} />
      </div>
    </div>
  );
}

/* ───────────────────────────── backups ───────────────────────────── */

const HEALTH: Record<string, { badge: string; word: string }> = {
  healthy: { badge: 'paid', word: 'Running' },
  stale: { badge: 'partial', word: 'Overdue' },
  failing: { badge: 'unpaid', word: 'Failing' },
  none: { badge: 'muted', word: 'None yet' },
};

function BackupsCard({ backups }: { backups: api.SystemSnapshot['backups'] }) {
  const health = HEALTH[backups.health] ?? HEALTH.none;

  return (
    <div className="card">
      <div className="row-between" style={{ marginBottom: 10 }}>
        <h3 style={{ margin: 0 }}>Backups</h3>
        <span className={`badge ${health.badge}`}>{health.word}</span>
      </div>

      {backups.health === 'failing' && (
        <div className="notice-danger" style={{ marginBottom: 14 }}>
          <strong>The last backup attempt failed.</strong>{' '}
          {backups.lastAttempt?.error || 'No reason was recorded.'}{' '}
          {backups.lastSuccessLabel
            ? `The most recent good copy is from ${backups.lastSuccessLabel}.`
            : 'There is no successful backup on record.'}
        </div>
      )}
      {backups.health === 'stale' && (
        <div className="notice-danger" style={{ marginBottom: 14 }}>
          <IconAlert size={16} /> No backup has succeeded for{' '}
          {formatDuration((backups.hoursSinceLastSuccess ?? 0) * 3600)}. It should run every night at
          2am. Check that the server is reachable.
        </div>
      )}
      {backups.health === 'none' && (
        <div className="notice-info" style={{ marginBottom: 14 }}>
          No backup has been recorded yet. The nightly job writes one here the first time it runs.
        </div>
      )}

      <div className="callout" style={{ marginBottom: 14 }}>
        <div className="row-between">
          <span>Last good copy</span>
          {/* Two lines rather than one long value: "how long ago" is the
              glance, the timestamp is the record, and together on one line
              they force the label to wrap on a phone. */}
          <span style={{ whiteSpace: 'normal', textAlign: 'right' }}>
            {backups.lastSuccessAt ? (
              <>
                {timeAgo(backups.lastSuccessAt)}
                <div className="muted" style={{ fontSize: 12 }}>{backups.lastSuccessLabel}</div>
              </>
            ) : (
              '—'
            )}
          </span>
        </div>
        <div className="row-between">
          <span>Next one due</span>
          <span>{backups.nextRunLabel}</span>
        </div>
        <div className="row-between">
          <span>Size of the last copy</span>
          <span>{formatBytes(backups.latestSizeBytes)}</span>
        </div>
        <div className="row-between">
          <span>Copies kept</span>
          <span>
            {backups.successCount}
            {backups.failureCount > 0 && `, ${backups.failureCount} failed`} · {formatBytes(backups.totalSizeBytes)}
          </span>
        </div>
      </div>

      <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
        Every night at 2am the whole database is compressed to a file on the server, checksummed,
        and recorded here. Copies from the last {backups.retentionDays} days are all kept; older
        than that, one per month is kept and the rest removed.
      </p>

      {backups.recent.length > 0 && (
        <div className="table-wrap" style={{ marginTop: 6 }}>
          <table className="data-table">
            <thead>
              <tr>
                <th>When</th>
                <th>Result</th>
                <th className="text-right">Size</th>
                <th className="text-right">Took</th>
              </tr>
            </thead>
            <tbody>
              {backups.recent.map((b) => (
                <tr key={b.id}>
                  <td>{b.label}</td>
                  <td>
                    <span className={`badge ${b.status === 'SUCCESS' ? 'paid' : 'unpaid'}`}>
                      {b.status === 'SUCCESS' ? 'OK' : 'Failed'}
                    </span>
                    {b.error && <div className="hint hint-danger" style={{ marginTop: 3 }}>{b.error}</div>}
                  </td>
                  <td className="text-right">{formatBytes(b.sizeBytes)}</td>
                  <td className="text-right">{b.durationMs === null ? '—' : `${(b.durationMs / 1000).toFixed(1)}s`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/* ───────────────────────────── database ───────────────────────────── */

/**
 * Turns the measured growth rate into the sentence the number is actually
 * for. Nobody reads "290 bytes per day" and concludes anything; "at this rate
 * the space allowed would last longer than the shop will" is the finding.
 */
function describeHeadroom(sizeBytes: number | null, allowance: number, perDay: number | null): string | null {
  if (perDay === null || perDay <= 0 || sizeBytes === null) return null;
  const yearsLeft = (allowance - sizeBytes) / perDay / 365;
  if (yearsLeft > 200) return 'At the rate it is growing, the space allowed will never run out.';
  if (yearsLeft > 20) return `At the rate it is growing, there is room for well over ${Math.floor(yearsLeft / 10) * 10} years.`;
  return `At the rate it is growing, there is room for about ${Math.max(1, Math.round(yearsLeft))} more years.`;
}

function DatabaseCard({ database }: { database: api.SystemSnapshot['database'] }) {
  const { records } = database;
  const usedPercent = database.sizeBytes === null
    ? null
    : (database.sizeBytes / database.allowanceBytes) * 100;
  const headroom = describeHeadroom(database.sizeBytes, database.allowanceBytes, database.growthBytesPerDay);

  const groups: Array<[string, Array<[string, number]>]> = [
    ['Your records', [
      ['Sales invoices', records.sales],
      ['Purchases', records.purchases],
      ['Payments', records.payments],
      ['Expenses', records.expenses],
      ['Products', records.products],
      ['Farmers', records.farmers],
      ['Companies', records.suppliers],
    ]],
    ['The accounting trail behind them', [
      ['Ledger entries', records.ledgerEntries],
      ['Stock movements', records.stockMovements],
      ['Account transactions', records.accountTransactions],
      ['Audit entries', records.auditEntries],
    ]],
  ];

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>Database</h3>

      <div className="callout" style={{ marginBottom: 14 }}>
        <div className="row-between" style={{ fontWeight: 600 }}>
          <span>Space used</span>
          <span>
            {formatBytes(database.sizeBytes)} of {formatBytes(database.allowanceBytes, 0)}
          </span>
        </div>
        {usedPercent !== null && (
          <div className="bar-track" style={{ marginTop: 8 }}>
            {/* A true-to-scale bar would be invisible, so there is a floor on
                the width. The figure above it is the honest one. */}
            <div className="bar-fill" style={{ width: `${Math.max(0.6, Math.min(100, usedPercent))}%` }} />
          </div>
        )}
        <div className="muted" style={{ fontSize: 12.5, marginTop: 7 }}>
          {usedPercent === null
            ? 'The database did not report its size.'
            : `${usedPercent < 0.01 ? 'Under 0.01' : usedPercent.toFixed(2)}% of the 50 GB included.`}
          {database.growthBytesPerDay !== null && ` Growing by about ${formatBytes(database.growthBytesPerDay)} a day.`}
        </div>
      </div>

      {headroom && <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>{headroom}</p>}

      {groups.map(([title, rows]) => (
        <div key={title} style={{ marginTop: 14 }}>
          <div className="sidebar-group-label" style={{ marginBottom: 6 }}>{title}</div>
          {rows.map(([label, count]) => (
            <div className="row-between" key={label}>
              <span className="muted">{label}</span>
              <span>{count.toLocaleString()}</span>
            </div>
          ))}
        </div>
      ))}

      <div className="row-between" style={{ marginTop: 12, fontWeight: 600, borderTop: '1px solid var(--border)', paddingTop: 10 }}>
        <span>Rows in total</span>
        <span>{database.totalRecords.toLocaleString()}</span>
      </div>
    </div>
  );
}

/* ───────────────────────────── api ───────────────────────────── */

function ApiCard({ api: stats, rateLimitPerMinute }: { api: api.SystemSnapshot['api']; rateLimitPerMinute: number }) {
  const busiestHour = Math.max(1, ...stats.perHour.map((h) => h.total));
  const peakPerMinute = busiestHour / 60;

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>API requests</h3>

      {/* The honesty line. These counters live in memory, so a deploy clears
          them; saying when counting started is the difference between a quiet
          day and a server that restarted ten minutes ago. */}
      <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
        Counted since the API last restarted, {timeAgo(stats.since)} — a new deployment starts these
        figures again. {stats.totalSinceStart.toLocaleString()} requests since then.
      </p>

      <div className="figures" style={{ margin: '14px 0' }}>
        <div className="figure">
          <span className="label">Last 24h</span>
          <span className="value">{stats.last24h.total.toLocaleString()}</span>
        </div>
        <div className="figure">
          <span className="label">Refused</span>
          <span className="value">{stats.last24h.clientError.toLocaleString()}</span>
        </div>
        <div className="figure">
          <span className="label">Errors</span>
          <span className="value" style={stats.last24h.serverError > 0 ? { color: 'var(--danger)' } : undefined}>
            {stats.last24h.serverError.toLocaleString()}
          </span>
        </div>
        <div className="figure">
          <span className="label">Typical reply</span>
          <span className="value">{stats.last24h.avgMs} ms</span>
        </div>
      </div>

      {stats.last24h.clientError > 0 && stats.last24h.serverError === 0 && (
        <p className="muted" style={{ marginTop: 0, fontSize: 12.5 }}>
          Refused requests are normal: a browser that has been signed out, a mistyped password, or a
          page asking for something before it has a session. They are not faults.
        </p>
      )}

      {stats.last24h.serverError > 0 && (
        <div className="notice-danger" style={{ marginBottom: 14 }}>
          <IconAlert size={16} /> {stats.last24h.serverError} request
          {stats.last24h.serverError === 1 ? '' : 's'} failed with a server error in the last day.
          Those are faults in the system, not mistyped entries.
        </div>
      )}

      <div className="sidebar-group-label" style={{ marginBottom: 6 }}>By hour</div>
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 2, height: 46, marginBottom: 6 }}>
        {stats.perHour.map((h) => (
          <div
            key={h.hour}
            title={`${formatDateTime(h.hour)} — ${h.total} request${h.total === 1 ? '' : 's'}${
              h.failed > 0 ? `, ${h.failed} failed` : ''
            }`}
            style={{
              flex: 1,
              height: `${Math.max(2, (h.total / busiestHour) * 100)}%`,
              borderRadius: 2,
              // Red means something broke. A refused request - a signed-out
              // browser, a wrong password, a rate limit - is the system doing
              // its job, so it does not get the alarm colour.
              background: h.failed > 0 ? 'var(--danger)' : 'var(--brand)',
              opacity: h.total === 0 ? 0.18 : 1,
            }}
          />
        ))}
      </div>
      <div className="muted" style={{ fontSize: 12, marginBottom: 14 }}>
        Busiest hour: {busiestHour.toLocaleString()} requests
        {/* Rounding a quiet shop to "about 0 a minute" reads like a fault. */}
        {peakPerMinute < 1
          ? ', under 1 a minute'
          : `, about ${Math.round(peakPerMinute)} a minute`}{' '}
        against a limit of {rateLimitPerMinute} a minute.
      </div>

      {stats.topRoutes.length > 0 && (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Most used</th>
                <th className="text-right">Calls</th>
                <th className="text-right">Typical</th>
                <th className="text-right">Slowest 5%</th>
              </tr>
            </thead>
            <tbody>
              {stats.topRoutes.map((r) => (
                <tr key={r.route}>
                  <td className="mono">{r.route}</td>
                  <td className="text-right">{r.count.toLocaleString()}</td>
                  <td className="text-right">{r.avgMs} ms</td>
                  <td className="text-right">{r.p95Ms} ms</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {stats.slowestRoutes.length > 0 && (
        <>
          <div className="sidebar-group-label" style={{ margin: '14px 0 6px' }}>Slowest to answer</div>
          {stats.slowestRoutes.map((r) => (
            <div className="row-between" key={r.route}>
              <span className="mono muted">{r.route}</span>
              <span>{r.p95Ms} ms</span>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

/* ───────────────────────────── frontend ───────────────────────────── */

/**
 * Page views, which have to come from Cloudflare.
 *
 * Fetched separately from everything else on this page: it is the one figure
 * that leaves the building, and the backup status should not wait on it.
 */
function FrontendCard() {
  const { data, isLoading } = useQuery({
    queryKey: ['system', 'frontend'],
    queryFn: api.getFrontendAnalytics,
    staleTime: 10 * 60_000,
    retry: false,
  });

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>Visits to the app</h3>

      {isLoading && <p className="muted" style={{ margin: 0 }}>Checking…</p>}

      {data && !data.available && (
        <>
          <div className="notice-info" style={{ marginBottom: 12 }}>{data.reason}</div>
          <p className="muted" style={{ margin: 0, fontSize: 13 }}>
            The app is served by Cloudflare and only talks to this server once it has loaded, so
            page views cannot be counted here. Connecting Cloudflare Web Analytics is free and does
            not add any tracking of individual people.
          </p>
        </>
      )}

      {data?.available && (
        <>
          <div className="figures" style={{ margin: '4px 0 14px' }}>
            <div className="figure">
              <span className="label">Page views</span>
              <span className="value">{(data.pageViews ?? 0).toLocaleString()}</span>
            </div>
            <div className="figure">
              <span className="label">Visits</span>
              <span className="value">{(data.visits ?? 0).toLocaleString()}</span>
            </div>
            <div className="figure">
              <span className="label">Over</span>
              <span className="value">{data.periodDays} days</span>
            </div>
            <div className="figure">
              <span className="label">Read</span>
              <span className="value" style={{ fontSize: 15 }}>{timeAgo(data.fetchedAt)}</span>
            </div>
          </div>
          {data.perDay.length > 0 && (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr><th>Day</th><th className="text-right">Page views</th><th className="text-right">Visits</th></tr>
                </thead>
                <tbody>
                  {[...data.perDay].reverse().map((d) => (
                    <tr key={d.date}>
                      <td>{d.date}</td>
                      <td className="text-right">{d.pageViews.toLocaleString()}</td>
                      <td className="text-right">{d.visits.toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="muted" style={{ marginBottom: 0, fontSize: 12.5 }}>
            From Cloudflare, refreshed every ten minutes.
          </p>
        </>
      )}
    </div>
  );
}

/* ───────────────────────────── server ───────────────────────────── */

function ServerCard({ server }: { server: api.SystemSnapshot['server'] }) {
  const memUsedPercent = ((server.systemMemoryBytes - server.systemMemoryFreeBytes) / server.systemMemoryBytes) * 100;
  const diskUsedPercent = server.disk
    ? ((server.disk.totalBytes - server.disk.freeBytes) / server.disk.totalBytes) * 100
    : null;

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>Server</h3>

      <div className="callout" style={{ marginBottom: 14 }}>
        <div className="row-between">
          <span>Running without interruption for</span>
          <span>{formatDuration(server.uptimeSeconds)}</span>
        </div>
        <div className="row-between">
          <span>Memory, this app</span>
          <span>{formatBytes(server.processMemoryBytes)}</span>
        </div>
        <div className="row-between">
          <span>Memory, whole machine</span>
          <span>
            {formatBytes(server.systemMemoryBytes - server.systemMemoryFreeBytes)} of{' '}
            {formatBytes(server.systemMemoryBytes)} ({memUsedPercent.toFixed(0)}%)
          </span>
        </div>
        {server.disk && (
          <div className="row-between">
            <span>Disk</span>
            <span>
              {formatBytes(server.disk.totalBytes - server.disk.freeBytes)} of{' '}
              {formatBytes(server.disk.totalBytes)} used, {formatBytes(server.disk.freeBytes)} free
              {diskUsedPercent !== null && ` (${diskUsedPercent.toFixed(0)}%)`}
            </span>
          </div>
        )}
        <div className="row-between">
          <span>Load, last minute</span>
          <span>{server.loadAverage1m.toFixed(2)} across {server.cpuCount} core{server.cpuCount === 1 ? '' : 's'}</span>
        </div>
      </div>

      {/* The question this answers is "is the shop on the version I pushed?",
          which has caught a bad deployment here before. */}
      <div className="sidebar-group-label" style={{ marginBottom: 6 }}>Version running</div>
      {server.version.commit ? (
        <>
          <div className="row-between">
            <span className="muted">Build</span>
            <span className="mono">{server.version.commit}</span>
          </div>
          {server.version.subject && (
            <div className="row-between">
              <span className="muted">Change</span>
              <span style={{ textAlign: 'right' }}>{server.version.subject}</span>
            </div>
          )}
          {server.version.committedAt && (
            <div className="row-between">
              <span className="muted">Dated</span>
              <span>{formatDateTime(server.version.committedAt)}</span>
            </div>
          )}
        </>
      ) : (
        <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
          Not a tracked checkout, so the build cannot be identified.
        </p>
      )}
      <div className="row-between">
        <span className="muted">Node</span>
        <span className="mono">{server.nodeVersion}</span>
      </div>
    </div>
  );
}
