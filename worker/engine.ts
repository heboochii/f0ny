import type { Code, Excerpt, Finding, Platform, Receipt, Source, Takeaway } from '../shared/types';

type RecordData = Record<string, unknown>;
type TextField = Excerpt['field'];

const text = (value: unknown): string | null => typeof value === 'string' && value.trim() ? value.trim() : null;
const number = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;
const first = (record: RecordData, ...keys: string[]): unknown => keys.map((key) => record[key]).find((value) => value !== undefined && value !== null);
const valueText = (record: RecordData, ...keys: string[]): string | null => text(first(record, ...keys));
const valueNumber = (record: RecordData, ...keys: string[]): number | null => number(first(record, ...keys));
const asObject = (value: unknown): RecordData => value && typeof value === 'object' ? value as RecordData : {};

// Oriane puts transcript, on-screen text, duration and transcript sentiment on each media item.
export function flattenMedia(record: RecordData): RecordData {
  const media = Array.isArray(record.media) ? record.media.map(asObject) : [];
  if (!media.length) return record;
  const join = (key: string) => media.map((m) => text(m[key])).filter(Boolean).join('\n') || null;
  const rated = media.find((m) => number(m.transcriptSentimentPolarity) !== null);
  return {
    ...record,
    transcript: record.transcript ?? join('transcript'),
    onScreenText: record.onScreenText ?? join('onScreenText'),
    duration: record.duration ?? number(media[0].duration),
    transcriptSentimentPolarity: record.transcriptSentimentPolarity ?? (rated ? rated.transcriptSentimentPolarity : null),
    transcriptSentimentPolarityConfidence: record.transcriptSentimentPolarityConfidence ?? (rated ? rated.transcriptSentimentPolarityConfidence : null),
  };
}

export function extractSubject(query: string): string {
  const stop = new Set([
    'is', 'are', 'was', 'the', 'a', 'an', 'it', 'worth', 'legit', 'real', 'good', 'any', 'there', 'does',
    'do', 'should', 'i', 'buy', 'try', 'code', 'codes', 'discount', 'promo', 'deal', 'hype', 'about',
    'really', 'what', 'whats', "what's", 'how',
  ]);
  return query
    .replace(/[?!'"“”‘’]/g, ' ')
    .split(/\s+/)
    .filter((word) => word && !stop.has(word.toLowerCase()))
    .join(' ')
    .trim();
}

export type QueryVariants = {
  core: string;
  words: string[];
  key: string;
  hashtags: string[];
  brand: string[];
  generic: string[];
  stems: string[];
};

const GENERIC_WORDS = new Set([
  'cafe', 'coffee', 'specialty', 'speciality', 'roasters', 'roastery', 'restaurant', 'bistro',
  'bakery', 'kitchen', 'shop', 'lounge', 'bar', 'grill', 'eatery', 'brunch',
]);
const LOCATION_WORDS = new Set(['dubai', 'uae', 'abu', 'dhabi', 'sharjah']);
const foldText = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

export function queryVariants(subject: string): QueryVariants {
  const normalized = foldText(subject)
    .trim()
    .replace(/^[#@]+/, '')
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  const originalWords = normalized ? normalized.split(' ') : [];
  const withoutLocation = originalWords.filter((word) => !LOCATION_WORDS.has(word));
  const words = withoutLocation.length >= 2 ? withoutLocation : originalWords;
  const core = words.join(' ');
  const generic = words.filter((word) => GENERIC_WORDS.has(word));
  const filteredBrand = words.filter((word) => !GENERIC_WORDS.has(word) && !LOCATION_WORDS.has(word));
  const brand = filteredBrand.length ? filteredBrand : words;
  const coreJoined = words.join('');
  const brandJoined = brand.join('');
  const hasCafeOrCoffee = words.some((word) => word === 'cafe' || word === 'coffee');
  const stems = [...new Set([
    coreJoined,
    brandJoined,
    ...(hasCafeOrCoffee ? [`${brandJoined}coffee`, `${brandJoined}cafe`] : []),
  ].filter(Boolean))];
  const year = new Date().getUTCFullYear();
  return {
    core,
    words,
    key: [...words].sort().join(' '),
    brand,
    generic,
    stems,
    hashtags: [...new Set([
      ...stems.map((stem) => `#${stem}`),
      ...(coreJoined ? [`#${coreJoined}dubai`, `#${coreJoined}${year}`] : []),
    ])],
  };
}

function normalizedSearchText(value: string): string {
  return foldText(value).replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

function phraseSegments(value: string): string[] {
  return foldText(value)
    .split(/[^\p{L}\p{N}\s]+/gu)
    .map(normalizedSearchText)
    .filter(Boolean);
}

function queryPhrases(words: string[]): string[] {
  if (words.length > 3) return [words.join(' ')];
  const result: string[] = [];
  const visit = (remaining: string[], prefix: string[]) => {
    if (!remaining.length) {
      result.push(prefix.join(' '));
      return;
    }
    for (let index = 0; index < remaining.length; index += 1) {
      visit([...remaining.slice(0, index), ...remaining.slice(index + 1)], [...prefix, remaining[index]]);
    }
  };
  visit(words, []);
  return [...new Set(result)];
}

function containsQueryPhrase(value: string, variants: QueryVariants): boolean {
  if (!variants.words.length) return false;
  const phrases = queryPhrases(variants.words);
  const joined = variants.words.join('');
  return phraseSegments(value).some((segment) => {
    const padded = ` ${segment} `;
    return phrases.some((phrase) => padded.includes(` ${phrase} `)) || segment.split(' ').includes(joined);
  });
}

function hashtagValues(record: RecordData): string[] {
  const value = record.hashtags;
  const values = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  return values.flatMap((item) => {
    if (typeof item === 'string') return [foldText(item).trim()];
    if (item && typeof item === 'object') {
      const hashtag = (item as RecordData).name ?? (item as RecordData).hashtag;
      return typeof hashtag === 'string' ? [foldText(hashtag).trim()] : [];
    }
    return [];
  });
}

function basicMatchFields(record: RecordData, variants: QueryVariants): string[] {
  const caption = valueText(record, 'caption', 'description') ?? '';
  const title = valueText(record, 'title') ?? '';
  const hashtags = hashtagValues(record);
  const mentionValues = Array.isArray(record.mentions) ? record.mentions : [];
  const mentions = mentionValues.flatMap((value) => {
    if (typeof value === 'string') return [value];
    if (value && typeof value === 'object') {
      const handle = (value as RecordData).profileHandle;
      return typeof handle === 'string' ? [handle] : [];
    }
    return [];
  });
  const handle = valueText(record, 'profileHandle') ?? '';
  const fields = [
    { name: 'caption', value: caption },
    { name: 'title', value: title },
    { name: 'hashtag', value: hashtags.join(' ') },
    { name: 'mention', value: mentions.join(' ') },
    { name: 'handle', value: handle },
  ];
  const corpus = fields.map(({ value }) => value).filter(Boolean).join(' ');
  const normalizedCorpus = normalizedSearchText(corpus);
  const corpusWords = normalizedCorpus ? normalizedCorpus.split(' ') : [];
  const corpusSegments = fields.flatMap(({ value }) => phraseSegments(value));
  const hasGenericInCorpus = corpusWords.some((word) => GENERIC_WORDS.has(word));
  const brandWholeWord = variants.brand.length > 1
    ? corpusSegments.some((segment) => {
      const segmentWords = segment.split(' ');
      return variants.brand.every((word) => segmentWords.includes(word));
    })
    : variants.brand.length === 1 && corpusWords.includes(variants.brand[0]);
  const prefixTokens = [...hashtags, ...mentions, handle]
    .flatMap((value) => normalizedSearchText(value).split(' '))
    .filter(Boolean);
  const prefixMatch = variants.brand.length === 1 && prefixTokens.some((token) =>
    token.length > variants.brand[0].length && token.startsWith(variants.brand[0]),
  );
  const brandMatch = brandWholeWord || prefixMatch;
  const allowedBrandMatch = brandMatch &&
    (!variants.generic.length || hasGenericInCorpus || prefixMatch);
  const matches: string[] = [];
  if (containsQueryPhrase(corpus, variants)) {
    for (const field of fields) if (containsQueryPhrase(field.value, variants)) matches.push(field.name);
    if (!matches.length) matches.push('caption');
  }
  if (allowedBrandMatch) {
    for (const field of fields) {
      const fieldWords = normalizedSearchText(field.value).split(' ').filter(Boolean);
      const fieldHasBrand = variants.brand.length > 1
        ? variants.brand.some((word) => fieldWords.includes(word))
        : variants.brand.length === 1 && fieldWords.includes(variants.brand[0]);
      const fieldHasPrefix = field.name === 'hashtag' || field.name === 'mention' || field.name === 'handle'
        ? normalizedSearchText(field.value).split(' ').some((token) => token.length > (variants.brand[0]?.length ?? 0) && token.startsWith(variants.brand[0] ?? ''))
        : false;
      if (fieldHasBrand || fieldHasPrefix) matches.push(field.name);
    }
    if (!matches.length) matches.push('caption');
  }
  if (hashtags.some((hashtag) => variants.hashtags.includes(hashtag))) matches.push('hashtag');
  const matchedQueries = Array.isArray(record.matchedQueries)
    ? record.matchedQueries.map((value) => String(value).toLowerCase())
    : typeof record.matchedQueries === 'string'
      ? [record.matchedQueries.toLowerCase()]
      : [];
  if (variants.words.length >= 2 && matchedQueries.includes('spoken')) matches.push('transcript');
  if (variants.words.length >= 2 && matchedQueries.includes('onscreen')) matches.push('onScreenText');
  return [...new Set(matches)];
}

export function isRelevantBasicResult(value: unknown, variants: QueryVariants): boolean {
  return basicMatchFields(asObject(value), variants).length > 0;
}

function originalUrl(record: RecordData, platform: Platform, handle: string, platformId: string): string | null {
  if (platform === 'tiktok') return `https://www.tiktok.com/@${handle}/video/${platformId}`;
  if (platform === 'youtube') return `https://www.youtube.com/watch?v=${platformId}`;
  const existing = valueText(record, 'url', 'permalink', 'originalUrl');
  if (existing && /^https:\/\/(?:www\.)?instagram\.com\//i.test(existing)) return existing;
  const shortcode = valueText(record, 'shortcode', 'shortCode') ??
    (/^[A-Za-z0-9_-]{5,}$/.test(platformId) ? platformId : null);
  return shortcode ? `https://www.instagram.com/p/${shortcode}/` : null;
}

function platformOf(value: unknown): Platform | null {
  if (typeof value !== 'string') return null;
  const normalized = value.toLowerCase();
  if (normalized.includes('tiktok')) return 'tiktok';
  if (normalized.includes('youtube')) return 'youtube';
  if (normalized.includes('instagram')) return 'instagram';
  return null;
}

function normalizeCaption(value: string): string {
  return value.toLowerCase().replace(/https?:\/\/\S+/g, '').replace(/#\w+/g, '').replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim();
}

function normalizeReuploadCaption(value: string): string {
  return value.toLowerCase().replace(/https?:\/\/\S+/g, ' ').replace(/\blink in bio\b/gi, ' ').replace(/\s+/g, ' ').trim();
}

function asExcerpt(sourceId: string, field: TextField, sentence: string): Excerpt {
  let trimmed = sentence.trim();
  if (trimmed.length > 320) {
    const prefix = trimmed.slice(0, 319);
    const boundary = prefix.lastIndexOf(' ');
    trimmed = `${prefix.slice(0, boundary > 0 ? boundary : 319).trimEnd()}…`;
  }
  return { sourceId, field, text: trimmed };
}

function asCodeExcerpt(sourceId: string, field: TextField, value: string, code: string, terms: string | null): Excerpt {
  const trimmed = value.trim();
  if (trimmed.length <= 320) return { sourceId, field, text: trimmed };
  const codeIndex = trimmed.indexOf(code);
  const termsIndex = terms ? trimmed.lastIndexOf(terms) : -1;
  const termsEnd = termsIndex >= 0 ? termsIndex + terms!.length : trimmed.length;
  const protectedEnd = Math.max(codeIndex + code.length, termsEnd);
  if (codeIndex >= 0 && protectedEnd - codeIndex <= 318) {
    const protectedText = trimmed.slice(codeIndex, protectedEnd);
    const contextLength = Math.max(0, 317 - protectedText.length);
    const context = trimmed.slice(Math.max(0, codeIndex - contextLength), codeIndex).trimStart();
    return { sourceId, field, text: `${context ? '…' : ''}${context}${context ? ' ' : ''}${protectedText}…` };
  }
  if (codeIndex >= 0 && terms) {
    const tail = terms.length <= 280 ? terms : terms.slice(-280);
    return { sourceId, field, text: `…${code}…${tail}`.slice(0, 320) };
  }
  const start = Math.max(0, Math.min(codeIndex - 100, trimmed.length - 320));
  const end = Math.min(trimmed.length, start + 320);
  let text = trimmed.slice(start, end);
  if (start > 0) text = `…${text.slice(Math.max(0, text.indexOf(code)))}`;
  return { sourceId, field, text: text.length > 320 ? text.slice(0, 320) : text };
}

function sentences(value: string): string[] {
  return value.split(/(?<=[.!?])\s+|\n+/).map((part) => part.trim()).filter(Boolean);
}

const disclosurePattern = /#ad\b|#sponsored\b|#paidpartnership\b|paid partnership|#gifted\b|\bgifted\b|#collab\b|in collaboration with|PR package|ad\s*\|/i;
const promotionPattern = /\blink in (?:my )?bio\b|\buse my (?:code|link)\b|\bswipe up\b|\bshop now\b|\bbook now\b|\blimited time\b|\boffer\b|\b(?:AED|Dhs?)\s?\d[\d,]*|\b\d[\d,]*\s?(?:AED|dirhams?)\b|\d{1,2}\s?%\s?off\b|\bper person\b|\buntil the end of\b|\bavailable (?:daily|until)\b/i;
const experiencePattern = /\b(?:I|we)\s+(?:tried|tested|used|ordered|went|visited|bought|have been using|been using|had)\b|\bmy (?:skin|hair|order|experience)\b/i;
const negativePattern = /\b(?:but|however|disappointed|overpriced|not worth|waste|bad|worst|scam)\b/i;
const codePattern = /(?:\b(?:code|coupon|promo(?:\s*code)?)\s*(?:is\s*)?(?:\d{1,2}\s?%\s*)?[:\-–]?\s*["“'‘]?([A-Za-z0-9]{4,20})\b|\buse\s+(?:my\s+)?["“'‘]([A-Za-z0-9]{4,20})\b)/gi;
const excludedCodes = new Set(['CODE', 'LINK', 'BIO', 'BELOW', 'HERE', 'THE', 'FOR', 'AND']);
const normalizeMatch = (value: string) => foldText(value).replace(/[^\p{L}\p{N}]/gu, '');
const termsPattern = /\b(?:valid|until|expire|expires|expired|minimum|min\.?|orders? over|ends?)\b/i;
const pricePattern = /\b(?:AED|Dhs?)\s?\d[\d,]*(?:\.\d+)?|\b\d[\d,]*(?:\.\d+)?\s?(?:AED|dirhams?)\b|\b\d{1,2}\s?%\s?off\b/gi;
const monthEndPattern = /\buntil the end of (January|February|March|April|May|June|July|August|September|October|November|December)\b/i;

export function extractCodeMentions(sentence: string, subject: string, previous = '', next = ''): Array<{ code: string; discount: string | null; terms: string | null }> {
  const normalizedSubject = normalizeMatch(subject);
  if (!normalizedSubject || !normalizeMatch(`${previous} ${sentence}`).includes(normalizedSubject)) return [];
  const found: Array<{ code: string; discount: string | null; terms: string | null }> = [];
  codePattern.lastIndex = 0;
  for (const match of sentence.matchAll(codePattern)) {
    const code = match[1] ?? match[2];
    if (!code || (!/\d/.test(code) && code !== code.toUpperCase()) || excludedCodes.has(code.toUpperCase())) continue;
    const discount = sentence.match(/\d{1,2}\s?%\s?(?:off|discount)|(?:AED|Dhs?|dirhams?)\s?\d+(?:\s?off)?|free \w+/i)?.[0] ?? null;
    const terms = [termsPattern.test(sentence) ? sentence : '', termsPattern.test(next) ? next : ''].filter(Boolean).join(' ') || null;
    if (!found.some((item) => item.code.toUpperCase() === code.toUpperCase())) found.push({ code, discount, terms });
  }
  return found;
}

function fieldsOf(record: RecordData): Array<{ field: TextField; value: string }> {
  const fields: Array<{ field: TextField; value: string }> = [];
  const caption = valueText(record, 'caption', 'description');
  const transcript = valueText(record, 'transcript', 'transcriptText');
  const onScreenText = valueText(record, 'onScreenText', 'on_screen_text');
  if (caption) fields.push({ field: 'caption', value: caption });
  if (transcript) fields.push({ field: 'transcript', value: transcript });
  if (onScreenText) fields.push({ field: 'onScreenText', value: onScreenText });
  return fields;
}

function excerptsMatching(
  sourceId: string,
  fields: Array<{ field: TextField; value: string }>,
  subject: string,
  pattern?: RegExp,
): Excerpt[] {
  const matches: Excerpt[] = [];
  for (const { field, value } of fields) {
    for (const sentence of sentences(value)) {
      if ((subject && sentence.toLowerCase().includes(subject.toLowerCase())) || (pattern && pattern.test(sentence))) {
        matches.push(asExcerpt(sourceId, field, sentence));
        if (pattern) pattern.lastIndex = 0;
      }
    }
  }
  return uniqueExcerpts(matches);
}

function uniqueExcerpts(excerpts: Excerpt[]): Excerpt[] {
  const seen = new Set<string>();
  return excerpts.filter((excerpt) => {
    const key = `${excerpt.sourceId}|${excerpt.field}|${excerpt.text}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function sourceFields(source: Source, record: RecordData): Array<{ field: TextField; value: string }> {
  return fieldsOf(record).length ? fieldsOf(record) : source.caption ? [{ field: 'caption', value: source.caption }] : [];
}

function metric(record: RecordData, directKeys: string[], sentiment: RecordData, polarityKeys: string[], confidenceKeys: string[]): { polarity: number | null; confidence: number | null } {
  return {
    polarity: valueNumber(record, ...directKeys) ?? valueNumber(sentiment, ...polarityKeys),
    confidence: valueNumber(record, ...confidenceKeys) ?? valueNumber(sentiment, ...confidenceKeys),
  };
}

function formatDate(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(date);
}

function truncateAtWord(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const prefix = value.slice(0, limit - 1);
  const boundary = prefix.lastIndexOf(' ');
  return `${prefix.slice(0, boundary > 0 ? boundary : limit - 1).trimEnd()}…`;
}

function priceTokens(value: string): string[] {
  pricePattern.lastIndex = 0;
  return [...value.matchAll(pricePattern)].map((match) => match[0]);
}

function monthEnd(monthName: string, publishedAt: string): Date | null {
  const month = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'].indexOf(monthName.toLowerCase());
  const published = new Date(publishedAt);
  if (month < 0 || Number.isNaN(published.getTime())) return null;
  const year = month < published.getUTCMonth() ? published.getUTCFullYear() + 1 : published.getUTCFullYear();
  return new Date(Date.UTC(year, month + 1, 0, 23, 59, 59, 999));
}

function disclosureTokens(excerpts: Excerpt[]): string[] {
  const pattern = /#ad\b|#sponsored\b|#paidpartnership\b|paid partnership|#gifted\b|\bgifted\b|#collab\b|in collaboration with|PR package|ad\s*\|/gi;
  const found: string[] = [];
  for (const excerpt of excerpts) {
    for (const match of excerpt.text.matchAll(pattern)) {
      if (!found.some((token) => token.toLowerCase() === match[0].toLowerCase())) found.push(match[0]);
    }
  }
  return found;
}

function disclosureType(tokens: string[]): 'gifted' | 'a paid partnership' | 'an ad' {
  const all = tokens.join(' ').toLowerCase();
  if (/gifted/.test(all)) return 'gifted';
  if (/paidpartnership|paid partnership/.test(all)) return 'a paid partnership';
  return 'an ad';
}

function buildTakeaways(input: {
  codes: Code[];
  chosen: Array<{ source: Source; record: RecordData }>;
  findings: Finding[];
  codeExcerptSentences: Set<string>;
  subject: string;
  createdAt: string;
}): Takeaway[] {
  const deals: Takeaway[] = [];
  const catches: Takeaway[] = [];
  const notes: Takeaway[] = [];
  const byId = new Map(input.chosen.map((entry) => [entry.source.id, entry]));

  for (const code of input.codes) {
    const firstExcerpt = code.excerpts[0];
    const entry = firstExcerpt ? byId.get(firstExcerpt.sourceId) : undefined;
    if (!entry) continue;
    const { source } = entry;
    const firstSource = byId.get(firstExcerpt.sourceId)!.source;
    const validityText = [code.terms, ...code.excerpts.map(({ text: excerptText }) => excerptText)].filter(Boolean).join(' ');
    const durationMatch = validityText.match(/\bvalid for (\d+) (day|week|month)s?\b/i);
    const monthMatch = validityText.match(monthEndPattern);
    const validity = durationMatch?.[0] ?? monthMatch?.[0] ?? null;
    deals.push({
      id: `code-${code.code}`,
      tone: 'deal',
      kicker: `Code as posted · ${formatDate(firstSource.publishedAt)}`,
      headline: `${code.code}: ${code.discount ?? 'saving not stated'}`,
      detail: `${code.terms ? `Terms stated: ${code.terms}` : 'No end date or minimum spend stated.'} From @${source.creatorHandle} on ${source.platform === 'tiktok' ? 'TikTok' : source.platform === 'youtube' ? 'YouTube' : 'Instagram'}.`,
      code: code.code,
      highlight: [code.code, code.discount, validity].filter((value): value is string => Boolean(value)),
      excerpts: code.excerpts,
    });

    if (durationMatch) {
      const publishedAt = new Date(firstSource.publishedAt);
      const createdAt = new Date(input.createdAt);
      if (!Number.isNaN(publishedAt.getTime()) && !Number.isNaN(createdAt.getTime())) {
        const end = new Date(publishedAt);
        const amount = Number(durationMatch[1]);
        if (durationMatch[2].toLowerCase() === 'day') end.setUTCDate(end.getUTCDate() + amount);
        else if (durationMatch[2].toLowerCase() === 'week') end.setUTCDate(end.getUTCDate() + amount * 7);
        else end.setUTCMonth(end.getUTCMonth() + amount);
        if (end.getTime() < createdAt.getTime()) {
          catches.push({
            id: `window-${code.code}`,
            tone: 'catch',
            kicker: 'The catch',
            headline: `${code.code}’s stated window has passed`,
            detail: `Posted ${formatDate(firstSource.publishedAt)}, stated ${durationMatch[0]}. Whether it still works is unknown.`,
            code: null,
            highlight: [durationMatch[0]],
            excerpts: code.excerpts,
          });
        }
      }
    }

    if (monthMatch) {
      const end = monthEnd(monthMatch[1], firstSource.publishedAt);
      if (end && end.getTime() < new Date(input.createdAt).getTime()) {
        const matchingExcerpt = code.excerpts.find((excerpt) => monthEndPattern.test(excerpt.text)) ?? firstExcerpt;
        catches.push({
          id: `window-offer-${firstSource.id}`,
          tone: 'catch',
          kicker: 'The catch',
          headline: 'Stated end date has passed',
          detail: `Posted ${formatDate(firstSource.publishedAt)}, stated until the end of ${monthMatch[1]}. Whether it still works is unknown.`,
          code: null,
          highlight: [monthMatch[0]],
          excerpts: [matchingExcerpt],
        });
      }
    }
  }

  let offersAdded = 0;
  for (const { source, record } of input.chosen) {
    if (offersAdded >= 3) break;
    const fields = sourceFields(source, record).filter(({ field }) => field === 'caption' || field === 'onScreenText');
    const priceSentences: Array<{ field: TextField; sentence: string }> = [];
    const conditions: Array<{ field: TextField; sentence: string }> = [];
    for (const { field, value } of fields) {
      for (const sentence of sentences(value)) {
        if (input.codeExcerptSentences.has(`${source.id}|${field}|${sentence}`)) continue;
        if (priceTokens(sentence).length) priceSentences.push({ field, sentence });
        if (/\b(?:until|available|every (?:day|mon|tue|wed|thu|fri|sat|sun)|valid)\b/i.test(sentence)) conditions.push({ field, sentence });
      }
    }
    if (!priceSentences.length) continue;

    const headline = truncateAtWord(priceSentences[0].sentence.replace(/^[^\p{L}\p{N}]+/u, '').trim(), 90);
    const rest = truncateAtWord(priceSentences.slice(1).map(({ sentence }) => sentence).join(' · '), 160);
    const offerExcerpts = uniqueExcerpts([...priceSentences, ...conditions].map(({ field, sentence }) => asExcerpt(source.id, field, sentence)));
    const tokens = [...new Set(priceSentences.flatMap(({ sentence }) => priceTokens(sentence)))];
    deals.push({
      id: `offer-${source.id}`,
      tone: 'deal',
      kicker: `Offer as posted · ${formatDate(source.publishedAt)}`,
      headline,
      detail: `${rest ? `${rest} ` : ''}From @${source.creatorHandle}.`,
      code: null,
      highlight: tokens,
      excerpts: offerExcerpts,
    });
    offersAdded += 1;

    const endSentence = fields
      .flatMap(({ field, value }) => sentences(value).map((sentence) => ({ field, sentence })))
      .find(({ sentence }) => monthEndPattern.test(sentence));
    if (endSentence) {
      const match = endSentence.sentence.match(monthEndPattern);
      const end = match ? monthEnd(match[1], source.publishedAt) : null;
      if (match && end && end.getTime() < new Date(input.createdAt).getTime()) {
        catches.push({
          id: `window-offer-${source.id}`,
          tone: 'catch',
          kicker: 'The catch',
          headline: 'Stated end date has passed',
          detail: `Posted ${formatDate(source.publishedAt)}, stated until the end of ${match[1]}. Whether the offer still works is unknown.`,
          code: null,
          highlight: [match[0]],
          excerpts: [asExcerpt(source.id, endSentence.field, endSentence.sentence)],
        });
      }
    }
  }

  const sponsorship = input.findings.find(({ kind }) => kind === 'sponsorship');
  if (sponsorship) {
    const bySource = new Map<string, Excerpt[]>();
    for (const excerpt of sponsorship.excerpts) bySource.set(excerpt.sourceId, [...(bySource.get(excerpt.sourceId) ?? []), excerpt]);
    for (const [sourceId, excerpts] of bySource) {
      if (notes.length >= 3) break;
      const entry = byId.get(sourceId);
      if (!entry) continue;
      const { source } = entry;
      const tokens = disclosureTokens(excerpts);
      const label = disclosureType(tokens);
      const subjectNormalized = normalizeMatch(input.subject);
      const namesSubject = Boolean(subjectNormalized && excerpts.some(({ text: value }) => normalizeMatch(value).includes(subjectNormalized)));
      const tagged = [...new Set(excerpts.flatMap(({ text: value }) => value.match(/@[A-Za-z0-9._]+/g) ?? [])
        .filter((handle) => handle.slice(1).toLowerCase() !== source.creatorHandle.toLowerCase()))];
      let detail = namesSubject
        ? `The label sits next to ${input.subject} in the caption.`
        : input.subject
          ? `The label covers the post. The caption doesn't say ${input.subject} paid for it.`
          : 'The label covers the post.';
      if (tagged.length) detail += ` Brands tagged in that line: ${tagged.join(', ')}.`;
      notes.push({
        id: `disclosed-${sourceId}`,
        tone: 'note',
        kicker: 'Disclosure',
        headline: `@${source.creatorHandle} marked this post as ${label}`,
        detail,
        code: null,
        highlight: tokens,
        excerpts,
      });
    }
  }

  const conflict = input.findings.find(({ kind }) => kind === 'conflict');
  if (conflict) {
    catches.push({
      id: 'conflict',
      tone: 'catch',
      kicker: 'Mixed reactions',
      headline: conflict.label,
      detail: null,
      code: null,
      highlight: [],
      excerpts: conflict.excerpts,
    });
  }

  const takeaways = [...deals, ...catches, ...notes].slice(0, 6);
  if (!takeaways.length) {
    takeaways.push({
      id: 'none',
      tone: 'note',
      kicker: 'Nothing to grab',
      headline: 'No codes, prices or offers in these videos',
      detail: `${input.chosen.length} video${input.chosen.length === 1 ? '' : 's'} mention ${input.subject}, but none state a code, price or offer.`,
      code: null,
      highlight: [],
      excerpts: [],
    });
  }
  return takeaways;
}

export function buildReceipt(input: {
  id: string;
  query: string;
  subject: string;
  mode: 'saved' | 'live';
  results: unknown[];
  basicResults?: unknown[];
  includeSourceIds?: string[];
  totalMatches: number;
  creditsSpent: number;
  createdAt?: string;
}): Receipt {
  const sources: Source[] = [];
  const internal: Array<{ source: Source; record: RecordData; profileKey: string; audioKey: string | null; duration: number | null; isDetail: boolean; curatedIncluded: boolean }> = [];
  const createdAt = input.createdAt ?? new Date().toISOString();
  const subjectless = !normalizeMatch(input.subject) || /^(?:https?:\/\/|www\.)/i.test(input.subject);
  const subject = subjectless ? '' : input.subject;
  const normalizedSubject = normalizeMatch(subject);
  const variants = queryVariants(subject);
  const includeSourceIds = new Set(input.includeSourceIds ?? []);
  let incompleteExcluded = 0;
  let relevanceExcluded = 0;

  type MergedRow = { item: unknown; isDetail: boolean; basicItem?: unknown };
  const keyed = new Map<string, MergedRow>();
  const unkeyed: MergedRow[] = [];
  const mergeRows = (rows: unknown[], isDetail: boolean) => {
    for (const item of rows) {
      const record = flattenMedia(asObject(item));
      const platform = platformOf(first(record, 'platform', 'platformName'));
      const platformId = valueText(record, 'platformId');
      if (!platform || !platformId) {
        unkeyed.push({ item, isDetail });
        continue;
      }
      const key = `${platform}|${platformId}`;
      const existing = keyed.get(key);
      if (isDetail) {
        keyed.set(key, { item, isDetail, basicItem: existing?.basicItem ?? (existing && !existing.isDetail ? existing.item : undefined) });
      } else if (!existing) {
        keyed.set(key, { item, isDetail });
      }
    }
  };
  mergeRows(input.basicResults ?? [], false);
  mergeRows(input.results, true);
  const mergedRows = [...unkeyed, ...keyed.values()];

  for (const { item, isDetail, basicItem } of mergedRows) {
    const record = flattenMedia(asObject(item));
    const handle = valueText(record, 'profileHandle', 'creatorHandle', 'username');
    const platform = platformOf(first(record, 'platform', 'platformName'));
    const views = valueNumber(record, 'viewsCount', 'views');
    const publishedAt = valueText(record, 'publishedAt', 'createdAt');
    const platformId = valueText(record, 'platformId', 'id');
    const url = handle && platform && platformId ? originalUrl(record, platform, handle, platformId) : null;
    if (!handle || !platform || views === null || !publishedAt || !platformId || !url) {
      incompleteExcluded += 1;
      continue;
    }
    const relevanceRecord = basicItem ? flattenMedia(asObject(basicItem)) : record;
    const sourceId = valueText(record, 'id', 'contentId') ?? platformId;
    const basicSourceId = basicItem
      ? valueText(flattenMedia(asObject(basicItem)), 'id', 'contentId', 'platformId')
      : null;
    const curatedIncluded = includeSourceIds.has(sourceId) || (basicSourceId !== null && includeSourceIds.has(basicSourceId));
    const relevance = isDetail && !basicItem ? [] : basicMatchFields(relevanceRecord, variants);
    if (!isDetail && !relevance.length && !curatedIncluded) {
      relevanceExcluded += 1;
      continue;
    }

    const profile = asObject(first(record, 'profile', 'creator'));
    const id = sourceId;
    const caption = valueText(record, 'caption', 'description');
    const thumbnailUrl = valueText(record, 'thumbnailMediaUrl', 'thumbnailUrl');
    const source: Source = {
      id,
      platform,
      creatorHandle: handle,
      creatorName: valueText(record, 'profileDisplayName', 'profileName', 'creatorName') ?? valueText(profile, 'name', 'displayName'),
      creatorFollowers: valueNumber(record, 'profileFollowersCount', 'creatorFollowers', 'followersCount') ?? valueNumber(profile, 'followersCount', 'followers'),
      views,
      likes: valueNumber(record, 'likesCount', 'likes'),
      comments: valueNumber(record, 'commentsCount', 'comments'),
      publishedAt,
      url,
      thumbnailUrl,
      caption,
      disclosed: false,
      matchedOn: [],
      mention: null,
    };
    const creatorId = valueText(record, 'profileId', 'creatorId') ?? handle.toLowerCase();
    const sourceFieldsList = fieldsOf(record);
    if (normalizedSubject) {
      source.matchedOn = sourceFieldsList
        .filter(({ value }) => normalizeMatch(value).includes(normalizedSubject))
        .map(({ field }) => field);
      for (const field of ['caption', 'onScreenText', 'transcript'] as const) {
        const found = sourceFieldsList.find(({ field: candidate }) => candidate === field)?.value;
        if (!found) continue;
        const mentionSentence = sentences(found).find((sentence) => normalizeMatch(sentence).includes(normalizedSubject));
        if (mentionSentence) {
          source.mention = asExcerpt(id, field, mentionSentence);
          break;
        }
      }
    }
    if (relevance.length) source.matchedOn = [...new Set([...source.matchedOn, ...relevance])];
    internal.push({
      source,
      record,
      profileKey: creatorId,
      audioKey: valueText(record, 'audioPlatformId', 'musicId', 'soundId'),
      duration: valueNumber(record, 'duration', 'durationSeconds', 'mediaDuration'),
      isDetail,
      curatedIncluded,
    });
  }

  const unnamed = subjectless ? 0 : internal.filter((entry) =>
    entry.isDetail && entry.source.matchedOn.length === 0 && !entry.curatedIncluded,
  ).length;
  const named = subjectless ? internal : internal.filter((entry) =>
    !entry.isDetail || entry.source.matchedOn.length > 0 || entry.curatedIncluded,
  );
  const chosen: typeof internal = [];
  const seenCaptions = new Set<string>();
  const seenAudio = new Set<string>();
  const seenCreatorPrefixes = new Set<string>();
  const ordered = [...named].sort((a, b) => b.source.views - a.source.views);
  for (const entry of ordered) {
    const normalized = entry.source.caption ? normalizeCaption(entry.source.caption) : '';
    const captionKey = normalized.length >= 20 ? normalized : null;
    const audioKey = entry.audioKey && entry.duration !== null ? `${entry.audioKey}|${entry.duration}` : null;
    const prefix = entry.source.caption ? normalizeReuploadCaption(entry.source.caption).slice(0, 80) : '';
    const creatorPrefix = prefix ? `${entry.source.creatorHandle.toLowerCase()}|${prefix}` : null;
    if ((captionKey && seenCaptions.has(captionKey)) || (audioKey && seenAudio.has(audioKey)) ||
      (creatorPrefix && seenCreatorPrefixes.has(creatorPrefix))) continue;
    if (captionKey) seenCaptions.add(captionKey);
    if (audioKey) seenAudio.add(audioKey);
    if (creatorPrefix) seenCreatorPrefixes.add(creatorPrefix);
    chosen.push(entry);
  }
  const removed = named.length - chosen.length;
  sources.push(...chosen.map(({ source }) => source));
  sources.sort((a, b) => (Date.parse(b.publishedAt) || 0) - (Date.parse(a.publishedAt) || 0));

  const codesByName = new Map<string, Code>();
  const codeExcerptSentences = new Set<string>();
  const findings: Finding[] = [];
  const sponsorship: Excerpt[] = [];
  const promotion: Excerpt[] = [];
  const experience: Excerpt[] = [];
  const negativeSources: Array<{ source: Source; record: RecordData }> = [];
  let hasPositiveSentiment = false;

  for (const { source, record } of chosen) {
    const fields = sourceFields(source, record);
    const writtenFields = fields.filter(({ field }) => field !== 'transcript');
    const disclosures = excerptsMatching(source.id, writtenFields, '', disclosurePattern);
    if (disclosures.length) {
      source.disclosed = true;
      sponsorship.push(...disclosures);
    }
    promotion.push(...excerptsMatching(source.id, writtenFields, '', promotionPattern));
    const captionMentionsSubject = Boolean(normalizedSubject && source.caption && normalizeMatch(source.caption).includes(normalizedSubject));
    for (const { field, value } of fields) {
      if (field !== 'caption' && field !== 'transcript') continue;
      for (const sentence of sentences(value)) {
        const sentenceMentionsSubject = Boolean(normalizedSubject && normalizeMatch(sentence).includes(normalizedSubject));
        const canUseCaptionContext = captionMentionsSubject;
        if (experiencePattern.test(sentence) && (sentenceMentionsSubject || canUseCaptionContext)) {
          experience.push(asExcerpt(source.id, field, sentence));
        }
      }
    }

    for (const { field, value } of fields) {
      const list = sentences(value);
      list.forEach((sentence, index) => {
        const previous = index > 0 && !normalizeMatch(sentence).includes(normalizedSubject) ? list[index - 1] : '';
        const next = list[index + 1] && termsPattern.test(list[index + 1]) ? list[index + 1] : '';
        for (const mention of extractCodeMentions(sentence, subject, previous, next)) {
          const code = mention.code;
          const excerptText = [previous, sentence, next].filter(Boolean).join(' ');
          const excerpt = asCodeExcerpt(source.id, field, excerptText, code, mention.terms);
          for (const excerptSentence of [previous, sentence, next]) {
            if (excerptSentence && excerpt.text.includes(excerptSentence)) {
              codeExcerptSentences.add(`${source.id}|${field}|${excerptSentence}`);
            }
          }
          const existing = codesByName.get(code.toUpperCase());
          if (existing) {
            existing.excerpts = uniqueExcerpts([...existing.excerpts, excerpt]);
            existing.discount ??= mention.discount;
            existing.terms ??= mention.terms;
          } else {
            codesByName.set(code.toUpperCase(), { code, discount: mention.discount, terms: mention.terms, excerpts: [excerpt] });
          }
        }
      });
    }

    const transcriptSentiment = asObject(first(record, 'transcriptSentiment', 'transcriptSentimentAnalysis'));
    const commentsSentiment = asObject(first(record, 'commentsGlobalSentiment', 'commentsSentiment'));
    const transcript = metric(record, ['transcriptSentimentPolarity'], transcriptSentiment, ['polarity', 'sentimentPolarity'], ['transcriptSentimentPolarityConfidence', 'transcriptSentimentConfidence', 'confidence']);
    const comments = metric(record, ['commentsGlobalSentimentPolarity'], commentsSentiment, ['polarity', 'sentimentPolarity'], ['commentsGlobalSentimentPolarityConfidence', 'commentsGlobalSentimentConfidence', 'confidence']);
    const isNegative = (transcript.polarity !== null && transcript.polarity <= -0.3 && (transcript.confidence ?? 0) >= 0.7) ||
      (comments.polarity !== null && comments.polarity <= -0.3 && (comments.confidence ?? 0) >= 0.7);
    const isPositive = (transcript.polarity !== null && transcript.polarity >= 0.3 && (transcript.confidence ?? 0) >= 0.7) ||
      (comments.polarity !== null && comments.polarity >= 0.3 && (comments.confidence ?? 0) >= 0.7);
    if (isNegative) negativeSources.push({ source, record });
    if (isPositive) hasPositiveSentiment = true;
  }

  if (sponsorship.length) findings.push({ id: 'sponsorship', kind: 'sponsorship', label: 'Marked as ad, gifted or partnership (post-level)', excerpts: uniqueExcerpts(sponsorship) });
  const codes = [...codesByName.values()];
  if (codes.length) {
    const codeExcerpts = codes.flatMap((code) => code.excerpts);
    promotion.push(...codeExcerpts);
  }
  if (promotion.length) findings.push({ id: 'promotion', kind: 'promotion', label: 'Selling something', excerpts: uniqueExcerpts(promotion) });
  if (experience.length) findings.push({ id: 'experience', kind: 'experience', label: 'Said they tried it', excerpts: uniqueExcerpts(experience) });
  if (negativeSources.length && hasPositiveSentiment) {
    const conflict: Excerpt[] = [];
    for (const { source, record } of negativeSources) {
      for (const { field, value } of sourceFields(source, record)) {
        if (field !== 'transcript') continue;
        for (const sentence of sentences(value)) {
          if (normalizeMatch(sentence).includes(normalizeMatch(input.subject)) || negativePattern.test(sentence)) {
            conflict.push(asExcerpt(source.id, field, sentence));
          }
        }
      }
    }
    findings.push({ id: 'conflict', kind: 'conflict', label: 'Not everyone agrees', excerpts: uniqueExcerpts(conflict) });
  }

  const missing: string[] = [];
  if (unnamed) missing.push(`${unnamed} indexed video${unnamed > 1 ? 's' : ''} left off: "${input.subject}" is not in the caption, speech or on-screen text we can quote`);
  for (const code of codes) if (!code.terms) missing.push(`No terms stated for code ${code.code}`);

  // One person posting on two platforms is one creator.
  const creators = new Set(chosen.map(({ source }) => source.creatorHandle.toLowerCase()));
  const platforms = [...new Set(chosen.map(({ source }) => source.platform))];
  const takeaways = buildTakeaways({
    codes,
    chosen: chosen.map(({ source, record }) => ({ source, record })),
    findings,
    codeExcerptSentences,
    subject,
    createdAt,
  });
  return {
    id: input.id,
    query: input.query,
    subject: input.subject,
    mode: input.mode,
    createdAt,
    counts: {
      sources: sources.length,
      creators: creators.size,
      platforms,
      reuploadsRemoved: removed,
      incompleteExcluded,
      totalMatches: input.totalMatches,
      quoted: chosen.filter(({ isDetail, record }) =>
        isDetail && ['transcript', 'transcriptText', 'onScreenText', 'on_screen_text'].some((field) => valueText(record, field)),
      ).length,
      relevanceExcluded,
    },
    sources,
    codes,
    findings,
    missing,
    creditsSpent: input.creditsSpent,
    takeaways,
    teaser: null,
    curated: false,
  };
}
