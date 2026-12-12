import type { QueryVariants } from './engine';

export const FALLBACK_LIMIT = 8;
export const FALLBACK_WORST = 16;

export function textSearchBody(variants: QueryVariants) {
  const videoFormat = { includes: ['video'] };
  return {
    projection: 'basic',
    limit: 24,
    sort: [{ by: 'publishedAt', direction: 'desc' }],
    operator: 'or',
    queries: [
      {
        name: 'caption',
        operator: 'and',
        filters: {
          caption: { includesFuzzy: { values: [variants.core] } },
          format: videoFormat,
        },
      },
      {
        name: 'spoken',
        operator: 'and',
        filters: {
          transcript: { includesExactly: { values: [variants.core] } },
          format: videoFormat,
        },
      },
      {
        name: 'onscreen',
        operator: 'and',
        filters: {
          onScreenText: { includesExactly: { values: [variants.core] } },
          format: videoFormat,
        },
      },
      {
        name: 'hashtag',
        operator: 'and',
        filters: {
          hashtags: { includesExactly: { values: variants.hashtags } },
          format: videoFormat,
        },
      },
    ],
  };
}

export function fallbackSearchBody(variants: QueryVariants) {
  return {
    projection: 'basic',
    limit: FALLBACK_LIMIT,
    sort: [{ by: 'publishedAt', direction: 'desc' }],
    operator: 'and',
    filters: {
      caption: { includesFuzzy: { values: [variants.core] } },
      format: { includes: ['video'] },
    },
  };
}
