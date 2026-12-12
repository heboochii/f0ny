export type Platform = 'instagram'|'tiktok'|'youtube';
export type Excerpt = { sourceId: string; field: 'caption'|'transcript'|'onScreenText'; text: string };
export type Source = { id: string; platform: Platform; creatorHandle: string; creatorName: string|null; creatorFollowers: number|null; views: number; likes: number|null; comments: number|null; publishedAt: string; url: string; thumbnailUrl: string|null; caption: string|null; disclosed: boolean; matchedOn: string[] };
export type Code = { code: string; discount: string|null; terms: string|null; excerpts: Excerpt[] };
export type FindingKind = 'promotion'|'sponsorship'|'experience'|'conflict';
export type Finding = { id: string; kind: FindingKind; label: string; excerpts: Excerpt[] };
export type Receipt = { id: string; query: string; subject: string; mode: 'saved'|'live'; createdAt: string; counts: { sources: number; creators: number; platforms: Platform[]; reuploadsRemoved: number; incompleteExcluded: number; totalMatches: number }; sources: Source[]; codes: Code[]; findings: Finding[]; missing: string[]; creditsSpent: number };
export type CheckResponse = { status:'ok'; receipt: Receipt; creditsSpent:number } | { status:'locked'; saved:{id:string;subject:string}[] } | { status:'no_match'|'unsupported_url'|'need_subject'|'budget_exhausted'|'rate_limited'|'error'; message:string };
