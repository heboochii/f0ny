import { describe, expect, it } from 'vitest';
import dusitCase from '../data/cases/dusit-thani-dubai.json';
import realSample from '../fixtures/test/real-sample.json';
import yesstyleCase from '../data/cases/yesstyle.json';
import { buildReceipt, extractCodeMentions, extractSubject, isRelevantBasicResult, queryVariants } from './engine';
import { findSavedCase, findUpdatedSavedCase } from './saved-cases';
import { textSearchBody } from './search';

type SavedSource = {
  id: string;
  platform: 'instagram' | 'tiktok' | 'youtube';
  creatorHandle: string;
  creatorName: string | null;
  creatorFollowers: number | null;
  views: number;
  likes: number | null;
  comments: number | null;
  publishedAt: string;
  url: string;
  thumbnailUrl: string | null;
  caption: string | null;
};

function searchResult(source: SavedSource) {
  const platformId = source.platform === 'tiktok'
    ? source.url.match(/\/video\/(\d+)/)?.[1]
    : source.platform === 'youtube'
      ? source.url.match(/[?&]v=([^&]+)/)?.[1]
      : source.url.match(/\/(?:p|reel|reels)\/([^/]+)/)?.[1];
  if (!platformId) throw new Error(`Missing platform id for ${source.id}`);
  return {
    id: source.id,
    profileHandle: source.creatorHandle,
    platform: source.platform,
    platformId,
    viewsCount: source.views,
    likesCount: source.likes,
    commentsCount: source.comments,
    publishedAt: source.publishedAt,
    caption: source.caption,
    thumbnailMediaUrl: source.thumbnailUrl,
  };
}

describe('extractSubject', () => {
  it('removes question and stop words while retaining the remaining casing', () => {
    expect(extractSubject('Is Centrepoint worth it?')).toBe('Centrepoint');
  });
});

describe('queryVariants', () => {
  it('normalizes order, locations, punctuation, and hashtags', () => {
    const keys = ['canteen beach', 'Beach Canteen Dubai', 'beach canteen?'].map((query) => queryVariants(query).key);
    expect(keys).toEqual(['beach canteen', 'beach canteen', 'beach canteen']);
    expect(queryVariants('Beach Canteen Dubai').core).toBe('beach canteen');
    expect(queryVariants('dubai mall').core).toBe('dubai mall');
    const hashtagQuery = queryVariants('#BeachCanteen');
    expect(hashtagQuery.core).toBe('beachcanteen');
    expect(hashtagQuery.hashtags.slice(0, 2)).toEqual(['#beachcanteen', '#beachcanteendubai']);
    expect(hashtagQuery.hashtags[2]).toMatch(/^#beachcanteen\d{4}$/);
    expect(queryVariants('Knightly Café').key).toBe(queryVariants('knightly cafe').key);
  });
});

describe('saved-case matching', () => {
  const savedCase = {
    id: 'beach-canteen',
    query: 'Is Etisalat Beach Canteen back?',
    subject: 'Etisalat Beach Canteen',
    aliases: ['Beach Canteen'],
  };

  it('matches aliases before a live lookup and returns updated-case metadata by normalized query', () => {
    expect(findSavedCase('Canteen Beach', [savedCase])).toBe(savedCase);
    expect(findUpdatedSavedCase(
      { mode: 'live', query: 'beach canteen', subject: 'beach canteen' },
      [savedCase],
    )).toEqual({
      id: 'beach-canteen',
      subject: 'Etisalat Beach Canteen',
      question: 'Is Etisalat Beach Canteen back?',
    });
    expect(findUpdatedSavedCase(
      { mode: 'saved', query: 'beach canteen', subject: 'beach canteen' },
      [savedCase],
    )).toBeUndefined();
  });
});

describe('textSearchBody', () => {
  it('uses the bounded recent search and includes video format in each group', () => {
    const body = textSearchBody(queryVariants('Beach Canteen Dubai'));
    const [caption, hashtag, handle, spoken, onscreen] = body.queries;
    expect(body.limit).toBe(24);
    expect(body.sort).toEqual([{ by: 'publishedAt', direction: 'desc' }]);
    expect(body.queries.map(({ name }) => name)).toEqual(['caption', 'hashtag', 'handle', 'spoken', 'onscreen']);
    expect(body.queries.map(({ filters }) => filters.format)).toEqual(body.queries.map(() => ({ includes: ['video'] })));
    expect(caption?.filters.caption?.includesFuzzy?.values).toEqual(['beach canteen']);
    expect(spoken?.filters.transcript?.includesExactly?.values).toEqual(['beach canteen']);
    expect(onscreen?.filters.onScreenText?.includesExactly?.values).toEqual(['beach canteen']);
    expect(hashtag?.filters.hashtags?.includesExactly?.values).toEqual(queryVariants('Beach Canteen').hashtags);
    expect(handle?.filters.profileHandle?.includesExactly?.values).toEqual(queryVariants('Beach Canteen').stems);
    expect(body.limit).toBeLessThanOrEqual(24);
    expect(body.limit * 2 + 2 * 24).toBeLessThanOrEqual(96);
  });

  it('adds brand caption and exact handle variants for Knightly Café', () => {
    const body = textSearchBody(queryVariants('knightly cafe dubai'));
    expect(body.queries.map(({ name }) => name)).toEqual([
      'caption', 'caption_coffee', 'caption_cafe', 'hashtag', 'handle', 'spoken', 'onscreen',
    ]);
    expect(body.queries.find(({ name }) => name === 'hashtag')?.filters.hashtags?.includesExactly?.values)
      .toEqual(expect.arrayContaining(['#knightlycoffee', '#knightlycafe']));
    expect(body.queries.find(({ name }) => name === 'handle')?.filters.profileHandle?.includesExactly?.values)
      .toContain('knightlycoffee');
    expect(body.limit).toBe(24);
    expect(body.projection).toBe('basic');
  });
});

describe('basic-result relevance', () => {
  const beach = queryVariants('Beach Canteen');

  it('keeps phrase permutations and rejects punctuation-separated matches', () => {
    expect(isRelevantBasicResult({ caption: 'Reopening of Beach Canteen' }, beach)).toBe(true);
    expect(isRelevantBasicResult({ caption: 'canteen beach vibes' }, beach)).toBe(true);
    expect(isRelevantBasicResult({ caption: 'December days at Canteen Trigg … the beach just steps away' }, beach)).toBe(false);
    expect(isRelevantBasicResult({ caption: 'Mesaieed Beach! ✨ Canteen serves' }, beach)).toBe(false);
  });
});

describe('extractCodeMentions', () => {
  it('extracts codes and terms only when the same sentence names the subject', () => {
    expect(extractCodeMentions('Discount Code 11% : CAMRO1 for @Centrepoint Stores ME, 11% off until July.', 'Centrepoint')).toEqual([
      { code: 'CAMRO1', discount: '11% off', terms: 'Discount Code 11% : CAMRO1 for @Centrepoint Stores ME, 11% off until July.' },
    ]);
    expect(extractCodeMentions('Centrepoint is featured; IMI30100 code yesstyle.', 'Centrepoint')).toEqual([]);
  });

  it('keeps original code case and rejects lowercase words', () => {
    expect(extractCodeMentions('Centrepoint: Use “BEL09nawfa” today.', 'Centrepoint').map(({ code }) => code)).toEqual(['BEL09nawfa']);
    expect(extractCodeMentions('Centrepoint code discount', 'Centrepoint')).toEqual([]);
  });
});

describe('buildReceipt', () => {
  it('builds a source from the provided real TikTok record', () => {
    const receipt = buildReceipt({
      id: 'test',
      query: 'NFL Big Data Bowl',
      subject: 'NFL Big Data Bowl',
      mode: 'live',
      totalMatches: 1,
      creditsSpent: 2,
      results: [realSample],
    });
    expect(receipt.sources).toHaveLength(1);
    expect(receipt.sources[0].url).toBe('https://www.tiktok.com/@amazonwebservices/video/7708305036656397581');
    expect(receipt.sources[0].matchedOn).toEqual(['caption']);
    expect(receipt.sources[0].mention?.text).toContain('NFL Big Data Bowl');
  });

  it('merges relevant basic rows, keeps only phrase matches, and counts quoted rows', () => {
    const detail = {
      id: 'detail-beach',
      platform: 'instagram',
      platformId: 'BeachDetail01',
      profileHandle: 'beachcanteen',
      viewsCount: 500,
      publishedAt: '2026-06-20T12:00:00.000Z',
      caption: 'Beach Canteen is back for summer.',
    };
    const basic = [
      {
        id: 'basic-shadow',
        platform: 'instagram',
        platformId: 'BeachDetail01',
        profileHandle: 'beachcanteen',
        viewsCount: 9999,
        publishedAt: '2026-06-21T12:00:00.000Z',
        caption: 'beach day',
      },
      {
        id: 'basic-reopening',
        platform: 'tiktok',
        platformId: '1000000000000000001',
        profileHandle: 'beachupdates',
        viewsCount: 200,
        publishedAt: '2026-06-19T12:00:00.000Z',
        caption: 'Reopening of Beach Canteen',
      },
      {
        id: 'basic-vibes',
        platform: 'instagram',
        platformId: 'BeachVibes01',
        profileHandle: 'localguide',
        viewsCount: 150,
        publishedAt: '2026-06-18T12:00:00.000Z',
        caption: 'canteen beach vibes',
      },
      {
        id: 'basic-spoken',
        platform: 'tiktok',
        platformId: '1000000000000000002',
        profileHandle: 'foodtalk',
        viewsCount: 100,
        publishedAt: '2026-06-17T12:00:00.000Z',
        caption: 'A quick visit today.',
        matchedQueries: ['spoken'],
      },
      {
        id: 'basic-trigg',
        platform: 'instagram',
        platformId: 'CanteenTrigg01',
        profileHandle: 'triggbeach',
        viewsCount: 80,
        publishedAt: '2026-06-16T12:00:00.000Z',
        caption: 'December days at Canteen Trigg … the beach just steps away',
      },
      {
        id: 'basic-punctuation',
        platform: 'instagram',
        platformId: 'MesaieedBeach01',
        profileHandle: 'mesaieeddays',
        viewsCount: 70,
        publishedAt: '2026-06-15T12:00:00.000Z',
        caption: 'Mesaieed Beach! ✨ Canteen serves',
      },
      {
        id: 'basic-beach-day',
        platform: 'tiktok',
        platformId: '1000000000000000003',
        profileHandle: 'beachday',
        viewsCount: 60,
        publishedAt: '2026-06-14T12:00:00.000Z',
        caption: 'beach day',
      },
      {
        id: 'basic-no-views',
        platform: 'instagram',
        platformId: 'BeachNoViews01',
        profileHandle: 'beachnoviews',
        viewsCount: null,
        publishedAt: '2026-06-13T12:00:00.000Z',
        caption: 'Beach Canteen posts',
      },
    ];
    const receipt = buildReceipt({
      id: 'beach-merge-test',
      query: 'Beach Canteen',
      subject: 'Beach Canteen',
      mode: 'live',
      results: [detail],
      basicResults: basic,
      totalMatches: 9,
      creditsSpent: 0,
    });
    expect(receipt.sources.map(({ id }) => id)).toEqual([
      'detail-beach',
      'basic-reopening',
      'basic-vibes',
      'basic-spoken',
    ]);
    expect(receipt.sources.find(({ id }) => id === 'basic-reopening')?.matchedOn).toContain('caption');
    expect(receipt.sources.find(({ id }) => id === 'detail-beach')?.caption).toBe('Beach Canteen is back for summer.');
    expect(receipt.counts.quoted).toBe(0);
    expect(receipt.counts.relevanceExcluded).toBe(3);
    expect(receipt.counts.incompleteExcluded).toBe(1);
  });

  it('counts only detail rows with transcript or on-screen text as quoted', () => {
    const receipt = buildReceipt({
      id: 'quoted-fields',
      query: 'Beach Canteen',
      subject: 'Beach Canteen',
      mode: 'live',
      results: [
        {
          id: 'quoted-one',
          platform: 'instagram',
          platformId: 'BeachQuote01',
          profileHandle: 'beachquotes',
          viewsCount: 30,
          publishedAt: '2026-06-22T12:00:00.000Z',
          caption: 'Beach Canteen is open.',
          transcript: 'We visited Beach Canteen.',
        },
        {
          id: 'quoted-two',
          platform: 'tiktok',
          platformId: '1000000000000000004',
          profileHandle: 'beachquotes2',
          viewsCount: 20,
          publishedAt: '2026-06-21T12:00:00.000Z',
          caption: 'Beach Canteen is open.',
        },
      ],
      totalMatches: 2,
      creditsSpent: 0,
    });
    expect(receipt.counts.quoted).toBe(1);
  });

  it('keeps curated basic rows explicitly selected by includeIds', () => {
    const receipt = buildReceipt({
      id: 'curated-basic-test',
      query: 'Beach Canteen',
      subject: 'Beach Canteen',
      mode: 'saved',
      results: [],
      basicResults: [{
        id: 'curated-source',
        platform: 'instagram',
        platformId: 'BeachCuration01',
        profileHandle: 'retropia.ae',
        viewsCount: 1800,
        publishedAt: '2026-12-10T13:37:52.000Z',
        caption: 'Doors open! @beachcanteenofficial. Open from 4 till midnight.',
      }],
      includeSourceIds: ['curated-source'],
      totalMatches: 1,
      creditsSpent: 0,
    });
    expect(receipt.sources.map(({ id }) => id)).toEqual(['curated-source']);
    expect(receipt.counts.relevanceExcluded).toBe(0);
  });

  it('keeps the BESSAN validity sentence and marks its month window as passed', () => {
    const source = (yesstyleCase as { sources: SavedSource[] }).sources.find(({ caption }) => caption?.includes('BESSAN'));
    expect(source).toBeDefined();
    const receipt = buildReceipt({
      id: 'yesstyle-test',
      query: 'YesStyle',
      subject: 'YesStyle',
      mode: 'saved',
      results: [searchResult(source!)],
      totalMatches: 1,
      creditsSpent: 0,
      createdAt: '2026-12-12T00:00:00.000Z',
    });
    const code = receipt.codes.find(({ code }) => code === 'BESSAN');
    expect(code?.terms).toContain('Valid for 1 month');
    expect(receipt.takeaways.find(({ id }) => id === 'window-BESSAN')?.tone).toBe('catch');
  });

  it('surfaces the real Dusit brunch prices and omits deleted diagnostics', () => {
    const source = (dusitCase as { sources: SavedSource[] }).sources.find(({ creatorHandle }) => creatorHandle === 'abd.moussalli');
    expect(source).toBeDefined();
    const receipt = buildReceipt({
      id: 'dusit-test',
      query: 'Dusit Thani Dubai',
      subject: 'Dusit Thani Dubai',
      mode: 'saved',
      results: [searchResult(source!)],
      totalMatches: 1,
      creditsSpent: 0,
      createdAt: '2026-12-12T00:00:00.000Z',
    });
    expect(receipt.takeaways.find(({ id }) => id === `offer-${source!.id}`)?.headline).toContain('AED 169');
    expect(receipt.missing.join(' ').toLowerCase()).not.toMatch(/sentiment|negative|disclosure|first-hand/);
  });

  it('deduplicates the real Gulf News Instagram and TikTok reposts', () => {
    const instagram = (dusitCase as { sources: SavedSource[] }).sources
      .find(({ creatorHandle }) => creatorHandle.toLowerCase() === 'gulfnews');
    expect(instagram?.platform).toBe('instagram');
    const instagramResult = searchResult(instagram!);
    const tiktokResult = {
      ...instagramResult,
      id: `${instagram!.id}-tiktok`,
      platform: 'tiktok',
      platformId: '1234567890123456789',
      viewsCount: 86_300,
    };
    const receipt = buildReceipt({
      id: 'dusit-reupload-test',
      query: 'Dusit Thani Dubai',
      subject: 'Dusit Thani Dubai',
      mode: 'saved',
      results: [instagramResult, tiktokResult],
      totalMatches: 2,
      creditsSpent: 0,
      createdAt: '2026-12-12T00:00:00.000Z',
    });
    expect(receipt.sources).toHaveLength(1);
    expect(receipt.sources[0].platform).toBe('instagram');
    expect(receipt.counts.reuploadsRemoved).toBe(1);
  });

  it('describes the makeupshayla disclosure at post level without claiming Huda Beauty paid', () => {
    const caption = 'The blurred lip is one of my favorite makeup trends for the holidays. #AD All the products I used are available only at @Sephora . I’ve linked them in my storefront. #makeup';
    const receipt = buildReceipt({
      id: 'makeupshayla-test',
      query: 'Huda Beauty',
      subject: 'Huda Beauty',
      mode: 'live',
      results: [{
        id: 'cnt_51a599b77a5dc3faddc1ded1d0e5',
        profileHandle: 'makeupshayla',
        platform: 'tiktok',
        platformId: '7693273426319920415',
        viewsCount: 39_500_000,
        publishedAt: '2026-10-05T19:50:14.000Z',
        caption,
        transcript: 'Huda Beauty',
      }],
      totalMatches: 1,
      creditsSpent: 0,
      createdAt: '2026-12-12T00:00:00.000Z',
    });
    const disclosure = receipt.takeaways.find(({ id }) => id === 'disclosed-cnt_51a599b77a5dc3faddc1ded1d0e5');
    expect(disclosure?.headline).toBe('@makeupshayla marked this post as an ad');
    expect(disclosure?.detail).toContain("The label covers the post. The caption doesn't say Huda Beauty paid for it.");
    expect(receipt.takeaways.some(({ id }) => id === 'none')).toBe(false);
  });
});
