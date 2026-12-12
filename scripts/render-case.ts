// Re-renders a saved case from its stored raw Oriane response. Makes no API calls.
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Takeaway } from '../shared/types';
import { buildReceipt, flattenMedia } from '../worker/engine';

const slug = process.argv[2];
if (!slug || !/^[a-z0-9-]+$/.test(slug)) throw new Error('Usage: tsx scripts/render-case.ts <slug>');
const raw = JSON.parse(await readFile(resolve('fixtures/raw', `${slug}.json`), 'utf8'));
const prev = JSON.parse(await readFile(resolve('data/cases', `${slug}.json`), 'utf8'));
type RawRecord = Record<string, unknown>;
type Curated = {
  teaser?: string | null;
  takeaways?: Takeaway[];
  includeBasic?: boolean;
  aliases?: string[];
  sourceLabels?: Record<string, string>;
  officialLink?: { label: string; url: string; kicker?: string; note?: string } | null;
  totalMatches?: number;
  includeIds?: string[];
  coverageNotes?: string[];
};
const rows = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const basicRows = rows(raw.basic?.data?.results);
const olderRows = rows(raw.older?.data?.results);
const detailRows = rows(raw.detail?.data?.results);
let curated: Curated | null = null;
try {
  curated = JSON.parse(await readFile(resolve('data/curated', `${slug}.json`), 'utf8')) as Curated;
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}

const rowId = (value: unknown): string | null => {
  const record = value && typeof value === 'object' ? value as RawRecord : {};
  return typeof record.id === 'string' && record.id ? record.id : null;
};
const receiptSourceId = (value: unknown): string | null => {
  const record = value && typeof value === 'object' ? value as RawRecord : {};
  for (const key of ['id', 'contentId', 'platformId']) {
    if (typeof record[key] === 'string' && record[key]) return record[key] as string;
  }
  return null;
};
const platformKey = (value: unknown): string | null => {
  const record = value && typeof value === 'object' ? value as RawRecord : {};
  const platform = typeof record.platform === 'string' ? record.platform.toLowerCase() : '';
  const platformId = typeof record.platformId === 'string' ? record.platformId : '';
  return platform && platformId ? `${platform}|${platformId}` : null;
};

let selectedBasicRows = basicRows;
let selectedOlderRows = olderRows;
let selectedDetailRows = detailRows;
if (curated?.includeIds !== undefined) {
  const includedIds = new Set(curated.includeIds);
  const includedKeys = new Set(
    [...basicRows, ...olderRows, ...detailRows]
      .filter((row) => {
        const id = rowId(row);
        return id !== null && includedIds.has(id);
      })
      .map(platformKey)
      .filter((key): key is string => key !== null),
  );
  const include = (values: unknown[]) => values.filter((row) => {
    const id = rowId(row);
    const key = platformKey(row);
    return (id !== null && includedIds.has(id)) || (key !== null && includedKeys.has(key));
  });
  selectedBasicRows = include(basicRows);
  selectedOlderRows = include(olderRows);
  selectedDetailRows = include(detailRows);
}

const basicResults = curated?.includeBasic === true
  ? [...selectedBasicRows, ...selectedOlderRows]
  : undefined;
const includeSourceIds = curated?.includeIds === undefined
  ? undefined
  : [...selectedBasicRows, ...selectedOlderRows, ...selectedDetailRows]
    .map(receiptSourceId)
    .filter((id): id is string => id !== null);
const receipt = buildReceipt({
  id: slug,
  query: prev.query,
  subject: prev.subject,
  mode: 'saved',
  results: selectedDetailRows,
  ...(basicResults ? { basicResults } : {}),
  ...(includeSourceIds ? { includeSourceIds } : {}),
  totalMatches: curated?.totalMatches ?? raw.basic?.metadata?.pagination?.totalCount ?? 0,
  creditsSpent: prev.creditsSpent,
  createdAt: prev.createdAt,
});

const detailText = new Map<string, Record<string, string>>();
for (const value of selectedDetailRows) {
  const record = value && typeof value === 'object' ? value as RawRecord : {};
  const id = receiptSourceId(record);
  if (!id) continue;
  const flattened = flattenMedia(record);
  const fields: Record<string, string> = {};
  for (const field of ['caption', 'description', 'transcript', 'transcriptText', 'onScreenText', 'on_screen_text']) {
    if (typeof flattened[field] === 'string') fields[field] = (flattened[field] as string).trim();
  }
  detailText.set(id, fields);
}

if (curated) {
  for (const takeaway of curated.takeaways ?? []) {
    for (const excerpt of takeaway.excerpts) {
      const source = receipt.sources.find(({ id }) => id === excerpt.sourceId);
      const rawFields = detailText.get(excerpt.sourceId);
      const rawText = excerpt.field === 'caption'
        ? source?.caption
        : excerpt.field === 'transcript'
          ? rawFields?.transcript ?? rawFields?.transcriptText
          : rawFields?.onScreenText ?? rawFields?.on_screen_text;
      const valid = excerpt.field === 'caption'
        ? Boolean(source?.caption?.includes(excerpt.text))
        : Boolean(rawText?.includes(excerpt.text));
      if (!source || !valid) {
        throw new Error(`Curated excerpt does not match source ${excerpt.field}: ${excerpt.sourceId}`);
      }
    }
  }
  receipt.teaser = curated.teaser ?? null;
  receipt.takeaways = curated.takeaways ?? [];
  receipt.curated = true;
  if (curated.aliases !== undefined) receipt.aliases = curated.aliases;
  if (curated.officialLink !== undefined) receipt.officialLink = curated.officialLink;
  if (curated.sourceLabels) {
    for (const source of receipt.sources) {
      const label = curated.sourceLabels[source.id];
      if (label !== undefined) source.label = label;
    }
  }
  if (curated.coverageNotes) receipt.missing.push(...curated.coverageNotes);
}
await writeFile(resolve('data/cases', `${slug}.json`), `${JSON.stringify(receipt, null, 2)}\n`);
console.log(`${slug}: ${receipt.counts.sources} sources, ${receipt.codes.length} codes, ${receipt.takeaways.length} takeaways, 0 credits`);
