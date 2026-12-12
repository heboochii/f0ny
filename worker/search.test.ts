// @vitest-environment node

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LedgerEnv } from './ledger';
import { Ledger } from './ledger';
import { isRelevantBasicResult, queryVariants } from './engine';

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

type RecordData = Record<string, any>;
type SearchReply = { data: { results: unknown[] }; metadata: { creditsConsumed: number; pagination: { totalCount: number } } };

function makeLedger() {
  const database = new DatabaseSync(':memory:');
  const sql = {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      const statement = database.prepare(query);
      if (/^\s*SELECT\b/i.test(query)) {
        const rows = statement.all(...(bindings as never[])) as T[];
        return { toArray: () => rows };
      }
      statement.run(...(bindings as never[]));
      return { toArray: () => [] as T[] };
    },
  };
  const state = { storage: { sql } } as unknown as DurableObjectState;
  const ledger = new Ledger(state, {} as LedgerEnv);
  return { ledger, close: () => database.close() };
}

function reply(rows: unknown[], status = 200): Response {
  const payload: SearchReply = {
    data: { results: rows },
    metadata: { creditsConsumed: 2, pagination: { totalCount: rows.length } },
  };
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

function installFetch(handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) {
  const mock = vi.fn(handler);
  vi.stubGlobal('fetch', mock);
  return mock;
}

function searchableFetch() {
  let nextId = 0;
  let current: RecordData | null = null;
  return installFetch(async (input, init) => {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 2));
    const url = new URL(String(input));
    const body = JSON.parse(String(init?.body)) as RecordData;
    if (url.searchParams.get('projection') === 'basic') {
      const captionGroup = body.queries?.find((group: RecordData) => group.name === 'caption');
      const query = captionGroup?.filters?.caption?.includesFuzzy?.values?.[0] ?? 'sample query';
      const id = nextId++;
      current = {
        id: `basic-${id}`,
        platform: 'instagram',
        platformId: `Short${String(id).padStart(4, '0')}`,
        profileHandle: `creator${id}`,
        profileId: `profile${id}`,
        viewsCount: 500 + id,
        publishedAt: new Date(Date.UTC(2026, 5, 1, 0, 0, id)).toISOString(),
        caption: query,
        hashtags: [],
        mentions: [],
        thumbnailMediaUrl: 'https://example.test/thumb.jpg',
      };
      return reply([current]);
    }
    if (!current) return reply([]);
    return reply([{
      ...current,
      id: `detail-${current.id}`,
      transcript: '',
      onScreenText: '',
    }]);
  });
}

async function check(q: string, getLedger: () => Ledger) {
  const { default: worker } = await import('./index');
  const response = await worker.fetch(
    new Request('https://x/api/check', { method: 'POST', body: JSON.stringify({ q }) }),
    {
      LEDGER: { idFromName: () => 'global', get: getLedger },
      ORIANE_API_KEY: 'test',
      ASSETS: {},
    } as never,
  );
  return { response, body: await response.json() as RecordData };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('unrestricted cached text search', () => {
  it('runs 40 distinct non-saved queries without an app-level limit', async () => {
    const fixture = makeLedger();
    const fetch = searchableFetch();
    try {
      for (let index = 0; index < 40; index += 1) {
        const { body } = await check(`fresh place ${index}`, () => fixture.ledger);
        expect(body.status).toBe('ok');
      }
      expect(fetch).toHaveBeenCalledTimes(80);
    } finally {
      fixture.close();
    }
  });

  it('serves a repeated query from the Durable Object cache', async () => {
    const fixture = makeLedger();
    const fetch = searchableFetch();
    try {
      expect((await check('fresh cafe search', () => fixture.ledger)).body.status).toBe('ok');
      expect((await check('fresh cafe search', () => fixture.ledger)).body.status).toBe('ok');
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      fixture.close();
    }
  });

  it('coalesces concurrent identical requests into one basic and one detail request', async () => {
    const fixture = makeLedger();
    const fetch = searchableFetch();
    try {
      const results = await Promise.all([
        check('parallel place search', () => fixture.ledger),
        check('parallel place search', () => fixture.ledger),
      ]);
      expect(results.map(({ body }) => body.status)).toEqual(['ok', 'ok']);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(results[0].response).not.toBe(results[1].response);
      expect(results[0].body.receipt.id).toBe(results[1].body.receipt.id);
    } finally {
      fixture.close();
    }
  });

  it('returns a plain basic-search validation error and logs only privacy-safe fields', async () => {
    const fixture = makeLedger();
    const query = 'private sample query';
    const providerMessage = `raw upstream text for ${query}; budget quota credit`;
    installFetch(async () => new Response(JSON.stringify({
      message: providerMessage,
      error: { context: [{ message: providerMessage }] },
    }), { status: 400 }));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { response, body } = await check(query, () => fixture.ledger);
      const responseText = JSON.stringify(body);
      expect(body).toMatchObject({
        status: 'error',
        message: 'We couldn’t run that search. Try the name as it’s written on Instagram or TikTok.',
      });
      expect(response.status).toBe(200);
      expect(responseText.toLowerCase()).not.toMatch(/credit|budget|quota/);
      expect(responseText).not.toContain(providerMessage);
      expect(log).toHaveBeenCalledTimes(1);
      const logged = String(log.mock.calls[0][0]);
      const entry = JSON.parse(logged) as RecordData;
      expect(Object.keys(entry).sort()).toEqual(['category', 'elapsedMs', 'event', 'stage', 'status']);
      expect(entry).toMatchObject({ event: 'oriane_error', stage: 'basic', category: 'validation', status: 400 });
      expect(typeof entry.elapsedMs).toBe('number');
      expect(logged).not.toContain(query);
      expect(logged).not.toContain(providerMessage);
    } finally {
      fixture.close();
    }
  });

  it.each([
    ['a 503 response', async () => new Response('upstream detail', { status: 503 })],
    ['a network rejection', async () => { throw new TypeError('network detail'); }],
    ['a timeout', async () => {
      const error = new Error('timeout detail');
      error.name = 'TimeoutError';
      throw error;
    }],
  ])('returns the generic response after %s', async (_label, handler) => {
    const fixture = makeLedger();
    installFetch(handler);
    try {
      const { body } = await check('fresh venue query', () => fixture.ledger);
      expect(body).toMatchObject({
        status: 'error',
        message: 'The video search didn’t respond. Try again in a moment.',
      });
    } finally {
      fixture.close();
    }
  });

  it('treats a missing cost as an unusable upstream response', async () => {
    const fixture = makeLedger();
    installFetch(async () => new Response(JSON.stringify({ data: { results: [] } }), { status: 200 }));
    try {
      const { body } = await check('fresh venue query', () => fixture.ledger);
      expect(body).toMatchObject({
        status: 'error',
        message: 'The video search didn’t respond. Try again in a moment.',
      });
    } finally {
      fixture.close();
    }
  });

  it('returns the complete search coverage in a no-match response', async () => {
    const fixture = makeLedger();
    installFetch(async () => reply([]));
    try {
      const { body } = await check('mystery place', () => fixture.ledger);
      expect(body.status).toBe('no_match');
      expect(body.message).toBe(
        `We searched captions, speech, on-screen text and ${queryVariants('mystery place').hashtags.join(', ')} for "mystery place". Nothing indexed matched. Try the name exactly as it is written, or the official account.`,
      );
      expect(body.searched).toEqual({
        terms: ['mystery place'],
        hashtags: queryVariants('mystery place').hashtags,
      });
      expect(body.saved).toHaveLength(5);
    } finally {
      fixture.close();
    }
  });

  it('keeps basic sources when the detail request fails', async () => {
    const fixture = makeLedger();
    let current: RecordData | null = null;
    installFetch(async (input, init) => {
      const url = new URL(String(input));
      if (url.searchParams.get('projection') === 'default') return new Response('private detail error', { status: 500 });
      const body = JSON.parse(String(init?.body)) as RecordData;
      const query = body.queries.find((group: RecordData) => group.name === 'caption').filters.caption.includesFuzzy.values[0];
      current = {
        id: 'basic-detail-failure',
        platform: 'instagram',
        platformId: 'ShortDetail01',
        profileHandle: 'captionmatch',
        profileId: 'profile-captionmatch',
        viewsCount: 120,
        publishedAt: '2026-06-20T12:00:00.000Z',
        caption: `A visit to ${query}`,
        hashtags: [],
        mentions: [],
      };
      return reply([current]);
    });
    try {
      const { body } = await check('quiet place search', () => fixture.ledger);
      expect(body.status).toBe('ok');
      expect(body.receipt.sources).toHaveLength(1);
      expect(body.receipt.sources[0]).toMatchObject({
        creatorHandle: 'captionmatch',
        platform: 'instagram',
        views: 120,
        url: 'https://www.instagram.com/p/ShortDetail01/',
      });
      expect(body.receipt.sources[0].caption).toContain('quiet place search');
      expect(body.receipt.counts.quoted).toBe(0);
      expect(body.receipt.sources[0].matchedOn).toContain('caption');
    } finally {
      fixture.close();
    }
  });
});

describe('Knightly matching', () => {
  const rawPath = resolve('fixtures/raw/knightly.json');
  const rawRows: RecordData[] = existsSync(rawPath)
    ? JSON.parse(readFileSync(rawPath, 'utf8')).basic.data.results
    : [
      {
        id: 'cnt_7004bf7f299daa1246068a60db56',
        platformId: 'DghsWVwM6hE',
        profileHandle: 'themilesandmeals',
        caption: 'Knightly Café Dubai has a lovely coffee bar.',
        hashtags: ['#knightlycoffee'],
        mentions: ['knightlycoffee'],
      },
      {
        id: 'cnt_66df1622767a0007faeb046483e2',
        platformId: 'Dfeel5BoR-A',
        profileHandle: 'balushi.sisterz',
        caption: 'Knightly Specialty Coffee in Al Warqa 1, Dubai.',
        hashtags: ['#cafe'],
        mentions: ['knightlycoffee'],
      },
      { profileHandle: 'speechonly', caption: 'Unrelated food video.', matchedQueries: ['speech'] },
    ];

  it.each(['knightly cafe dubai', 'Knightly Specialty Coffee Dubai', 'Knightly Café'])(
    'keeps the two venue sources and rejects speech-only junk for %s',
    (query) => {
      const variants = queryVariants(query);
      const results = rawRows.filter((row) => isRelevantBasicResult(row, variants));
      expect(results.map(({ profileHandle, platformId }) => `${profileHandle}:${platformId}`).sort()).toEqual([
        'balushi.sisterz:Dfeel5BoR-A',
        'themilesandmeals:DghsWVwM6hE',
      ]);
    },
  );
});

describe('saved-case routes and public response shape', () => {
  it.each([
    ['knightly cafe dubai', 'knightly'],
    ['Nightly Cafe Dubai', 'knightly'],
    ['Knightly Café', 'knightly'],
    ['Knightly Specialty Coffee Dubai', 'knightly'],
    ['#KnightlyCoffee', 'knightly'],
    ['@knightlycoffee', 'knightly'],
    ['canteen beach', 'beach-canteen'],
    ['#BeachCanteen2026', 'beach-canteen'],
    ['yesstyle', 'yesstyle'],
    ['dusit thani dubai', 'dusit-thani-dubai'],
  ])('routes %s directly to %s before ledger access', async (query, id) => {
    const getLedger = vi.fn(() => { throw new Error('Ledger must not be read'); });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { body } = await check(query, getLedger as unknown as () => Ledger);
    expect(body).toMatchObject({ status: 'ok', receipt: { id } });
    expect(getLedger).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('omits top-level creditsSpent from API JSON responses', async () => {
    const { default: worker } = await import('./index');
    const env = { LEDGER: { idFromName: () => 'global', get: vi.fn() }, ASSETS: {} } as never;
    for (const path of ['/api/health', '/api/cases', '/api/receipt/knightly']) {
      const response = await worker.fetch(new Request(`https://x${path}`), env);
      const body = await response.json() as RecordData;
      expect(body).not.toHaveProperty('creditsSpent');
    }
  });
});
