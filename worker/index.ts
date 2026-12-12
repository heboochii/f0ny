import savedCaseIndex from '../data/cases/index.json';
import type { Platform, Receipt } from '../shared/types';
import { buildReceipt, extractSubject, isRelevantBasicResult, queryVariants, type QueryVariants } from './engine';
import { Ledger } from './ledger';
import { FALLBACK_LIMIT, FALLBACK_WORST, fallbackSearchBody, textSearchBody } from './search';
import { findSavedCase, findUpdatedSavedCase } from './saved-cases';

export { Ledger };

type SavedCase = Receipt & { aliases?: string[] };
interface Env {
  ASSETS: Fetcher;
  LEDGER: DurableObjectNamespace<Ledger>;
  ORIANE_API_KEY?: string;
  OWNER_UNLOCK?: string;
  APP_CREDIT_CAP: string;
}
type OrianeResult = { data?: { results?: unknown[] }; metadata?: { creditsConsumed?: number; pagination?: { totalCount?: number } } };
type PlatformRef = { platform: Platform; platformId: string };

class OrianeRequestError extends Error {
  constructor(message: string, readonly cost: number | null) {
    super(message);
  }
}

const savedCases = savedCaseIndex as SavedCase[];
const json = (value: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
const cacheHeaders = { 'cache-control': 'no-store' };

function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  let diff = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i++) diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return diff === 0;
}

function looksLikeUrl(input: string): boolean {
  return /^(?:https?:\/\/|www\.)/i.test(input) || /^[\w-]+\.(?:com|net|org|io|tv)(?:\/|$)/i.test(input);
}

function toPlatformRef(input: string): PlatformRef | null {
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (host === 'tiktok.com') {
    const match = url.pathname.match(/^\/@[\w.]+\/video\/(\d+)\/?$/);
    return match ? { platform: 'tiktok', platformId: match[1] } : null;
  }
  if (host === 'youtube.com') {
    const shorts = url.pathname.match(/^\/shorts\/([\w-]+)\/?$/);
    if (shorts) return { platform: 'youtube', platformId: shorts[1] };
    if (url.pathname === '/watch') {
      const id = url.searchParams.get('v');
      if (id && /^[\w-]+$/.test(id)) return { platform: 'youtube', platformId: id };
    }
    return null;
  }
  if (host === 'youtu.be') {
    const id = url.pathname.match(/^\/([\w-]+)\/?$/)?.[1];
    return id ? { platform: 'youtube', platformId: id } : null;
  }
  if (host === 'instagram.com') {
    const match = url.pathname.match(/^\/(?:reel|reels|p)\/([\w-]+)\/?$/);
    return match ? { platform: 'instagram', platformId: match[1] } : null;
  }
  return null;
}

function savedSuggestions(query: string): Array<{ id: string; subject: string }> {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  return savedCases
    .filter((item) => {
      const searchable = [item.subject, item.query, ...(item.aliases ?? [])].join(' ').toLowerCase();
      return tokens.every((token) => searchable.includes(token));
    })
    .map(({ id, subject }) => ({ id, subject }));
}

function textDetailRows(rows: unknown[], variants: QueryVariants): Array<Record<string, unknown>> {
  const recent = rows
    .filter((row) => {
      if (!row || typeof row !== 'object' || !isRelevantBasicResult(row, variants)) return false;
      const record = row as Record<string, unknown>;
      return typeof record.platformId === 'string' && typeof record.platform === 'string' &&
        Boolean(record.profileId ?? record.profileHandle);
    })
    .map((row) => row as Record<string, unknown>)
    .sort((a, b) => (Date.parse(String(b.publishedAt ?? '')) || 0) - (Date.parse(String(a.publishedAt ?? '')) || 0));
  const creatorKey = (row: Record<string, unknown>) => String(row.profileId ?? row.profileHandle ?? '').toLowerCase();
  const platform = (row: Record<string, unknown>) => String(row.platform ?? '').toLowerCase();
  const instagram = recent.find((row) => platform(row).includes('instagram') && creatorKey(row));
  const tiktok = recent.find((row) =>
    platform(row).includes('tiktok') && creatorKey(row) && creatorKey(row) !== (instagram ? creatorKey(instagram) : ''),
  );
  let selected: Array<Record<string, unknown>> = [];
  if (instagram && tiktok) selected = [instagram, tiktok];
  else {
    const creators = new Set<string>();
    for (const row of recent) {
      const creator = creatorKey(row);
      if (!creator || creators.has(creator)) continue;
      creators.add(creator);
      selected.push(row);
      if (selected.length === 2) break;
    }
  }
  return selected.sort((a, b) => (Date.parse(String(b.publishedAt ?? '')) || 0) - (Date.parse(String(a.publishedAt ?? '')) || 0));
}

function normalizedInput(input: string, platformRef: PlatformRef | null): string {
  if (!platformRef) return input.trim().toLowerCase().replace(/\s+/g, ' ');
  try {
    const url = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`);
    return url.toString();
  } catch {
    return input.trim().toLowerCase();
  }
}

async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function randomId(): string {
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join('');
}

async function orianeSearch(env: Env, body: Record<string, unknown>): Promise<{ response: OrianeResult; cost: number }> {
  if (!env.ORIANE_API_KEY) throw new Error('Search unavailable');
  const { projection, limit, offset, sort, ...payload } = body;
  const params = new URLSearchParams();
  if (typeof projection === 'string') params.set('projection', projection);
  if (typeof limit === 'number') params.set('limit', String(limit));
  if (typeof offset === 'number') params.set('offset', String(offset));
  if (Array.isArray(sort)) {
    for (const item of sort) {
      if (!item || typeof item !== 'object') continue;
      const order = item as { by?: unknown; direction?: unknown };
      if (typeof order.by === 'string' && typeof order.direction === 'string') {
        params.append('sort', `${order.by}:${order.direction}`);
      }
    }
  }
  const response = await fetch(`https://connect.oriane.xyz/rest/contents/search?${params.toString()}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.ORIANE_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) throw new OrianeRequestError('Search unavailable', response.status >= 400 && response.status < 500 ? 0 : null);
  const result = await response.json() as OrianeResult;
  const cost = result.metadata?.creditsConsumed;
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) throw new Error('Search cost unavailable');
  return { response: result, cost };
}

function receiptsResponse(status: string, message: string, creditsSpent: number, suggestions: Array<{ id: string; subject: string }> = []) {
  const value: Record<string, unknown> = { status, message, creditsSpent };
  if (suggestions.length) value.saved = suggestions;
  return json(value);
}

function textNoMatchResponse(variants: QueryVariants, creditsSpent: number): Response {
  return json({
    status: 'no_match',
    message: `We searched captions, speech, on-screen text and ${variants.hashtags.join(', ')} for "${variants.core}". Nothing indexed matched. Try the name exactly as it is written, or the official account.`,
    creditsSpent,
    searched: { terms: [variants.core], hashtags: variants.hashtags },
  });
}

async function handleCheck(request: Request, env: Env): Promise<Response> {
  let body: { q?: unknown };
  try {
    body = await request.json() as { q?: unknown };
  } catch {
    return receiptsResponse('error', 'Invalid JSON body.', 0);
  }
  if (typeof body.q !== 'string' || !body.q.trim() || body.q.length > 300) {
    return receiptsResponse('error', 'Enter a query of up to 300 characters.', 0);
  }
  const query = body.q.trim();
  const urlQuery = looksLikeUrl(query);
  const platformRef = urlQuery ? toPlatformRef(query) : null;
  let subject = '';
  let variants: QueryVariants | null = null;
  if (!urlQuery) {
    subject = extractSubject(query);
    if (subject) {
      variants = queryVariants(subject);
      const matchingSaved = findSavedCase(subject, savedCases);
      if (matchingSaved) return json({ status: 'ok', receipt: matchingSaved, creditsSpent: 0 });
    }
  }
  const configuredUnlock = env.OWNER_UNLOCK;
  const suppliedUnlock = request.headers.get('x-f0ny-unlock') ?? '';
  const unlocked = Boolean(configuredUnlock && constantTimeEqual(suppliedUnlock, configuredUnlock));
  if (configuredUnlock && !unlocked) {
    return json({ status: 'locked', saved: savedSuggestions(query), creditsSpent: 0 });
  }

  if (urlQuery && !platformRef) return receiptsResponse('unsupported_url', 'Paste a TikTok, YouTube, or Instagram video URL.', 0);
  if (platformRef) subject = query;
  if (!subject) return receiptsResponse('need_subject', 'Tell us the product or place to check.', 0);
  if (!platformRef) variants ??= queryVariants(subject);

  const cacheKey = await digest(platformRef ? normalizedInput(query, platformRef) : variants!.key);
  let ledger: DurableObjectStub<Ledger>;
  try {
    ledger = env.LEDGER.get(env.LEDGER.idFromName('global'));
    const cachedId = await ledger.cacheGet(cacheKey);
    if (cachedId) {
      const cached = await ledger.getReceipt(cachedId);
      if (cached) return json({ status: 'ok', receipt: JSON.parse(cached), creditsSpent: 0 });
    }
  } catch {
    return receiptsResponse(
      'error',
      'Live search is unavailable right now, so nothing was searched. Saved examples still open.',
      0,
      savedCases.map(({ id, subject: savedSubject }) => ({ id, subject: savedSubject })),
    );
  }

  const worst = platformRef ? 26 : 96;
  let reservation: Awaited<ReturnType<typeof ledger.reserve>>;
  try {
    reservation = await ledger.reserve(worst, unlocked, undefined, platformRef ? undefined : FALLBACK_WORST);
  } catch {
    return receiptsResponse(
      'error',
      'Live search is unavailable right now, so nothing was searched. Saved examples still open.',
      0,
      savedCases.map(({ id, subject: savedSubject }) => ({ id, subject: savedSubject })),
    );
  }
  if (!reservation.id) {
    if (reservation.reason === 'minute') {
      return json({
        status: 'rate_limited',
        message: 'Live search is busy right now. Try again in about a minute. Saved examples open instantly.',
        retryAfterSeconds: 60,
        creditsSpent: 0,
        saved: savedCases.map(({ id, subject: savedSubject }) => ({ id, subject: savedSubject })),
      });
    }
    if (reservation.reason === 'day') {
      return receiptsResponse(
        'rate_limited',
        'Live search has reached today’s limit. It reopens at 04:00 Dubai time (midnight UTC). Saved examples and shared links still work.',
        0,
        savedCases.map(({ id, subject: savedSubject }) => ({ id, subject: savedSubject })),
      );
    }
    return receiptsResponse(
      'budget_exhausted',
      'Live search has used its full allowance for this demo, so no new search was made. Saved examples, shared links and recent searches still open.',
      0,
      savedCases.map(({ id, subject: savedSubject }) => ({ id, subject: savedSubject })),
    );
  }

  const reservedWorst = reservation.worst;
  let actual = 0;
  try {
    if (!platformRef && reservedWorst === FALLBACK_WORST) {
      const fallbackResult = await orianeSearch(env, fallbackSearchBody(variants!));
      actual += fallbackResult.cost;
      const matches = fallbackResult.response.data?.results ?? [];
      const totalMatches = fallbackResult.response.metadata?.pagination?.totalCount ?? matches.length;
      const relevantMatches = matches.filter((item) => isRelevantBasicResult(item, variants!));
      if (!relevantMatches.length) {
        await ledger.settle(reservation.id, actual);
        return json({
          status: 'no_match',
          message: `Quick search only: live search is almost out of credits, so we checked the newest ${FALLBACK_LIMIT} video captions for "${variants!.core}". Nothing matched. Speech, on-screen text and hashtags weren't searched. Try a saved example.`,
          creditsSpent: actual,
          searched: { terms: [variants!.core], hashtags: [] },
          saved: savedCases.map(({ id, subject: savedSubject }) => ({ id, subject: savedSubject })),
        });
      }

      const receipt = buildReceipt({
        id: randomId(),
        query,
        subject,
        mode: 'live',
        results: [],
        basicResults: matches,
        totalMatches,
        creditsSpent: actual,
      });
      receipt.searched = { terms: [variants!.core], hashtags: [] };
      receipt.limited = { kind: 'captions', clips: FALLBACK_LIMIT };
      await ledger.settle(reservation.id, actual);
      await ledger.putReceipt(receipt.id, JSON.stringify(receipt));
      await ledger.cachePut(cacheKey, receipt.id);
      return json({ status: 'ok', receipt, creditsSpent: actual });
    }

    let basic: OrianeResult;
    if (platformRef) {
      const firstResult = await orianeSearch(env, {
        projection: 'basic',
        limit: 1,
        operator: 'and',
        filters: { platformId: { includes: [{ platform: platformRef.platform, platformId: platformRef.platformId }] } },
      });
      actual += firstResult.cost;
      basic = firstResult.response;
    } else {
      const firstResult = await orianeSearch(env, textSearchBody(variants!));
      actual += firstResult.cost;
      basic = firstResult.response;
    }
    const matches = basic.data?.results ?? [];
    const totalMatches = basic.metadata?.pagination?.totalCount ?? matches.length;
    const relevantMatches = platformRef
      ? matches
      : matches.filter((item) => isRelevantBasicResult(item, variants!));
    const noMatch = platformRef
      ? "We haven't indexed that video, so we haven't analysed it. Tell us the product or place instead."
      : '';
    if (!matches.length || (!platformRef && !relevantMatches.length)) {
      await ledger.settle(reservation.id, actual);
      return platformRef
        ? receiptsResponse('no_match', noMatch, actual)
        : textNoMatchResponse(variants!, actual);
    }

    const refs: PlatformRef[] = [];
    let detailRows: unknown[] = [];
    if (platformRef) {
      const creators = new Set<string>();
      for (const item of matches) {
        if (!item || typeof item !== 'object') continue;
        const record = item as Record<string, unknown>;
        const creator = String(record.profileId ?? record.profileHandle ?? '');
        if (creator && creators.has(creator)) continue;
        if (creator) creators.add(creator);
        const resultPlatform = typeof record.platform === 'string' ? record.platform.toLowerCase() : '';
        const platform = resultPlatform.includes('tiktok') ? 'tiktok' : resultPlatform.includes('youtube') ? 'youtube' : resultPlatform.includes('instagram') ? 'instagram' : null;
        const platformId = typeof record.platformId === 'string' ? record.platformId : null;
        if (platform && platformId && !refs.some((ref) => ref.platform === platform && ref.platformId === platformId)) {
          refs.push({ platform, platformId });
        }
        if (refs.length === 1) break;
      }
    } else {
      for (const item of textDetailRows(relevantMatches, variants!)) {
        const resultPlatform = typeof item.platform === 'string' ? item.platform.toLowerCase() : '';
        const platform = resultPlatform.includes('tiktok') ? 'tiktok' : resultPlatform.includes('youtube') ? 'youtube' : resultPlatform.includes('instagram') ? 'instagram' : null;
        const platformId = typeof item.platformId === 'string' ? item.platformId : null;
        if (platform && platformId) refs.push({ platform, platformId });
      }
    }
    if (platformRef && !refs.length) {
      await ledger.settle(reservation.id, actual);
      return receiptsResponse('no_match', noMatch, actual);
    }

    if (refs.length) {
      const detailResult = await orianeSearch(env, {
        projection: 'default',
        limit: refs.length,
        operator: 'and',
        filters: { platformId: { includes: refs } },
      });
      actual += detailResult.cost;
      detailRows = detailResult.response.data?.results ?? [];
    }
    const receiptId = randomId();
    // A pasted video has no product name to match on; the receipt covers that one video.
    const receipt = buildReceipt({
      id: receiptId,
      query,
      subject: platformRef ? '' : subject,
      mode: 'live',
      results: detailRows,
      ...(!platformRef ? { basicResults: matches } : {}),
      totalMatches,
      creditsSpent: actual,
    });
    if (platformRef) {
      const only = receipt.sources[0];
      receipt.subject = only ? `@${only.creatorHandle}’s video` : 'That video';
    } else {
      receipt.searched = { terms: [variants!.core], hashtags: variants!.hashtags };
    }
    await ledger.settle(reservation.id, actual);
    await ledger.putReceipt(receipt.id, JSON.stringify(receipt));
    await ledger.cachePut(cacheKey, receipt.id);
    return json({ status: 'ok', receipt, creditsSpent: actual });
  } catch (error) {
    const knownCost = error instanceof OrianeRequestError ? error.cost : null;
    const settled = knownCost === null ? reservedWorst : actual + knownCost;
    await ledger.settle(reservation.id, settled);
    return receiptsResponse('error', knownCost === null
      ? 'The search failed; its full reserved cost has been counted. No retry was made.'
      : `The rejected request cost 0 credits; ${actual} credits from completed searches were charged. No retry was made.`, settled);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      if (request.method === 'GET' && url.pathname === '/api/health') return json({ ok: true, creditsSpent: 0 });
      if (request.method === 'GET' && url.pathname === '/api/cases') return json({ cases: savedCases, creditsSpent: 0 }, 200, cacheHeaders);
      if (request.method === 'GET' && url.pathname.startsWith('/api/receipt/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/receipt/'.length));
        const saved = savedCases.find((item) => item.id === id);
        if (saved) return json({ receipt: saved, creditsSpent: 0 }, 200, cacheHeaders);
        try {
          const ledger = env.LEDGER.get(env.LEDGER.idFromName('global'));
          const receipt = await ledger.getReceipt(id);
          if (!receipt) return json({ status: 'not_found', message: 'Receipt not found.', creditsSpent: 0 }, 404);
          const parsed = JSON.parse(receipt) as Receipt;
          const updated = findUpdatedSavedCase(parsed, savedCases);
          return json({ receipt: parsed, ...(updated ? { updated } : {}), creditsSpent: 0 }, 200, cacheHeaders);
        } catch {
          return json({ status: 'not_found', message: 'Receipt not found.', creditsSpent: 0 }, 404);
        }
      }
      if (request.method === 'GET' && url.pathname === '/api/budget') {
        const unlock = request.headers.get('x-f0ny-unlock') ?? '';
        if (!env.OWNER_UNLOCK || !constantTimeEqual(unlock, env.OWNER_UNLOCK)) return json({ error: 'Locked', creditsSpent: 0 }, 403);
        try {
          const ledger = env.LEDGER.get(env.LEDGER.idFromName('global'));
          return json({ ...(await ledger.state()), creditsSpent: 0 }, 200, { 'cache-control': 'no-store' });
        } catch {
          return json({ error: 'Budget unavailable', creditsSpent: 0 }, 503);
        }
      }
      if (request.method === 'POST' && url.pathname === '/api/check') return handleCheck(request, env);
      return json({ error: 'Not found', creditsSpent: 0 }, 404);
    }
    return env.ASSETS.fetch(request);
  },
};
