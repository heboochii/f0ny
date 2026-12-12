// @vitest-environment node

import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import realSample from '../fixtures/test/real-sample.json';
import { Ledger } from './ledger';
import { FALLBACK_LIMIT, FALLBACK_WORST, fallbackSearchBody } from './search';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;

    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

type SqlRow = Record<string, unknown>;
type SearchReply = { data: { results: unknown[] }; metadata: { creditsConsumed: number; pagination: { totalCount: number } } };

function makeLedger(spent = 0) {
  const database = new DatabaseSync(':memory:');
  const sql = {
    exec<T = SqlRow>(query: string, ...bindings: unknown[]) {
      const statement = database.prepare(query);
      if (/^\s*SELECT\b/i.test(query)) {
        const rows = statement.all(...(bindings as never[])) as T[];
        return { toArray: () => rows };
      }
      statement.run(...(bindings as never[]));
      return { toArray: () => [] as T[] };
    },
  };
  const state = {
    storage: {
      sql,
      transactionSync<T>(run: () => T): T {
        database.exec('BEGIN');
        try {
          const result = run();
          database.exec('COMMIT');
          return result;
        } catch (error) {
          database.exec('ROLLBACK');
          throw error;
        }
      },
    },
  } as unknown as DurableObjectState;
  const ledger = new Ledger(state, { APP_CREDIT_CAP: '500' });
  if (spent) sql.exec('INSERT OR REPLACE INTO counters (key, value) VALUES (?, ?)', 'spent', spent);
  return {
    ledger,
    close: () => database.close(),
    seed: (key: string, value: number) => sql.exec('INSERT OR REPLACE INTO counters (key, value) VALUES (?, ?)', key, value),
  };
}

function searchResponse(rows: unknown[], creditsConsumed: number, totalCount = rows.length): Response {
  const reply: SearchReply = {
    data: { results: rows },
    metadata: { creditsConsumed, pagination: { totalCount } },
  };
  return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
}

function installFetch(responses: Array<Response | (() => Response)>) {
  const mock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
    const response = responses.shift();
    return typeof response === 'function' ? response() : response ?? new Response(null, { status: 500 });
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

async function check(ledger: Ledger, q: string, getLedger: () => Ledger = () => ledger): Promise<Response> {
  const { default: worker } = await import('./index');
  const env = {
    LEDGER: { idFromName: () => 'global', get: getLedger },
    ORIANE_API_KEY: 'test',
    APP_CREDIT_CAP: '500',
    ASSETS: {},
  };
  return worker.fetch(
    new Request('https://x/api/check', { method: 'POST', body: JSON.stringify({ q }) }),
    env as never,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('fallback reservation', () => {
  const now = Date.UTC(2026, 11, 12, 12);

  it('reserves 16 credits when 38 remain', async () => {
    const fixture = makeLedger(462);
    try {
      const reservation = await fixture.ledger.reserve(96, false, now, 16);
      expect(reservation).toMatchObject({ id: expect.any(String), reason: null, worst: 16 });
    } finally {
      fixture.close();
    }
  });

  it('atomically reserves two fallbacks and rejects a third when the remainder cannot fit', async () => {
    const fixture = makeLedger(462);
    try {
      const firstTwo = await Promise.all([
        fixture.ledger.reserve(96, false, now, FALLBACK_WORST),
        fixture.ledger.reserve(96, false, now, FALLBACK_WORST),
      ]);
      const third = await fixture.ledger.reserve(96, false, now, FALLBACK_WORST);
      const state = await fixture.ledger.state(now);
      expect(firstTwo.map(({ worst }) => worst)).toEqual([16, 16]);
      expect(third).toMatchObject({ id: null, reason: 'budget', worst: 0 });
      expect(state.spent + state.reserved).toBeLessThanOrEqual(500);
      expect(state.reserved).toBe(32);
    } finally {
      fixture.close();
    }
  });

  it('caps settlement at the reserved fallback amount', async () => {
    const fixture = makeLedger(462);
    try {
      const reservation = await fixture.ledger.reserve(96, false, now, 16);
      await fixture.ledger.settle(reservation.id!, 999);
      const state = await fixture.ledger.state(now);
      expect(state.spent).toBe(478);
      expect(state.reserved).toBe(0);
    } finally {
      fixture.close();
    }
  });

  it('uses the full reservation when it fits', async () => {
    const fixture = makeLedger();
    try {
      const reservation = await fixture.ledger.reserve(96, false, now, 16);
      expect(reservation).toMatchObject({ id: expect.any(String), reason: null, worst: 96 });
    } finally {
      fixture.close();
    }
  });

  it('enforces the minute cap for fallback reservations', async () => {
    const fixture = makeLedger(405);
    try {
      const firstFour = await Promise.all(
        Array.from({ length: 4 }, () => fixture.ledger.reserve(96, false, now, FALLBACK_WORST)),
      );
      const fifth = await fixture.ledger.reserve(96, false, now, FALLBACK_WORST);
      expect(firstFour.map(({ worst }) => worst)).toEqual([16, 16, 16, 16]);
      expect(fifth).toMatchObject({ id: null, reason: 'minute', worst: 0 });
    } finally {
      fixture.close();
    }
  });

  it('does not use a fallback when none was requested', async () => {
    const fixture = makeLedger(462);
    try {
      expect(await fixture.ledger.reserve(96, false, now)).toMatchObject({
        id: null,
        reason: 'budget',
        worst: 0,
      });
    } finally {
      fixture.close();
    }
  });

});

describe('caption-only fallback handler', () => {
  const query = 'NFL Big Data Bowl';
  const basicRows = [{
    id: realSample.id,
    profileHandle: realSample.profileHandle,
    platform: realSample.platform,
    platformId: realSample.platformId,
    viewsCount: realSample.viewsCount,
    publishedAt: realSample.publishedAt,
    caption: realSample.caption,
    thumbnailMediaUrl: realSample.thumbnailMediaUrl,
  }];

  it('searches one basic caption page, stores an unquoted limited receipt, and serves repeats from cache', async () => {
    const fixture = makeLedger(462);
    const fetchMock = installFetch([searchResponse(basicRows, FALLBACK_WORST)]);
    try {
      const response = await check(fixture.ledger, query);
      const body = await response.json() as { status: string; creditsSpent: number; receipt: Record<string, any> };
      expect(body.status).toBe('ok');
      expect(body.receipt.limited).toEqual({ kind: 'captions', clips: FALLBACK_LIMIT });
      expect(body.receipt.searched).toEqual({ terms: ['nfl big data bowl'], hashtags: [] });
      expect(body.creditsSpent).toBeLessThanOrEqual(FALLBACK_WORST);
      expect(body.receipt.counts.quoted ?? 0).toBe(0);
      expect(body.receipt.sources.length).toBeGreaterThan(0);
      expect(body.receipt.sources.every((source: Record<string, unknown>) =>
        Boolean(source.url && source.creatorHandle && source.platform && source.views !== undefined && source.publishedAt),
      )).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
      expect(url.searchParams.get('projection')).toBe('basic');
      expect(url.searchParams.get('limit')).toBe(String(FALLBACK_LIMIT));
      expect(url.searchParams.get('sort')).toBe('publishedAt:desc');
      const payload = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
      expect(payload.operator).toBe('and');
      expect(payload.sort).toBeUndefined();
      expect(Object.keys(payload.filters).sort()).toEqual(['caption', 'format']);
      expect(payload.filters.caption.includesFuzzy.values).toEqual(['nfl big data bowl']);
      expect(payload.filters.format.includes).toEqual(['video']);
      expect(payload.queries).toBeUndefined();
      expect(FALLBACK_LIMIT * 2).toBe(FALLBACK_WORST);
      expect(fallbackSearchBody({ core: 'nfl big data bowl', words: [], key: '', hashtags: [] })).toMatchObject({
        limit: FALLBACK_LIMIT,
        operator: 'and',
      });
      const state = await fixture.ledger.state();
      expect(state.spent).toBe(478);
      expect(state.reserved).toBe(0);

      const cached = await check(fixture.ledger, query);
      expect((await cached.json() as { creditsSpent: number }).creditsSpent).toBe(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      fixture.close();
    }
  });

  it('returns saved examples without fetching when even the fallback cannot fit', async () => {
    const fixture = makeLedger(494);
    const fetchMock = installFetch([]);
    try {
      const response = await check(fixture.ledger, query);
      const body = await response.json() as { status: string; message: string; saved?: unknown[] };
      expect(body.status).toBe('budget_exhausted');
      expect(body.message).toBe('Live search has used its full allowance for this demo, so no new search was made. Saved examples, shared links and recent searches still open.');
      expect(body.saved?.length).toBeGreaterThan(0);
      expect(fetchMock).not.toHaveBeenCalled();
      expect((await fixture.ledger.state()).spent).toBe(494);
    } finally {
      fixture.close();
    }
  });

  it('does not use the text fallback for URL lookups', async () => {
    const fixture = makeLedger(475);
    const fetchMock = installFetch([]);
    try {
      const response = await check(fixture.ledger, 'https://www.tiktok.com/@demo/video/1234567890');
      expect((await response.json() as { status: string }).status).toBe('budget_exhausted');
      expect(fetchMock).not.toHaveBeenCalled();
      expect((await fixture.ledger.state()).spent).toBe(475);
    } finally {
      fixture.close();
    }
  });

  it('settles a failed fallback at its reserved 16-credit maximum', async () => {
    const fixture = makeLedger(462);
    const fetchMock = installFetch([() => new Response('failure', { status: 500 })]);
    try {
      const response = await check(fixture.ledger, query);
      expect((await response.json() as { status: string }).status).toBe('error');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const state = await fixture.ledger.state();
      expect(state.spent).toBe(478);
      expect(state.reserved).toBe(0);
    } finally {
      fixture.close();
    }
  });

  it('includes saved-example links and a retry delay at the public minute limit', async () => {
    const fixture = makeLedger();
    const now = Date.now();
    const minute = Math.floor(now / 60_000);
    fixture.seed(`minute:${minute}`, 4);
    fixture.seed(`minute:${minute + 1}`, 4);
    const fetchMock = installFetch([]);
    try {
      const response = await check(fixture.ledger, query);
      const body = await response.json() as { status: string; message: string; retryAfterSeconds: number; saved?: unknown[] };
      expect(body).toMatchObject({
        status: 'rate_limited',
        message: 'Live search is busy right now. Try again in about a minute. Saved examples open instantly.',
        retryAfterSeconds: 60,
      });
      expect(body.saved?.length).toBeGreaterThan(0);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fixture.close();
    }
  });

  it('includes saved-example links at the daily limit', async () => {
    const fixture = makeLedger();
    const now = Date.now();
    const day = Math.floor(now / 86_400_000);
    fixture.seed(`day:${day}`, 30);
    fixture.seed(`day:${day + 1}`, 30);
    const fetchMock = installFetch([]);
    try {
      const response = await check(fixture.ledger, query);
      const body = await response.json() as { status: string; message: string; saved?: unknown[] };
      expect(body).toMatchObject({
        status: 'rate_limited',
        message: 'Live search has reached today’s limit. It reopens at 04:00 Dubai time (midnight UTC). Saved examples and shared links still work.',
      });
      expect(body.saved?.length).toBeGreaterThan(0);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fixture.close();
    }
  });

  it('routes a saved alias before reservation even with no budget', async () => {
    const fixture = makeLedger(500);
    const fetchMock = installFetch([]);
    const getLedger = vi.fn(() => {
      throw new Error('ledger unavailable');
    });
    try {
      const response = await check(fixture.ledger, 'canteen beach', getLedger);
      const body = await response.json() as { status: string; creditsSpent: number; receipt: { id: string } };
      expect(body).toMatchObject({ status: 'ok', creditsSpent: 0, receipt: { id: 'beach-canteen' } });
      expect(getLedger).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect((await fixture.ledger.state()).spent).toBe(500);
    } finally {
      fixture.close();
    }
  });

  it('keeps the normal 24-row query when the full reservation fits', async () => {
    const fixture = makeLedger();
    const fetchMock = installFetch([searchResponse(basicRows, 2), searchResponse([realSample], 24)]);
    try {
      const response = await check(fixture.ledger, query);
      expect((await response.json() as { status: string }).status).toBe('ok');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
      expect(url.searchParams.get('limit')).toBe('24');
    } finally {
      fixture.close();
    }
  });

  it('returns the quick-search saved-example message when captions have no relevant rows', async () => {
    const fixture = makeLedger(462);
    const unrelated = { ...basicRows[0], caption: 'A quiet day at the beach.' };
    const fetchMock = installFetch([searchResponse([unrelated], FALLBACK_WORST)]);
    try {
      const response = await check(fixture.ledger, query);
      const body = await response.json() as { status: string; message: string; saved?: unknown[] };
      expect(body.status).toBe('no_match');
      expect(body.message).toBe(
        'Quick search only: live search is almost out of credits, so we checked the newest 8 video captions for "nfl big data bowl". Nothing matched. Speech, on-screen text and hashtags weren\'t searched. Try a saved example.',
      );
      expect(body.saved?.length).toBeGreaterThan(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect((await fixture.ledger.state()).spent).toBe(478);
    } finally {
      fixture.close();
    }
  });
});
