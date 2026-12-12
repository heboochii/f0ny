import { describe, expect, it } from 'vitest';
import realSample from '../fixtures/test/real-sample.json';
import { buildReceipt, extractCodeMentions, extractSubject } from './engine';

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
  });
});
