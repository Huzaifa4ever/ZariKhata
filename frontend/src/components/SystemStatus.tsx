import { useQuery } from '@tanstack/react-query';
import * as api from '../api/resources';
import { formatBytes, timeAgo } from '../lib/format';
import { ErrorBanner } from './StatusBits';
import { IconAlert } from './icons';

/**
 * How the installation itself is doing: backups, how much data there is, how
 * many people are opening the app, and whether the server has room to breathe.
 *
 * Visible to the owner and to the super admin. The owner needs to see that
 * last night's backup ran without phoning anybody; the administrator needs the
 * same screen when they are the one being phoned.
 *
 * Deliberately four short cards. An infrastructure page earns its place by
 * being glanced at and believed, and every extra figure is one more thing to
 * scroll past on the way to the one that matters - which is the backup.
 *
 * One rule governs what is left: a number that cannot be trusted at face value
 * says so next to itself. The page-view figure prints the reason it is missing
 * rather than a confident zero; an empty backup list says "no backups
 * recorded", not "0 KB".
 */
export function SystemStatus() {
  const { data, isLoading, error } = useQuery({
    queryKey: ['system'],
    queryFn: api.getSystemSnapshot,
    refetchInterval: 60_000,
  });

  if (error) return <ErrorBanner message={error instanceof Error ? error.message : 'Could not load system information'} />;
  if (isLoading || !data) return <div className="card"><p className="muted" style={{ margin: 0 }}>Loading system information…</p></div>;

  return (
    <div className="settings-grid">
      {/* Backups first. It is the only thing on this page that can quietly
          stop working and cost something real. */}
      <BackupsCard backups={data.backups} />
      <DatabaseCard database={data.database} />
      <FrontendCard />
      <ServerCard server={data.server} />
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
          {timeAgo(backups.lastSuccessAt).replace(' ago', '')}. It should run every night at 2am.
          Check that the server is reachable.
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
          <span>Recorded since the start</span>
          <span>
            {backups.successCount} good
            {backups.failureCount > 0 && `, ${backups.failureCount} failed`}
          </span>
        </div>
      </div>

      <BackupSpace backups={backups} />

      <p className="muted" style={{ margin: 0, fontSize: 13 }}>
        Every night at 2am the whole database is compressed to a file on the server, checksummed,
        and recorded here. Copies from the last {backups.retentionDays} days are all kept; older
        than that, one per month is kept and the rest removed.
      </p>
    </div>
  );
}

/**
 * How much room the backups have.
 *
 * The three figures somebody actually wants are total, used and free, so all
 * three are stated rather than left to be worked out from two of them.
 *
 * "Used" is the whole disk, not just the backups. They share the volume with
 * the application and the database client, and showing 357 KB used of 45 GB
 * would promise room that is not there. The backups' own size is given on its
 * own line above the bar, which is the honest way round: this is what they
 * take, and this is what the disk they sit on has left.
 */
function BackupSpace({ backups }: { backups: api.SystemSnapshot['backups'] }) {
  const { onDisk, disk } = backups;
  const usedPercent = disk ? (disk.usedBytes / disk.totalBytes) * 100 : null;

  return (
    <div style={{ marginBottom: 14 }}>
      <div className="sidebar-group-label" style={{ marginBottom: 6 }}>Room for backups</div>
      <div className="callout">
        <div className="row-between" style={{ fontWeight: 600 }}>
          <span>Backups hold</span>
          {/* Counted from the folder. Adding up every record ever written
              would include the files retention has since deleted, and claim
              roughly twice what is actually there. */}
          <span>
            {onDisk
              ? `${formatBytes(onDisk.bytes)} in ${onDisk.fileCount} file${onDisk.fileCount === 1 ? '' : 's'}`
              : 'Could not read the folder'}
          </span>
        </div>

        {disk ? (
          <>
            <div className="bar-track" style={{ marginTop: 8 }}>
              <div
                className="bar-fill"
                style={{
                  width: `${Math.max(1, Math.min(100, usedPercent ?? 0))}%`,
                  background: (usedPercent ?? 0) > 90 ? 'var(--danger)' : undefined,
                }}
              />
            </div>
            <div className="row-between" style={{ marginTop: 8 }}>
              <span className="muted">Disk in total</span>
              <span>{formatBytes(disk.totalBytes)}</span>
            </div>
            <div className="row-between">
              <span className="muted">Used, everything on it</span>
              <span>{formatBytes(disk.usedBytes)} ({(usedPercent ?? 0).toFixed(0)}%)</span>
            </div>
            <div className="row-between">
              <span className="muted">Free</span>
              <span>{formatBytes(disk.freeBytes)}</span>
            </div>
          </>
        ) : (
          <div className="muted" style={{ fontSize: 12.5, marginTop: 7 }}>
            The server did not report how much space the disk has.
          </div>
        )}
      </div>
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
            not add any tracking of individual people. There is a step-by-step guide in the project
            at <span className="mono">docs/CLOUDFLARE-ANALYTICS.md</span>.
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

/**
 * Memory, and nothing else.
 *
 * The machine has under a gigabyte, which is the one figure on it that could
 * ever become a problem - everything else (disk, load, uptime) sat at a
 * comfortable number and stayed there, and a row that never changes is a row
 * nobody reads.
 */
function ServerCard({ server }: { server: api.SystemSnapshot['server'] }) {
  const used = server.systemMemoryBytes - server.systemMemoryFreeBytes;
  const usedPercent = (used / server.systemMemoryBytes) * 100;

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>Server memory</h3>

      <div className="callout">
        <div className="row-between" style={{ fontWeight: 600 }}>
          <span>In use</span>
          <span>
            {formatBytes(used)} of {formatBytes(server.systemMemoryBytes)}
          </span>
        </div>
        <div className="bar-track" style={{ marginTop: 8 }}>
          <div
            className="bar-fill"
            style={{
              width: `${Math.max(1, Math.min(100, usedPercent))}%`,
              // Only colour it when it is actually worth looking at.
              background: usedPercent > 90 ? 'var(--danger)' : undefined,
            }}
          />
        </div>
        <div className="muted" style={{ fontSize: 12.5, marginTop: 7 }}>
          {usedPercent.toFixed(0)}% of the machine's memory. ZariKhata itself is using{' '}
          {formatBytes(server.processMemoryBytes)} of that.
        </div>
      </div>
    </div>
  );
}
