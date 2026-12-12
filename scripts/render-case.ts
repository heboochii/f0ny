// Re-renders a saved case from its stored raw Oriane response. Makes no API calls.
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Takeaway } from '../shared/types';
import { buildReceipt } from '../worker/engine';

const slug = process.argv[2];
if (!slug || !/^[a-z0-9-]+$/.test(slug)) throw new Error('Usage: tsx scripts/render-case.ts <slug>');
const raw = JSON.parse(await readFile(resolve('fixtures/raw', `${slug}.json`), 'utf8'));
const prev = JSON.parse(await readFile(resolve('data/cases', `${slug}.json`), 'utf8'));
const receipt = buildReceipt({
  id: slug,
  query: prev.query,
  subject: prev.subject,
  mode: 'saved',
  results: raw.detail?.data?.results ?? [],
  totalMatches: raw.basic?.metadata?.pagination?.totalCount ?? 0,
  creditsSpent: prev.creditsSpent,
  createdAt: prev.createdAt,
});
let curated: { teaser?: string | null; takeaways?: Takeaway[] } | null = null;
try {
  curated = JSON.parse(await readFile(resolve('data/curated', `${slug}.json`), 'utf8'));
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}
if (curated) {
  for (const takeaway of curated.takeaways ?? []) {
    for (const excerpt of takeaway.excerpts) {
      const source = receipt.sources.find(({ id }) => id === excerpt.sourceId);
      if (!source || !source.caption?.includes(excerpt.text)) {
        throw new Error(`Curated excerpt does not match source caption: ${excerpt.sourceId}`);
      }
    }
  }
  receipt.teaser = curated.teaser ?? null;
  receipt.takeaways = curated.takeaways ?? [];
  receipt.curated = true;
}
await writeFile(resolve('data/cases', `${slug}.json`), `${JSON.stringify(receipt, null, 2)}\n`);
console.log(`${slug}: ${receipt.counts.sources} sources, ${receipt.codes.length} codes, ${receipt.takeaways.length} takeaways, 0 credits`);
