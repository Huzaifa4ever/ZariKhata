/**
 * A running count of what the API is being asked to do.
 *
 * Every request is already logged by pino, but a log line is only useful if
 * somebody is reading the journal over SSH. This keeps the same facts in
 * memory so the Settings page can answer "is anything failing?" and "what is
 * slow?" without anyone opening a terminal.
 *
 * Deliberately in memory and not in a table. The shop runs on a 1 GB VM
 * sharing one small MySQL instance with the books; adding a database write to
 * every request to measure the requests would cost more than it tells us. The
 * price of that choice is that the figures start again whenever the API
 * restarts - which the 5-minute deploy check does on every new commit - so
 * `since` is reported alongside them and the page says so in words. A figure
 * that resets is fine; a figure that resets silently is not.
 */

/** Hourly buckets, one day's worth. */
const WINDOW_HOURS = 24;
const HOUR_MS = 3_600_000;

/**
 * How many recent response times to keep per route for the percentile.
 * A reservoir rather than every duration ever seen: 128 samples is enough to
 * place a p95 usefully and caps the memory a busy route can take.
 */
const SAMPLES_PER_ROUTE = 128;

/**
 * Ceiling on how many distinct routes we track. Paths are normalised, so this
 * should never be approached - it is here so that a bug or a scan hitting
 * thousands of unique paths cannot grow the map without bound.
 */
const MAX_ROUTES = 200;

interface Bucket {
  /** Start of the hour, as epoch ms. */
  hour: number;
  total: number;
  ok: number;        // 2xx and 3xx
  clientError: number; // 4xx
  serverError: number; // 5xx
  durationSum: number;
}

interface RouteStat {
  route: string;
  count: number;
  errors: number;
  durationSum: number;
  /** Ring buffer of recent durations, for the percentile. */
  samples: number[];
  next: number;
}

const buckets = new Map<number, Bucket>();
const routes = new Map<string, RouteStat>();
let startedAt = new Date();
let totalSeen = 0;

function hourOf(ms: number): number {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

/** Drop buckets that have aged out of the 24-hour window. */
function evictOldBuckets(now: number) {
  const cutoff = hourOf(now) - (WINDOW_HOURS - 1) * HOUR_MS;
  for (const hour of buckets.keys()) {
    if (hour < cutoff) buckets.delete(hour);
  }
}

/**
 * Collapse a URL to the route that served it.
 *
 * `/api/sales/412` and `/api/sales/9` are the same piece of code and belong in
 * the same row; keeping them apart would turn the busiest route in the shop
 * into a thousand rows of one. Any segment that is all digits becomes `:id`,
 * and the query string is dropped entirely - it is the most likely place for a
 * farmer's name or an invoice number to appear, and none of it is needed to
 * know which route was called.
 */
export function normaliseRoute(method: string, url: string): string {
  const path = url.split('?')[0].split('#')[0];
  const normalised = path
    .split('/')
    .map((segment) => (/^\d+$/.test(segment) ? ':id' : segment))
    .join('/');
  return `${method} ${normalised || '/'}`;
}

/** Record one completed request. Called from the middleware below. */
export function recordRequest(route: string, status: number, durationMs: number) {
  const now = Date.now();
  evictOldBuckets(now);
  totalSeen += 1;

  const hour = hourOf(now);
  let bucket = buckets.get(hour);
  if (!bucket) {
    bucket = { hour, total: 0, ok: 0, clientError: 0, serverError: 0, durationSum: 0 };
    buckets.set(hour, bucket);
  }
  bucket.total += 1;
  bucket.durationSum += durationMs;
  if (status >= 500) bucket.serverError += 1;
  else if (status >= 400) bucket.clientError += 1;
  else bucket.ok += 1;

  let stat = routes.get(route);
  if (!stat) {
    if (routes.size >= MAX_ROUTES) return; // counted in the bucket totals, just not broken out
    stat = { route, count: 0, errors: 0, durationSum: 0, samples: [], next: 0 };
    routes.set(route, stat);
  }
  stat.count += 1;
  stat.durationSum += durationMs;
  if (status >= 400) stat.errors += 1;
  if (stat.samples.length < SAMPLES_PER_ROUTE) stat.samples.push(durationMs);
  else {
    stat.samples[stat.next] = durationMs;
    stat.next = (stat.next + 1) % SAMPLES_PER_ROUTE;
  }
}

/** Nearest-rank percentile over the sample reservoir. */
function percentile(samples: number[], p: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

export interface RequestMetrics {
  /** When counting began - i.e. when the API last started. */
  since: string;
  /** Requests seen since then, including any that have aged out of the window. */
  totalSinceStart: number;
  last24h: { total: number; ok: number; clientError: number; serverError: number; avgMs: number };
  /**
   * One point per hour, oldest first, zero-filled so a quiet hour is visible
   * as a gap. Refused and failed are kept apart: a signed-out browser getting
   * a 401 is the system working, and must not be drawn like a fault.
   */
  perHour: Array<{ hour: string; total: number; refused: number; failed: number }>;
  /** Busiest routes first. */
  topRoutes: Array<{ route: string; count: number; errors: number; avgMs: number; p95Ms: number }>;
  /** Slowest routes by p95, among those called more than a handful of times. */
  slowestRoutes: Array<{ route: string; count: number; avgMs: number; p95Ms: number }>;
}

export function getRequestMetrics(now = Date.now()): RequestMetrics {
  evictOldBuckets(now);

  const totals = { total: 0, ok: 0, clientError: 0, serverError: 0, durationSum: 0 };
  for (const b of buckets.values()) {
    totals.total += b.total;
    totals.ok += b.ok;
    totals.clientError += b.clientError;
    totals.serverError += b.serverError;
    totals.durationSum += b.durationSum;
  }

  const perHour: RequestMetrics['perHour'] = [];
  for (let i = WINDOW_HOURS - 1; i >= 0; i -= 1) {
    const hour = hourOf(now) - i * HOUR_MS;
    const b = buckets.get(hour);
    perHour.push({
      hour: new Date(hour).toISOString(),
      total: b?.total ?? 0,
      refused: b?.clientError ?? 0,
      failed: b?.serverError ?? 0,
    });
  }

  const summarise = (s: RouteStat) => ({
    route: s.route,
    count: s.count,
    errors: s.errors,
    avgMs: Math.round(s.durationSum / s.count),
    p95Ms: Math.round(percentile(s.samples, 95)),
  });

  const all = [...routes.values()];
  const topRoutes = all.sort((a, b) => b.count - a.count).slice(0, 8).map(summarise);
  const slowestRoutes = all
    // A single slow first call - a cold connection pool, say - is not a slow
    // route. Five calls is a low bar but it keeps one-offs off the list.
    .filter((s) => s.count >= 5)
    .map(summarise)
    .sort((a, b) => b.p95Ms - a.p95Ms)
    .slice(0, 5)
    .map(({ route, count, avgMs, p95Ms }) => ({ route, count, avgMs, p95Ms }));

  return {
    since: startedAt.toISOString(),
    totalSinceStart: totalSeen,
    last24h: {
      total: totals.total,
      ok: totals.ok,
      clientError: totals.clientError,
      serverError: totals.serverError,
      avgMs: totals.total ? Math.round(totals.durationSum / totals.total) : 0,
    },
    perHour,
    topRoutes,
    slowestRoutes,
  };
}

/** Starts the counters over. Exists for the tests; nothing calls it in production. */
export function resetRequestMetrics() {
  buckets.clear();
  routes.clear();
  totalSeen = 0;
  startedAt = new Date();
}

/**
 * Express middleware. Hooks the response's `finish` event rather than wrapping
 * `res.end`, so it measures what the client actually got and cannot change the
 * response itself if this code has a bug.
 */
export function requestMetricsMiddleware(req: any, res: any, next: any) {
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - start) / 1_000_000;
    // req.route is only populated after routing, and not at all for a 404, so
    // the raw URL normalised is the dependable source.
    recordRequest(normaliseRoute(req.method, req.originalUrl || req.url || '/'), res.statusCode, durationMs);
  });
  next();
}
