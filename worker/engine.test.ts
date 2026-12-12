import { describe, expect, it } from 'vitest';
import dusitCase from '../data/cases/dusit-thani-dubai.json';
import realSample from '../fixtures/test/real-sample.json';
import yesstyleCase from '../data/cases/yesstyle.json';
import { buildReceipt, extractCodeMentions, extractSubject } from './engine';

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
