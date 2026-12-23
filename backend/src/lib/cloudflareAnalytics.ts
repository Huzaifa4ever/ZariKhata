/**
 * Page views for the frontend, read from Cloudflare.
 *
 * The API cannot count these itself. The browser loads the app from Cloudflare
 * Pages and only then starts calling us, so from here a visitor who opened the
 * app and read a report without saving anything is almost invisible. The
 * figure has to come from whoever served the page.
 *
 * Needs three things in the backend's .env, all optional:
 *
 *   CLOUDFLARE_SITE_TAG    - from Cloudflare dashboard > Web Analytics
 *   CLOUDFLARE_ACCOUNT_ID  - from the right-hand side of any account page
 *   CLOUDFLARE_API_TOKEN   - a token with "Account Analytics: Read", nothing more
 *
 * Without them this reports itself unavailable, with the reason, and the
 * Settings page prints that sentence instead of a zero. A zero and "we were
 * never told where to look" are very different facts and the page should not
 * blur them.
 */
import { env } from '../config/env';

const GRAPHQL_URL = 'https://api.cloudflare.com/client/v4/graphql';

/** Cloudflare is an external hop on a page load; do not let it hang the card. */
const TIMEOUT_MS = 6000;

/**
 * Cached because this is the one figure on the page that costs an outbound
 * request, and because Cloudflare's RUM data updates in minutes, not seconds.
 */
const CACHE_MS = 10 * 60 * 1000;

export interface FrontendAnalytics {
  available: boolean;
  /** Why not, in a sentence the owner can act on. Null when available. */
  reason: string | null;
  source: 'cloudflare-web-analytics';
  periodDays: number;
  pageViews: number | null;
  visits: number | null;
  /** Oldest first. */
  perDay: Array<{ date: string; pageViews: number; visits: number }>;
  fetchedAt: string | null;
}

let cache: { at: number; value: FrontendAnalytics } | null = null;

function unavailable(reason: string, periodDays = 7): FrontendAnalytics {
  return {
    available: false,
    reason,
    source: 'cloudflare-web-analytics',
    periodDays,
    pageViews: null,
    visits: null,
    perDay: [],
    fetchedAt: null,
  };
}

const QUERY = `
query ZariKhataPageViews($accountTag: string!, $siteTag: string!, $start: Time!, $end: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      rumPageloadEventsAdaptiveGroups(
        filter: { siteTag: $siteTag, datetime_geq: $start, datetime_leq: $end }
        limit: 100
        orderBy: [date_ASC]
      ) {
        count
        sum { visits }
        dimensions { date }
      }
    }
  }
}`;

export async function getFrontendAnalytics(periodDays = 7): Promise<FrontendAnalytics> {
  if (!env.hasCloudflareAnalytics) {
    return unavailable(
      'Not connected to Cloudflare. Add CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_SITE_TAG to the server’s .env to show page views here.',
      periodDays,
    );
  }

  if (cache && Date.now() - cache.at < CACHE_MS && cache.value.periodDays === periodDays) {
    return cache.value;
  }

  const end = new Date();
  const start = new Date(end.getTime() - periodDays * 86_400_000);

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(GRAPHQL_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          query: QUERY,
          variables: {
            accountTag: env.CLOUDFLARE_ACCOUNT_ID,
            siteTag: env.CLOUDFLARE_SITE_TAG,
            start: start.toISOString(),
            end: end.toISOString(),
          },
        }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      // 403 here almost always means the token is missing the Analytics
      // permission rather than being wrong, so say which to check.
      const hint = response.status === 403 || response.status === 401
        ? 'Cloudflare refused the token. Check it has "Account Analytics: Read" and has not expired.'
        : `Cloudflare returned HTTP ${response.status}.`;
      return unavailable(hint, periodDays);
    }

    const body = (await response.json()) as {
      errors?: Array<{ message: string }>;
      data?: { viewer?: { accounts?: Array<{ rumPageloadEventsAdaptiveGroups?: Array<{
        count: number;
        sum?: { visits?: number };
        dimensions?: { date?: string };
      }> }> } };
    };

    if (body.errors?.length) {
      return unavailable(`Cloudflare rejected the query: ${body.errors[0].message}`, periodDays);
    }

    const groups = body.data?.viewer?.accounts?.[0]?.rumPageloadEventsAdaptiveGroups ?? [];
    const perDay = groups.map((g) => ({
      date: g.dimensions?.date ?? '',
      pageViews: g.count ?? 0,
      visits: g.sum?.visits ?? 0,
    }));

    const value: FrontendAnalytics = {
      available: true,
      reason: null,
      source: 'cloudflare-web-analytics',
      periodDays,
      pageViews: perDay.reduce((sum, d) => sum + d.pageViews, 0),
      visits: perDay.reduce((sum, d) => sum + d.visits, 0),
      perDay,
      fetchedAt: new Date().toISOString(),
    };
    cache = { at: Date.now(), value };
    return value;
  } catch (err) {
    const aborted = err instanceof Error && err.name === 'AbortError';
    return unavailable(
      aborted ? 'Cloudflare did not answer in time.' : 'Could not reach Cloudflare.',
      periodDays,
    );
  }
}

/** For the tests, and so a token change takes effect without a restart. */
export function clearFrontendAnalyticsCache() {
  cache = null;
}
