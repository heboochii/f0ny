import savedCaseIndex from '../data/cases/index.json';
import type { Platform, Receipt, SavedSuggestion } from '../shared/types';
import { buildReceipt, extractSubject, isRelevantBasicResult, queryVariants, type QueryVariants } from './engine';
import { Ledger } from './ledger';
import { textSearchBody } from './search';
import { findSavedCase, findUpdatedSavedCase } from './saved-cases';

export { Ledger };

type SavedCase = Receipt & { aliases?: string[] };
interface Env {
  ASSETS: Fetcher;
  LEDGER: DurableObjectNamespace<Ledger>;
  ORIANE_API_KEY?: string;
  OWNER_UNLOCK?: string;
}
type OrianeResult = { data?: { results?: unknown[] }; metadata?: { creditsConsumed?: number; pagination?: { totalCount?: number } } };
type PlatformRef = { platform: Platform; platformId: string };
type SearchStage = 'basic' | 'detail';
type ErrorCategory = 'validation' | 'upstream' | 'timeout' | 'network' | 'bad_response';
type FlightResponse = { status: number; body: unknown };

class OrianeRequestError extends Error {
  constructor(readonly stage: SearchStage, readonly category: ErrorCategory, readonly status: number | null) {
    super('Search unavailable');
  }
}

const savedCases = savedCaseIndex as SavedCase[];
const inFlight = new Map<string, Promise<FlightResponse>>();
const json = (value: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
const cacheHeaders = { 'cache-control': 'no-store' };
const savedLinks = () => savedCases.map(({ id, subject }) => ({ id, subject }));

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

function savedSuggestions(query: string): SavedSuggestion[] {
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

function normalizedUrl(input: string): string {
  try {
    return new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`).toString();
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

function logOrianeError(stage: SearchStage, category: ErrorCategory, status: number | null, startedAt: number): OrianeRequestError {
  const elapsedMs = Math.max(0, Date.now() - startedAt);
  console.error(JSON.stringify({ event: 'oriane_error', stage, category, status, elapsedMs }));
  return new OrianeRequestError(stage, category, status);
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

async function orianeSearch(
  env: Env,
  body: Record<string, unknown>,
  stage: SearchStage,
): Promise<{ response: OrianeResult }> {
  const startedAt = Date.now();
  if (!env.ORIANE_API_KEY) throw logOrianeError(stage, 'network', null, startedAt);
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

  let response: Response;
  try {
    response = await fetch(`https://connect.oriane.xyz/rest/contents/search?${params.toString()}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.ORIANE_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw logOrianeError(stage, isTimeout(error) ? 'timeout' : 'network', null, startedAt);
  }
  if (!response.ok) {
    const category = response.status >= 400 && response.status < 500 ? 'validation' : 'upstream';
    throw logOrianeError(stage, category, response.status, startedAt);
  }

  let result: OrianeResult;
  try {
    result = await response.json() as OrianeResult;
  } catch {
    throw logOrianeError(stage, 'bad_response', response.status, startedAt);
  }
  const cost = result.metadata?.creditsConsumed;
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) {
    throw logOrianeError(stage, 'bad_response', response.status, startedAt);
  }
  return { response: result };
}

function flight(status: number, body: unknown): FlightResponse {
  return { status, body };
}

function toResponse(result: FlightResponse): Response {
  return json(result.body, result.status);
}

function errorResult(message: string, saved: SavedSuggestion[] = savedLinks()): FlightResponse {
  return flight(200, { status: 'error', message, saved });
}

async function searchTextOrUrl(
  env: Env,
  ledger: DurableObjectStub<Ledger>,
  query: string,
  subject: string,
  platformRef: PlatformRef | null,
  variants: QueryVariants | null,
  cacheKey: string,
): Promise<FlightResponse> {
  let basic: OrianeResult;
  try {
    const result = await orianeSearch(env, platformRef
      ? {
        projection: 'basic',
        limit: 1,
        operator: 'and',
        filters: { platformId: { includes: [{ platform: platformRef.platform, platformId: platformRef.platformId }] } },
      }
      : textSearchBody(variants!), 'basic');
    basic = result.response;
  } catch (error) {
    const message = error instanceof OrianeRequestError && error.category === 'validation'
      ? 'We couldn’t run that search. Try the name as it’s written on Instagram or TikTok.'
      : 'The video search didn’t respond. Try again in a moment.';
    return errorResult(message);
  }

  const matches = basic.data?.results ?? [];
  const totalMatches = basic.metadata?.pagination?.totalCount ?? matches.length;
  const relevantMatches = platformRef
    ? matches
    : matches.filter((item) => isRelevantBasicResult(item, variants!));
  if (!matches.length || (!platformRef && !relevantMatches.length)) {
    if (platformRef) {
      return flight(200, {
        status: 'no_match',
        message: "We haven't indexed that video, so we haven't analysed it. Tell us the product or place instead.",
        saved: savedLinks(),
      });
    }
    return flight(200, {
      status: 'no_match',
      message: `We searched captions, speech, on-screen text and ${variants!.hashtags.join(', ')} for "${variants!.core}". Nothing indexed matched. Try the name exactly as it is written, or the official account.`,
      searched: { terms: [variants!.core], hashtags: variants!.hashtags },
      saved: savedLinks(),
    });
  }

  const refs: PlatformRef[] = [];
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
    return flight(200, {
      status: 'no_match',
      message: "We haven't indexed that video, so we haven't analysed it. Tell us the product or place instead.",
      saved: savedLinks(),
    });
  }

  let detailRows: unknown[] = [];
  if (refs.length) {
    try {
      const detail = await orianeSearch(env, {
        projection: 'default',
        limit: refs.length,
        operator: 'and',
        filters: { platformId: { includes: refs } },
      }, 'detail');
      detailRows = detail.response.data?.results ?? [];
    } catch {
      detailRows = [];
    }
  }

  const receipt = buildReceipt({
    id: randomId(),
    query,
    subject: platformRef ? '' : subject,
    mode: 'live',
    results: detailRows,
    basicResults: matches,
    ...(platformRef ? {
      includeSourceIds: matches.flatMap((item) => {
        if (!item || typeof item !== 'object') return [];
        const record = item as Record<string, unknown>;
        const id = typeof record.id === 'string' ? record.id : typeof record.platformId === 'string' ? record.platformId : null;
        return id ? [id] : [];
      }),
    } : {}),
    totalMatches,
    creditsSpent: 0,
  });
  if (platformRef) {
    const only = receipt.sources[0];
    receipt.subject = only ? `@${only.creatorHandle}’s video` : 'That video';
  } else {
    receipt.searched = { terms: [variants!.core], hashtags: variants!.hashtags };
  }
  try {
    await ledger.putReceipt(receipt.id, JSON.stringify(receipt));
    await ledger.cachePut(cacheKey, receipt.id);
  } catch {
    return errorResult('The video search didn’t respond. Try again in a moment.');
  }
  return flight(200, { status: 'ok', receipt });
}

async function handleCheck(request: Request, env: Env): Promise<Response> {
  let body: { q?: unknown };
  try {
    body = await request.json() as { q?: unknown };
  } catch {
    return json({ status: 'error', message: 'Invalid JSON body.' });
  }
  if (typeof body.q !== 'string' || !body.q.trim() || body.q.length > 300) {
    return json({ status: 'error', message: 'Enter a query of up to 300 characters.' });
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
      if (matchingSaved) return json({ status: 'ok', receipt: matchingSaved });
    }
  }
  const configuredUnlock = env.OWNER_UNLOCK;
  const suppliedUnlock = request.headers.get('x-f0ny-unlock') ?? '';
  const unlocked = Boolean(configuredUnlock && constantTimeEqual(suppliedUnlock, configuredUnlock));
  if (configuredUnlock && !unlocked) return json({ status: 'locked', saved: savedSuggestions(query) });
  if (urlQuery && !platformRef) return json({ status: 'unsupported_url', message: 'Paste a TikTok, YouTube, or Instagram video URL.' });
  if (platformRef) subject = query;
  if (!subject) return json({ status: 'need_subject', message: 'Tell us the product or place to check.' });
  if (!platformRef) variants ??= queryVariants(subject);

  const cacheKey = await digest(platformRef ? normalizedUrl(query) : variants!.key);
  let ledger: DurableObjectStub<Ledger>;
  try {
    ledger = env.LEDGER.get(env.LEDGER.idFromName('global'));
    const cachedId = await ledger.cacheGet(cacheKey);
    if (cachedId) {
      const cached = await ledger.getReceipt(cachedId);
      if (cached) return json({ status: 'ok', receipt: JSON.parse(cached) });
    }
  } catch {
    return toResponse(errorResult('Live search is unavailable right now, so nothing was searched. Saved examples still open.'));
  }

  const current = inFlight.get(cacheKey);
  if (current) {
    try {
      return toResponse(await current);
    } finally {
      if (inFlight.get(cacheKey) === current) inFlight.delete(cacheKey);
    }
  }

  const running = searchTextOrUrl(env, ledger, query, subject, platformRef, variants, cacheKey);
  inFlight.set(cacheKey, running);
  try {
    return toResponse(await running);
  } finally {
    if (inFlight.get(cacheKey) === running) inFlight.delete(cacheKey);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      if (request.method === 'GET' && url.pathname === '/api/health') return json({ ok: true });
      if (request.method === 'GET' && url.pathname === '/api/cases') return json({ cases: savedCases }, 200, cacheHeaders);
      if (request.method === 'GET' && url.pathname.startsWith('/api/receipt/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/receipt/'.length));
        const saved = savedCases.find((item) => item.id === id);
        if (saved) return json({ receipt: saved }, 200, cacheHeaders);
        try {
          const ledger = env.LEDGER.get(env.LEDGER.idFromName('global'));
          const receipt = await ledger.getReceipt(id);
          if (!receipt) return json({ status: 'not_found', message: 'Receipt not found.' }, 404);
          const parsed = JSON.parse(receipt) as Receipt;
          const updated = findUpdatedSavedCase(parsed, savedCases);
          return json({ receipt: parsed, ...(updated ? { updated } : {}) }, 200, cacheHeaders);
        } catch {
          return json({ status: 'not_found', message: 'Receipt not found.' }, 404);
        }
      }
      if (request.method === 'POST' && url.pathname === '/api/check') return handleCheck(request, env);
      return json({ error: 'Not found' }, 404);
    }
    return env.ASSETS.fetch(request);
  },
};
