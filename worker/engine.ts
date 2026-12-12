import type { Code, Excerpt, Finding, Platform, Receipt, Source } from '../shared/types';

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

function asExcerpt(sourceId: string, field: TextField, sentence: string): Excerpt {
  let trimmed = sentence.trim();
  if (trimmed.length > 220) {
    const prefix = trimmed.slice(0, 219);
    const boundary = prefix.lastIndexOf(' ');
    trimmed = `${prefix.slice(0, boundary > 0 ? boundary : 219).trimEnd()}…`;
  }
  return { sourceId, field, text: trimmed };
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
const normalizeMatch = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');

export function extractCodeMentions(sentence: string, subject: string, previous = ''): Array<{ code: string; discount: string | null; terms: string | null }> {
  if (!normalizeMatch(`${previous} ${sentence}`).includes(normalizeMatch(subject))) return [];
  const found: Array<{ code: string; discount: string | null; terms: string | null }> = [];
  codePattern.lastIndex = 0;
  for (const match of sentence.matchAll(codePattern)) {
    const code = match[1] ?? match[2];
    if (!code || (!/\d/.test(code) && code !== code.toUpperCase()) || excludedCodes.has(code.toUpperCase())) continue;
    const discount = sentence.match(/\d{1,2}\s?%\s?(?:off|discount)|(?:AED|Dhs?|dirhams?)\s?\d+(?:\s?off)?|free \w+/i)?.[0] ?? null;
    const terms = /\b(?:valid|until|expires|min(?:imum)?|orders? over|first order|new customers|T&C)\b/i.test(sentence) ? sentence : null;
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

export function buildReceipt(input: {
  id: string;
  query: string;
  subject: string;
  mode: 'saved' | 'live';
  results: unknown[];
  totalMatches: number;
  creditsSpent: number;
  createdAt?: string;
}): Receipt {
  const sources: Source[] = [];
  const internal: Array<{ source: Source; record: RecordData; profileKey: string; audioKey: string | null; duration: number | null }> = [];
  let incompleteExcluded = 0;

  for (const item of input.results) {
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

    const profile = asObject(first(record, 'profile', 'creator'));
    const id = valueText(record, 'id', 'contentId') ?? platformId;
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
    };
    const creatorId = valueText(record, 'profileId', 'creatorId') ?? handle.toLowerCase();
    const normalizedSubject = input.subject.toLowerCase();
    source.matchedOn = fieldsOf(record)
      .filter(({ value }) => normalizeMatch(value).includes(normalizeMatch(normalizedSubject)))
      .map(({ field }) => field);
    internal.push({
      source,
      record,
      profileKey: creatorId,
      audioKey: valueText(record, 'audioPlatformId', 'musicId', 'soundId'),
      duration: valueNumber(record, 'duration', 'durationSeconds', 'mediaDuration'),
    });
  }

  const unnamed = internal.filter((entry) => entry.source.matchedOn.length === 0).length;
  const named = internal.filter((entry) => entry.source.matchedOn.length > 0);
  const chosen: typeof internal = [];
  const seenCaptions = new Set<string>();
  const seenAudio = new Set<string>();
  const ordered = [...named].sort((a, b) => b.source.views - a.source.views);
  for (const entry of ordered) {
    const normalized = entry.source.caption ? normalizeCaption(entry.source.caption) : '';
    const captionKey = normalized.length >= 20 ? normalized : null;
    const audioKey = entry.audioKey && entry.duration !== null ? `${entry.audioKey}|${entry.duration}` : null;
    if ((captionKey && seenCaptions.has(captionKey)) || (audioKey && seenAudio.has(audioKey))) continue;
    if (captionKey) seenCaptions.add(captionKey);
    if (audioKey) seenAudio.add(audioKey);
    chosen.push(entry);
  }
  const removed = named.length - chosen.length;
  sources.push(...chosen.map(({ source }) => source));

  const codesByName = new Map<string, Code>();
  const findings: Finding[] = [];
  const sponsorship: Excerpt[] = [];
  const promotion: Excerpt[] = [];
  const experience: Excerpt[] = [];
  const negativeSources: Array<{ source: Source; record: RecordData }> = [];
  let hasPositiveSentiment = false;
  let sentimentRated = 0;

  for (const { source, record } of chosen) {
    const fields = sourceFields(source, record);
    const writtenFields = fields.filter(({ field }) => field !== 'transcript');
    const disclosures = excerptsMatching(source.id, writtenFields, '', disclosurePattern);
    if (disclosures.length) {
      source.disclosed = true;
      sponsorship.push(...disclosures);
    }
    promotion.push(...excerptsMatching(source.id, writtenFields, '', promotionPattern));
    const captionMentionsSubject = Boolean(source.caption && normalizeMatch(source.caption).includes(normalizeMatch(input.subject)));
    for (const { field, value } of fields) {
      if (field !== 'caption' && field !== 'transcript') continue;
      for (const sentence of sentences(value)) {
        const sentenceMentionsSubject = normalizeMatch(sentence).includes(normalizeMatch(input.subject));
        const canUseCaptionContext = field === 'caption' && captionMentionsSubject;
        if (experiencePattern.test(sentence) && (sentenceMentionsSubject || canUseCaptionContext)) {
          experience.push(asExcerpt(source.id, field, sentence));
        }
      }
    }

    for (const { field, value } of fields) {
      const list = sentences(value);
      list.forEach((sentence, index) => {
        const previous = index > 0 && !normalizeMatch(sentence).includes(normalizeMatch(input.subject)) ? list[index - 1] : '';
        for (const mention of extractCodeMentions(sentence, input.subject, previous)) {
          const code = mention.code;
          const excerpt = asExcerpt(source.id, field, previous ? `${previous} ${sentence}` : sentence);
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
    if ((transcript.polarity !== null && (transcript.confidence ?? 0) >= 0.7) || (comments.polarity !== null && (comments.confidence ?? 0) >= 0.7)) sentimentRated += 1;
    if (isNegative) negativeSources.push({ source, record });
    if (isPositive) hasPositiveSentiment = true;
  }

  if (sponsorship.length) findings.push({ id: 'sponsorship', kind: 'sponsorship', label: 'Disclosed as paid or gifted', excerpts: uniqueExcerpts(sponsorship) });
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

  const promotionalSources = new Set([...sponsorship, ...promotion].map((excerpt) => excerpt.sourceId));
  const missing: string[] = [];
  if (unnamed) missing.push(`${unnamed} indexed video${unnamed > 1 ? 's' : ''} left off: "${input.subject}" is not in the caption, speech or on-screen text we can quote`);
  if (promotionalSources.size) {
    const undisclosed = sources.filter((source) => promotionalSources.has(source.id) && !source.disclosed).length;
    if (undisclosed) missing.push(`No paid-partnership disclosure on ${undisclosed} of ${promotionalSources.size} promotional posts`);
  }
  for (const code of codes) if (!code.terms) missing.push(`No terms stated for code ${code.code}`);
  if (!experience.length) missing.push('No first-hand experience found');
  if (!negativeSources.length) {
    missing.push(sentimentRated
      ? `No negative reaction detected in the ${sentimentRated} of ${sources.length} videos with sentiment data`
      : 'No sentiment data available for these videos, so complaints could not be checked');
  }

  const creators = new Set(chosen.map(({ profileKey }) => profileKey));
  const platforms = [...new Set(sources.map(({ platform }) => platform))];
  return {
    id: input.id,
    query: input.query,
    subject: input.subject,
    mode: input.mode,
    createdAt: input.createdAt ?? new Date().toISOString(),
    counts: {
      sources: sources.length,
      creators: creators.size,
      platforms,
      reuploadsRemoved: removed,
      incompleteExcluded,
      totalMatches: input.totalMatches,
    },
    sources,
    codes,
    findings,
    missing,
    creditsSpent: input.creditsSpent,
  };
}
