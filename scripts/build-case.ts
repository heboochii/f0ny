import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { buildReceipt } from '../worker/engine';

type Platform = 'instagram' | 'tiktok' | 'youtube';
const args = process.argv.slice(2);
const option = (name: string, fallback?: string) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
};
const query = option('--q');
const slug = option('--slug');
const max = Number(option('--max', '96'));
const country = option('--country');
const details = Math.min(6, Math.max(1, Number(option('--details', '3'))));
if (!query || !slug || !/^[a-z0-9-]+$/i.test(slug)) throw new Error('Usage: tsx scripts/build-case.ts --q "<input>" --slug <slug> [--max 96]');
if (!process.env.ORIANE_API_KEY) throw new Error('ORIANE_API_KEY is required.');
if (!Number.isFinite(max) || max < 0) throw new Error('--max must be a nonnegative number.');
const isUrl = /^(?:https?:\/\/|www\.)/i.test(query) || /^[\w-]+\.(?:com|net|org|io|tv)(?:\/|$)/i.test(query);
const urlWorst = 26;
const textWorst = 24 + details * 24;
const worst = isUrl ? urlWorst : textWorst;
if (worst > max) throw new Error(`Worst-case reservation ${worst} exceeds --max ${max}.`);

function toPlatformRef(input: string): { platform: Platform; platformId: string } | null {
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`);
  } catch { return null; }
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (host === 'tiktok.com') {
    const id = url.pathname.match(/^\/@[\w.]+\/video\/(\d+)\/?$/)?.[1];
    return id ? { platform: 'tiktok', platformId: id } : null;
  }
  if (host === 'youtube.com') {
    const id = url.pathname.match(/^\/shorts\/([\w-]+)\/?$/)?.[1] ?? (url.pathname === '/watch' ? url.searchParams.get('v') : null);
    return id ? { platform: 'youtube', platformId: id } : null;
  }
  if (host === 'youtu.be') {
    const id = url.pathname.match(/^\/([\w-]+)\/?$/)?.[1];
    return id ? { platform: 'youtube', platformId: id } : null;
  }
  if (host === 'instagram.com') {
    const id = url.pathname.match(/^\/(?:reel|reels|p)\/([\w-]+)\/?$/)?.[1];
    return id ? { platform: 'instagram', platformId: id } : null;
  }
  return null;
}

function extractSubject(input: string): string {
  const stop = new Set(['is', 'are', 'was', 'the', 'a', 'an', 'it', 'worth', 'legit', 'real', 'good', 'any', 'there', 'does', 'do', 'should', 'i', 'buy', 'try', 'code', 'codes', 'discount', 'promo', 'deal', 'hype', 'about', 'really', 'what', 'whats', "what's", 'how']);
  return input.replace(/[?!'"“”‘’]/g, ' ').split(/\s+/).filter((word) => word && !stop.has(word.toLowerCase())).join(' ').trim();
}

const platformRef = isUrl ? toPlatformRef(query) : null;
if (isUrl && !platformRef) throw new Error('Unsupported video URL.');
const subject = platformRef ? query : extractSubject(query);
if (!subject) throw new Error('Query does not contain a subject.');
const matchGroups = [
    { name: 'spoken', operator: 'and', filters: { transcript: { includesExactly: { values: [subject] } } } },
    { name: 'caption', operator: 'and', filters: { caption: { includesExactly: { values: [subject] } } } },
    { name: 'onscreen', operator: 'and', filters: { onScreenText: { includesExactly: { values: [subject] } } } },
    { name: 'hashtag', operator: 'and', filters: { hashtags: { includesExactly: { values: [`#${subject.replace(/\s+/g, '').toLowerCase()}`] } } } },
];
const textBody = country
  ? { projection: 'basic', limit: 12, sort: [{ by: 'viewsCount', direction: 'desc' }], operator: 'and', filters: { locationCountryCode: { includes: [country] } }, queries: [{ name: 'mentions', operator: 'or', queries: matchGroups }] }
  : { projection: 'basic', limit: 12, sort: [{ by: 'viewsCount', direction: 'desc' }], operator: 'or', queries: matchGroups };

async function search(body: Record<string, unknown>) {
  const { projection, limit, offset, sort, ...rest } = body;
  const qs = new URLSearchParams({ projection: String(projection), limit: String(limit), ...(offset !== undefined ? { offset: String(offset) } : {}) });
  for (const item of (sort as Array<{ by: string; direction: string }> | undefined) ?? []) qs.append('sort', `${item.by}:${item.direction}`);
  const response = await fetch(`https://connect.oriane.xyz/rest/contents/search?${qs}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.ORIANE_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify(rest),
    signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) throw new Error(`Oriane request failed with HTTP ${response.status}.`);
  const payload = await response.json() as { data?: { results?: unknown[] }; metadata?: { creditsConsumed?: number; pagination?: { totalCount?: number } } };
  if (typeof payload.metadata?.creditsConsumed !== 'number') throw new Error('Oriane did not report consumed credits.');
  console.log(`Oriane call credits: ${payload.metadata.creditsConsumed}`);
  return payload;
}

const basic = platformRef
  ? await search({
      projection: 'basic',
      limit: 1,
      operator: 'and',
      filters: { platformId: { includes: [{ platform: platformRef.platform, platformId: platformRef.platformId }] } },
    })
  : await search(textBody);
const basicResults = basic.data?.results ?? [];
const profiles = new Set<string>();
const ids: string[] = [];
const refs: Array<{ platform: string; platformId: string }> = [];
for (const item of basicResults) {
  if (!item || typeof item !== 'object') continue;
  const record = item as Record<string, unknown>;
  const profile = String(record.profileId ?? record.profileHandle ?? '');
  const id = record.id;
  if (profile && profiles.has(profile)) continue;
  if (profile) profiles.add(profile);
  if (typeof id === 'string' && id && !ids.includes(id) && typeof record.platform === 'string' && typeof record.platformId === 'string') {
    ids.push(id);
    refs.push({ platform: record.platform, platformId: record.platformId });
  }
  if (ids.length === (platformRef ? 1 : details)) break;
}
const detail = ids.length
  ? await search({ projection: 'default', limit: refs.length, operator: 'and', filters: { platformId: { includes: refs } } })
  : { data: { results: [] }, metadata: { creditsConsumed: 0 } };
const total = (basic.metadata?.creditsConsumed ?? 0) + (detail.metadata?.creditsConsumed ?? 0);
if (total > max) throw new Error(`Actual total ${total} exceeds --max ${max}; no case was written.`);
console.log(`Total Oriane credits: ${total}`);

const receipt = buildReceipt({
  id: slug,
  query,
  subject,
  mode: 'saved',
  results: detail.data?.results ?? [],
  totalMatches: basic.metadata?.pagination?.totalCount ?? basicResults.length,
  creditsSpent: total,
});
await mkdir(resolve('data/cases'), { recursive: true });
await mkdir(resolve('fixtures/raw'), { recursive: true });
await writeFile(resolve('data/cases', `${slug}.json`), `${JSON.stringify(receipt, null, 2)}\n`);
await writeFile(resolve('fixtures/raw', `${slug}.json`), `${JSON.stringify({ basic, detail }, null, 2)}\n`);
