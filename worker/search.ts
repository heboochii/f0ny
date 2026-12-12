import type { QueryVariants } from './engine';

type Filter = {
  includes?: string[];
  includesFuzzy?: { values: string[] };
  includesExactly?: { values: string[] };
};
type SearchGroup = { name: string; filters: Record<string, Filter> };
type QueryGroup = {
  name: string;
  operator: 'and';
  filters: Record<string, Filter> & { format: Filter & { includes: string[] } };
};

export function textSearchBody(variants: QueryVariants) {
  const videoFormat: Filter & { includes: string[] } = { includes: ['video'] };
  const brand = variants.brand.join(' ');
  const includeBrandVariants = variants.brand.join(' ') !== variants.words.join(' ') &&
    variants.words.some((word) => word === 'cafe' || word === 'coffee');
  const groups: SearchGroup[] = [
    {
      name: 'caption',
      filters: { caption: { includesFuzzy: { values: [variants.core] } } },
    },
    ...(includeBrandVariants ? [
      { name: 'caption_coffee', filters: { caption: { includesFuzzy: { values: [`${brand} coffee`] } } } },
      { name: 'caption_cafe', filters: { caption: { includesFuzzy: { values: [`${brand} cafe`] } } } },
    ] : []),
    { name: 'hashtag', filters: { hashtags: { includesExactly: { values: variants.hashtags } } } },
    { name: 'handle', filters: { profileHandle: { includesExactly: { values: variants.stems } } } },
    { name: 'spoken', filters: { transcript: { includesExactly: { values: [variants.core] } } } },
    { name: 'onscreen', filters: { onScreenText: { includesExactly: { values: [variants.core] } } } },
  ];
  return {
    projection: 'basic',
    limit: 24,
    sort: [{ by: 'publishedAt', direction: 'desc' }],
    operator: 'or',
    queries: groups.map(({ name, filters }): QueryGroup => ({
      name,
      operator: 'and',
      filters: { ...filters, format: videoFormat },
    })),
  };
}
