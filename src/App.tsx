import { useCallback, useEffect, useRef, useState } from 'react';
import type { Excerpt, Receipt, Source, Takeaway } from '../shared/types';
import { fetchCases, fetchReceipt, postCheck } from './api';
import { FIELD, PLATFORM, fmtDate, fmtStamp, fmtViews } from './format';

type Drill = { kicker: string; title: string; detail?: string | null; code?: string | null; excerpts: Excerpt[]; sourceIds: string[]; highlight: string[] };
type Slip = { title: string; body: string; examples?: boolean; links?: { id: string; subject: string }[] };
type R = Receipt & { updated?: { id: string; subject: string; question?: string } | null };
type S = Source & { label?: string | null };

// Plain consumer questions for saved examples whose stored query is just a name.
const EXAMPLE_Q: Record<string, string> = {
  centrepoint: 'Which Centrepoint codes are creators sharing?',
  'dusit-thani-dubai': 'What do Dusit Thani’s brunch and breakfast cost?',
  yesstyle: 'Is the YesStyle creator code still valid?',
};
const questionOf = (c: Receipt) => (/\?\s*$/.test(c.query) ? c.query : EXAMPLE_Q[c.id] ?? `What are creators saying about ${c.subject}?`);
const ORDER = ['beach-canteen', 'yesstyle', 'dusit-thani-dubai', 'centrepoint'];
const byOrder = (a: Receipt, b: Receipt) => (ORDER.indexOf(a.id) + 1 || 99) - (ORDER.indexOf(b.id) + 1 || 99);
const HOME_TITLE = 'f0ny. — Check a place, product or offer before you spend';

const SLIP: Record<string, { title: string; body?: string }> = {
  no_match: { title: 'No videos matched.' },
  unsupported_url: { title: 'We can’t read that link.' },
  need_subject: { title: 'Add a name.' },
  error: { title: 'The search didn’t finish.', body: 'Try again in a moment.' },
};

function receiptPath(id: string) {
  return `/r/${encodeURIComponent(id)}`;
}
function idFromPath(): string | null {
  const m = location.pathname.match(/^\/r\/([^/]+)\/?$/);
  return m ? decodeURIComponent(m[1]) : null;
}
const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const norm = (s: string) => fold(s).replace(/[^\p{L}\p{N}]+/gu, '');
const squash = (v: string) => fold(v).replace(/[^\p{L}\p{N}]/gu, '');
// Receipts stored before `mention` existed: find the caption sentence that names the subject.
function mentionOf(s: Source, subject = ''): Excerpt | null {
  const stored = (s as Source & { mention?: Excerpt | null }).mention;
  if (stored !== undefined) return stored;
  const key = squash(subject);
  if (!key || !s.caption) return null;
  const hit = s.caption.split(/(?<=[.!?])\s+|\n+/).find((x) => squash(x).includes(key));
  return hit ? { sourceId: s.id, field: 'caption', text: hit.trim().slice(0, 320) } : null;
}
const uniqSources = (ex: Excerpt[]) => Array.from(new Set(ex.map((e) => e.sourceId)));
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const creatorCount = (r: Receipt) => new Set(r.sources.map((s) => s.creatorHandle.toLowerCase())).size;
function leadSource(c: Receipt): Source | null {
  const t = takeawaysOf(c);
  const lead = t.find((x) => x.tone === 'deal') ?? t[0];
  const ids = lead ? uniqSources(lead.excerpts) : [];
  return c.sources.find((x) => ids.includes(x.id) && x.thumbnailUrl) ?? c.sources.find((x) => x.thumbnailUrl) ?? c.sources[0] ?? null;
}

// Older live receipts were stored before takeaways existed; derive the same kind of lines from their codes and disclosures.
function takeawaysOf(r: Receipt): Takeaway[] {
  if (Array.isArray(r.takeaways) && r.takeaways.length) return r.takeaways;
  const out: Takeaway[] = r.codes.map((c) => ({
    id: `code-${c.code}`,
    tone: 'deal',
    kicker: 'Code as posted',
    headline: `${c.code}: ${c.discount ?? 'saving not stated'}`,
    detail: c.terms ? `Terms stated: ${c.terms}` : 'No end date or minimum spend stated.',
    code: c.code,
    highlight: [c.code, c.discount ?? ''],
    excerpts: c.excerpts,
  }));
  for (const f of r.findings.filter((x) => x.kind === 'sponsorship')) {
    for (const sid of uniqSources(f.excerpts)) {
      const s = r.sources.find((x) => x.id === sid);
      if (!s) continue;
      out.push({
        id: `disclosed-${sid}`,
        tone: 'note',
        kicker: 'Disclosure',
        headline: `@${s.creatorHandle} marked this post as an ad`,
        detail: `The label covers the post. The caption doesn’t say ${r.subject} paid for it.`,
        code: null,
        highlight: ['#ad', 'ad', 'gifted', 'partnership', 'sponsored'],
        excerpts: f.excerpts.filter((e) => e.sourceId === sid),
      });
    }
  }
  if (!out.length) {
    out.push({ id: 'none', tone: 'note', kicker: 'Nothing to grab', headline: 'No codes, prices or offers in these videos', detail: `${plural(r.sources.length, 'video')} mention ${r.subject}, but none state a code, price or offer.`, code: null, highlight: [], excerpts: [] });
  }
  return out;
}

export default function App() {
  const [cases, setCases] = useState<R[]>([]);
  const [casesErr, setCasesErr] = useState('');
  const [q, setQ] = useState('');
  const [searchingFor, setSearchingFor] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<R | null>(null);
  const [printKey, setPrintKey] = useState(0);
  const [slip, setSlip] = useState<Slip | null>(null);
  const [note, setNote] = useState('');
  const [drill, setDrill] = useState<Drill | null>(null);
  const [guide, setGuide] = useState(false);
  const resultRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const firstLoad = useRef(true);
  const requestIdRef = useRef(0);
  const pendingRef = useRef<{ id: number; key: string; controller: AbortController; timer: number } | null>(null);

  const stopPendingSearch = useCallback(() => {
    const pending = pendingRef.current;
    if (!pending) return;
    pendingRef.current = null;
    clearTimeout(pending.timer);
    pending.controller.abort();
    requestIdRef.current += 1;
    setSearchingFor(null);
  }, []);

  const show = useCallback((r: R, push: boolean) => {
    setReceipt(r);
    setSlip(null);
    setPrintKey((k) => k + 1);
    if (push && location.pathname !== receiptPath(r.id)) history.pushState({}, '', receiptPath(r.id));
    document.title = `f0ny. — ${r.subject}`;
  }, []);

  useEffect(() => {
    if (!printKey && !slip) return;
    const el = resultRef.current;
    if (!el) return;
    if (matchMedia('(min-width: 960px)').matches) {
      el.scrollTo({ top: 0 });
      return;
    }
    const smooth = !firstLoad.current && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    firstLoad.current = false;
    requestAnimationFrame(() => {
      const top = el.getBoundingClientRect().top + scrollY - 8;
      scrollTo({ top, behavior: smooth ? 'smooth' : 'auto' });
    });
  }, [printKey, slip]);

  const loadFromPath = useCallback(async () => {
    stopPendingSearch();
    const id = idFromPath();
    if (!id) {
      setReceipt(null);
      setSlip(null);
      document.title = HOME_TITLE;
      return;
    }
    try {
      const r = await fetchReceipt(id);
      if (idFromPath() !== id) return;
      if (r) show(r as R, false);
      else {
        setReceipt(null);
        setSlip({ title: 'We couldn’t find that result.', body: 'The link may be mistyped. Try an example or search again.', examples: true });
      }
    } catch {
      if (idFromPath() !== id) return;
      setSlip({ title: 'Could not open that result.', body: 'Try again in a moment.' });
    }
  }, [show, stopPendingSearch]);

  useEffect(() => {
    fetchCases().then((c) => setCases((c as R[]).slice().sort(byOrder))).catch(() => setCasesErr('Examples didn’t load. Refresh to try again.'));
    loadFromPath();
    const onPop = () => loadFromPath();
    addEventListener('popstate', onPop);
    return () => removeEventListener('popstate', onPop);
  }, [loadFromPath]);

  useEffect(() => () => {
    const pending = pendingRef.current;
    if (pending) {
      clearTimeout(pending.timer);
      pending.controller.abort();
      pendingRef.current = null;
    }
    requestIdRef.current += 1;
  }, []);

  function openCase(c: R) {
    stopPendingSearch();
    setNote('Saved example. Opens instantly, no new search.');
    setGuide(false);
    show(c, true);
  }

  async function openSavedCase(id: string) {
    const saved = cases.find((c) => c.id === id) ?? await fetchReceipt(id).catch(() => null);
    if (saved) openCase(saved as R);
    else location.assign(receiptPath(id));
  }

  async function openUpdated(id: string) {
    const c = cases.find((x) => x.id === id) ?? ((await fetchReceipt(id).catch(() => null)) as R | null);
    if (c) {
      setNote('Updated result. Saved example, no new search.');
      show(c, true);
    }
  }

  function findSaved(input: string): R | undefined {
    if (/^https?:\/\//i.test(input)) return undefined;
    const nq = norm(input);
    const raw = input.toLowerCase();
    return cases.find((c) => {
      if (nq && (nq.includes(norm(c.subject)) || norm(c.query) === nq)) return true;
      return (c.aliases ?? []).some((a) => {
        const na = norm(a);
        return na ? na.length > 3 && nq.includes(na) : raw.includes(a.toLowerCase());
      });
    });
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const input = q.trim();
    if (!input) return;
    const saved = findSaved(input);
    if (saved) {
      stopPendingSearch();
      openCase(saved);
      return;
    }
    const key = norm(input);
    const active = pendingRef.current;
    if (active?.key === key) return;
    if (active) stopPendingSearch();
    const requestId = ++requestIdRef.current;
    const controller = new AbortController();
    const pending = { id: requestId, key, controller, timer: 0 };
    pendingRef.current = pending;
    pending.timer = window.setTimeout(() => {
      if (pendingRef.current?.id !== requestId) return;
      pendingRef.current = null;
      requestIdRef.current += 1;
      controller.abort();
      setSearchingFor(null);
      setSlip({
        title: 'The search took too long.',
        body: 'Try again in a moment.',
        examples: true,
        links: cases.map(({ id, subject }) => ({ id, subject })),
      });
    }, 30_000);
    setSearchingFor(input);
    setReceipt(null);
    setSlip(null);
    setNote('');
    setDrill(null);
    document.title = HOME_TITLE;
    if (location.pathname !== '/') history.pushState({}, '', '/');
    try {
      const res = await postCheck(input, controller.signal);
      if (requestIdRef.current !== requestId) return;
      clearTimeout(pending.timer);
      if (pendingRef.current?.id === requestId) pendingRef.current = null;
      setSearchingFor(null);
      if (res.status === 'ok') {
        const r = res.receipt as R;
        setNote(r.mode === 'saved' ? 'Saved example. Opens instantly, no new search.' : 'Search complete.');
        show(r, true);
        return;
      }
      if (res.status === 'locked') {
        setSlip({ title: 'Live search is paused right now.', body: 'The saved examples below still open.', examples: true, links: res.saved });
        return;
      }
      const s = SLIP[res.status] ?? SLIP.error;
      setSlip({ title: s.title, body: res.message || s.body || '', examples: true, links: 'saved' in res ? res.saved : undefined });
    } catch {
      if (requestIdRef.current !== requestId) return;
      clearTimeout(pending.timer);
      if (pendingRef.current?.id === requestId) pendingRef.current = null;
      setSearchingFor(null);
      if (controller.signal.aborted) return;
      setSlip({
        title: 'The search didn’t finish.',
        body: 'Try again in a moment.',
        examples: true,
        links: cases.map(({ id, subject }) => ({ id, subject })),
      });
    }
  }

  function goHome() {
    stopPendingSearch();
    if (location.pathname !== '/') history.pushState({}, '', '/');
    setReceipt(null);
    setSlip(null);
    setNote('');
    setDrill(null);
    document.title = HOME_TITLE;
    window.scrollTo({ top: 0 });
  }
  function newSearch() {
    goHome();
    setQ('');
    inputRef.current?.focus();
  }
  const firstExample = cases[0];
  const hasResult = Boolean(receipt || slip);

  return (
    <div className="page">
      <header className="top">
        <a href="/" className="top-home" onClick={(e) => { e.preventDefault(); goHome(); }} aria-label="f0ny. home">
          <Wordmark small />
        </a>
        <p className="top-tag mono">Independent consumer detective · Dubai</p>
        <button type="button" className="btn-line how-btn mono" onClick={() => setGuide(true)} aria-haspopup="dialog">How to use f0ny</button>
      </header>

      <main className={`grid ${hasResult ? 'has-result' : 'idle'}`}>
        <section className="intro">
          <h1 className="h1">Check a place, product or offer before you spend.</h1>
          <p className="lede">Search a name or paste a reel. Compare what creators say, spot conditions and open the original videos.</p>
          <form className="ask" onSubmit={submit} aria-busy={Boolean(searchingFor)} role="search">
            <label htmlFor="q" className="sr">Search a name or paste a reel link</label>
            <div className="ask-row">
              <input
                id="q"
                ref={inputRef}
                value={q}
                maxLength={300}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Beach Canteen Dubai or a reel link"
                autoComplete="off"
                enterKeyHint="search"
              />
              <button type="submit" className="cta" disabled={!q.trim()}>
                Search videos
              </button>
            </div>
            {searchingFor && (
              <p className="searching mono" role="status" aria-live="polite">
                Searching videos for “{searchingFor}”
                <span className="dots" aria-hidden="true">
                  <span>.</span><span>.</span><span>.</span>
                </span>
                {' '}
                <button type="button" className="link-btn" onClick={stopPendingSearch}>Cancel</button>
              </p>
            )}
          </form>
          <Steps />
        </section>

        {hasResult && (
          <section className="col-right" ref={resultRef} aria-live="polite">
            <nav className="r-nav mono" aria-label="Result actions">
              <button type="button" className="link-btn" onClick={goHome}>← Home</button>
              <button type="button" className="link-btn" onClick={newSearch}>New search</button>
              <button type="button" className="link-btn" onClick={() => setGuide(true)} aria-haspopup="dialog">How to use f0ny</button>
            </nav>
            {note && <p className="note mono">{note}</p>}
            <div className="slot" aria-hidden="true"><span /></div>
            {slip && <SlipView slip={slip} cases={cases} onOpenCase={openSavedCase} />}
            {receipt?.updated && receipt.updated.id !== receipt.id && (
              <div className="updated paper" role="note">
                <p className="take-kicker mono">Older search · {fmtDate(receipt.createdAt)}</p>
                <p className="updated-h">There’s an updated result for {receipt.updated.subject}.</p>
                <button className="cta cta-sm" onClick={() => openUpdated(receipt.updated!.id)}>See the updated result →</button>
              </div>
            )}
            {receipt && <ReceiptView key={printKey} r={receipt} onDrill={setDrill} onNew={newSearch} onHome={goHome} />}
          </section>
        )}

        <section className="files" aria-labelledby="files-h">
          <h2 id="files-h" className="kicker">Try an example</h2>
          <p className="files-sub mono">Saved searches with real videos. They open instantly.</p>
          {casesErr && <p className="mono small">{casesErr}</p>}
          <ol className="file-list">
            {cases.map((c) => {
              const s = leadSource(c);
              return (
                <li key={c.id}>
                  <button className={`file ${receipt?.id === c.id ? 'is-open' : ''}`} onClick={() => openCase(c)}>
                    {s && <Thumb s={s} className="file-img" />}
                    <span className="file-body">
                      <span className="file-no mono">Saved example · {c.subject}</span>
                      <span className="file-title">{questionOf(c)}</span>
                      {c.teaser && <span className="file-teaser">{c.teaser}</span>}
                      <span className="file-meta mono">{plural(c.counts.sources, 'video')} · {plural(creatorCount(c), 'creator')} · See the answer →</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        </section>
      </main>

      <Footer />
      {drill && receipt && <DrillPanel drill={drill} receipt={receipt} onClose={() => setDrill(null)} />}
      {guide && <Guide onClose={() => setGuide(false)} onTry={firstExample ? () => openCase(firstExample) : undefined} />}
    </div>
  );
}

const STEPS = [
  ['Search', 'a name, or paste a reel link.'],
  ['Read', 'the short answer and the catch.'],
  ['Tap', 'any line for the exact quote, then watch the original.'],
];

function Steps() {
  return (
    <ol className="steps" aria-label="How it works">
      {STEPS.map(([t, d], i) => (
        <li key={t}><span className="step-n mono">{i + 1}</span><span><strong>{t}</strong> <span className="step-d">{d}</span></span></li>
      ))}
    </ol>
  );
}

function Guide({ onClose, onTry }: { onClose: () => void; onTry?: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => {
      removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
      prev?.focus();
    };
  }, [onClose]);
  return (
    <div className="guide-wrap" onClick={onClose}>
      <aside className="guide paper" role="dialog" aria-modal="true" aria-labelledby="guide-h" onClick={(e) => e.stopPropagation()}>
        <div className="drill-top">
          <p className="mono small">How to use f0ny</p>
          <button ref={closeRef} className="btn-line mono" onClick={onClose} aria-label="Close guide">Close</button>
        </div>
        <h2 id="guide-h" className="guide-h">Three steps. No sign-up.</h2>
        <ol className="guide-steps">
          {STEPS.map(([t, d], i) => (
            <li key={t}><span className="step-n mono">{i + 1}</span><span><strong>{t}</strong> <span className="guide-d">{d}</span></span></li>
          ))}
        </ol>
        <p className="mono small guide-fine">We quote public Instagram, TikTok and YouTube videos. We don’t test codes at checkout or visit places.</p>
        <div className="r-actions guide-actions">
          {onTry && <button className="cta cta-sm" onClick={onTry}>Try an example</button>}
          <button className="btn-line" onClick={onClose}>Got it</button>
        </div>
      </aside>
    </div>
  );
}

function Wordmark({ small }: { small?: boolean }) {
  return (
    <div className={`wordmark ${small ? 'wm-small' : ''}`} role="img" aria-label="f0ny.">
      <span className="g">f</span>
      <span className="g zero">0</span>
      <span className="g">n</span>
      <span className="g">y</span>
      <span className="dot" />
    </div>
  );
}

function Thumb({ s, className }: { s: Source; className: string }) {
  const [failed, setFailed] = useState(false);
  if (!s.thumbnailUrl || failed) {
    return (
      <span className={`${className} thumb-fallback mono`} aria-hidden="true">
        <span>{PLATFORM[s.platform]}</span>
        <strong>@{s.creatorHandle}</strong>
      </span>
    );
  }
  return (
    <img
      className={className}
      src={s.thumbnailUrl}
      alt={`Frame from @${s.creatorHandle}’s ${PLATFORM[s.platform]} video`}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      onLoad={(e) => { if ((e.currentTarget as HTMLImageElement).naturalWidth < 2) setFailed(true); }}
    />
  );
}

function SlipView({ slip, cases, onOpenCase }: { slip: Slip; cases: R[]; onOpenCase: (id: string) => void }) {
  return (
    <div className="paper slip print" role="status">
      <p className="slip-title">{slip.title}</p>
      <p className="mono">{slip.body}</p>
      {slip.links?.length ? (
        <ul className="slip-saved mono small">
          {slip.links.map((link) => {
            const saved = cases.find((c) => c.id === link.id);
            const label = saved ? questionOf(saved) : EXAMPLE_Q[link.id] ?? `What are creators saying about ${link.subject}?`;
            return (
              <li key={link.id}>
                <a href={receiptPath(link.id)} onClick={(event) => {
                  if (
                    event.button === 0 &&
                    !event.metaKey &&
                    !event.ctrlKey &&
                    !event.shiftKey &&
                    !event.altKey
                  ) {
                    event.preventDefault();
                    onOpenCase(link.id);
                  }
                }}>{label}</a>
              </li>
            );
          })}
        </ul>
      ) : slip.examples && <p className="mono small">Or try a saved example below.</p>}
    </div>
  );
}

function ReceiptView({ r, onDrill, onNew, onHome }: { r: R; onDrill: (d: Drill) => void; onNew: () => void; onHome: () => void }) {
  const [copied, setCopied] = useState('');
  const [shared, setShared] = useState('');
  const takes = takeawaysOf(r);
  const deals = takes.filter((t) => t.tone === 'deal');
  const catches = takes.filter((t) => t.tone === 'catch');
  const notes = takes.filter((t) => t.tone === 'note');
  const glance = [...deals.slice(0, 2), ...catches.slice(0, 2)].filter((t) => t.id !== 'none');
  const hasCodes = takes.some((t) => t.code);
  const quoted = r.counts.quoted;
  const question = r.mode === 'saved' ? questionOf(r) : /\?\s*$/.test(r.query) ? r.query : null;

  const openTake = (t: Takeaway) =>
    onDrill({ kicker: t.kicker, title: t.headline, detail: t.detail, code: t.code, excerpts: t.excerpts, sourceIds: uniqSources(t.excerpts), highlight: t.highlight });
  const openSource = (s: Source) => {
    const mention = mentionOf(s, r.subject);
    const all = [...takes.flatMap((t) => t.excerpts), ...(mention ? [mention] : [])].filter((e) => e.sourceId === s.id);
    const ex = all.filter((e, i) => all.findIndex((x) => x.field === e.field && x.text === e.text) === i);
    const hl = [r.subject, ...takes.filter((t) => t.excerpts.some((e) => e.sourceId === s.id)).flatMap((t) => t.highlight)];
    onDrill({ kicker: `${PLATFORM[s.platform]} · ${fmtDate(s.publishedAt)}`, title: `@${s.creatorHandle}`, excerpts: ex, sourceIds: [s.id], highlight: hl });
  };

  async function copy(code: string) {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(code);
    } catch {
      setCopied('');
      prompt('Copy this code:', code);
    }
  }
  async function share() {
    const url = `${location.origin}${receiptPath(r.id)}`;
    try {
      if (navigator.share && matchMedia('(pointer: coarse)').matches) {
        await navigator.share({ title: `f0ny. — ${r.subject}`, url });
        setShared('Shared.');
      } else {
        await navigator.clipboard.writeText(url);
        setShared('Link copied. It opens this exact result.');
      }
    } catch (e) {
      if ((e as Error).name !== 'AbortError') setShared(url);
    }
  }

  const take = (t: Takeaway) => (
    <TakeView key={t.id} t={t} copied={copied === t.code} onCopy={copy} onOpen={() => openTake(t)} />
  );

  return (
    <article className="paper receipt print" aria-label={`Result for ${r.subject}`}>
      <header className="r-head">
        <Wordmark small />
        <dl className="r-meta mono">
          <div><dt>Type</dt><dd>{r.mode === 'saved' ? 'Saved example' : 'Live search'}</dd></div>
          <div><dt>{r.mode === 'saved' ? 'Checked' : 'Searched'}</dt><dd>{fmtDate(r.createdAt)}</dd></div>
        </dl>
        <p className="r-subject"><span className="mono small">{r.subject}</span>{question ?? r.subject}</p>
      </header>

      {glance.length > 0 && (
        <section className="glance" aria-labelledby="glance-h">
          <h3 id="glance-h" className="glance-h mono">At a glance</h3>
          <ul>
            {glance.map((t) => (
              <li key={t.id}>
                <button className={`glance-line ${t.tone === 'catch' ? 'is-catch' : ''}`} onClick={() => openTake(t)} disabled={!t.excerpts.length}>
                  <span>{t.tone === 'catch' ? 'But: ' : ''}{t.headline}</span>
                  {t.excerpts.length > 0 && <span className="mono glance-go">Quote →</span>}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {r.mode === 'live' && r.sources.length < 3 && (
        <p className="thin mono">
          Only {plural(r.sources.length, 'video')} matched.
          {r.searched ? ` We searched captions, speech, on-screen text and ${r.searched.hashtags.join(', ')} for “${r.searched.terms.join(', ')}”.` : ''} Try the exact name as written, or the official account.
        </p>
      )}

      {deals.length > 0 && (
        <>
          <Rule />
          <h3 className="r-h">What’s on offer</h3>
          {deals.map(take)}
        </>
      )}
      {catches.length > 0 && (
        <>
          <Rule />
          <h3 className="r-h">The catch</h3>
          {catches.map(take)}
        </>
      )}
      {notes.length > 0 && (
        <>
          <Rule />
          <h3 className="r-h r-h-sm">Also worth knowing</h3>
          {notes.map(take)}
        </>
      )}
      {hasCodes && <p className="codes-note mono">Codes are copied from videos. We don’t test them at checkout, so try them before you rely on them.</p>}

      {r.officialLink && (
        <>
          <Rule />
          <section className="official">
            <p className="take-kicker mono">{r.officialLink.kicker ?? 'Official event details · not from videos'}</p>
            <p className="official-d">{r.officialLink.note ?? 'The organisers’ listing gives entry, dates and location. Everything else on this page comes from creators’ videos.'}</p>
            <a className="btn-line official-a" href={r.officialLink.url} target="_blank" rel="noopener noreferrer">{r.officialLink.label} ↗</a>
          </section>
        </>
      )}

      <Rule />
      <h3 className="r-h">The videos</h3>
      <p className="r-count mono">
        {r.counts.totalMatches.toLocaleString('en')} matching {r.counts.totalMatches === 1 ? 'clip' : 'clips'} found · {r.counts.sources} shown from {plural(creatorCount(r), 'creator')}
        {typeof quoted === 'number' ? (quoted ? ` · ${plural(quoted, 'transcript')} checked` : ' · captions only') : ''}
      </p>
      <ol className="sources">
        {(r.sources as S[]).map((s) => {
          const m = mentionOf(s, r.subject);
          return (
            <li key={s.id}>
              <button className="src" onClick={() => openSource(s)} aria-label={`View video evidence from @${s.creatorHandle}`}>
                <Thumb s={s} className="src-img" />
                <span className="src-body">
                  <span className="src-who mono">@{s.creatorHandle}{s.label && <span className="src-tag">{s.label}</span>}</span>
                  <span className="src-line mono">{PLATFORM[s.platform]} · {fmtViews(s.views)} views · {fmtDate(s.publishedAt)}</span>
                  {m && <span className="src-mention">“<Highlight text={m.text.replace(/^[^\p{L}\p{N}@#]+/u, '')} terms={[r.subject]} />”</span>}
                </span>
              </button>
              <a className="src-link mono" href={s.url} target="_blank" rel="noopener noreferrer" aria-label={`Watch @${s.creatorHandle}’s original video`}>Watch original ↗</a>
            </li>
          );
        })}
      </ol>

      <details className="coverage mono">
        <summary>What we searched · {r.counts.platforms.map((p) => PLATFORM[p]).join(', ')}</summary>
        <dl className="r-counts">
          <div><dt>Matching clips found</dt><dd>{r.counts.totalMatches.toLocaleString('en')}</dd></div>
          <div><dt>Shown here</dt><dd>{r.counts.sources}</dd></div>
          {typeof quoted === 'number' && <div><dt>Read for quotes</dt><dd>{quoted}</dd></div>}
          <div><dt>Reposts removed</dt><dd>{r.counts.reuploadsRemoved}</dd></div>
          <div><dt>Missing views or date, left out</dt><dd>{r.counts.incompleteExcluded}</dd></div>
        </dl>
        {r.missing.length > 0 && <ul className="missing">{r.missing.map((m) => <li key={m}>{m}</li>)}</ul>}
      </details>

      <Rule />
      <div className="r-foot mono">
        <p>Every line above opens the creator’s exact words. No scores. No guesses.</p>
        <div className="r-actions">
          <button className="btn-ink" onClick={share}>Share</button>
          <button className="btn-line" onClick={onNew}>New search</button>
          <button className="btn-line" onClick={onHome}>Home</button>
        </div>
        {shared && <p className="small" role="status">{shared}</p>}
      </div>
    </article>
  );
}

function TakeView({ t, copied, onCopy, onOpen }: { t: Takeaway; copied: boolean; onCopy: (c: string) => void; onOpen: () => void }) {
  const n = uniqSources(t.excerpts).length;
  return (
    <section className={`take take-${t.tone}`}>
      <p className="take-kicker mono">{t.kicker}</p>
      <p className="take-h">{t.headline}</p>
      {t.detail && <p className="take-d">{t.detail}</p>}
      {t.code && (
        <div className="code-row">
          <span className="code-val mono">{t.code}</span>
          <button className="btn-ink mono" onClick={() => onCopy(t.code!)} aria-label={`Copy code ${t.code}`}>{copied ? 'Copied' : 'Copy'}</button>
        </div>
      )}
      {t.code && <p className="stamp mono">Found in a video · not tested at checkout</p>}
      {n > 0 && (
        <button className="claim mono" onClick={onOpen}>
          <span>View video evidence</span>
          <span>{plural(n, 'video')} →</span>
        </button>
      )}
    </section>
  );
}

function Rule() {
  return <div className="rule" aria-hidden="true" />;
}

function Highlight({ text, terms }: { text: string; terms: string[] }) {
  const t = Array.from(new Set(terms.filter((x) => x && x.length > 1))).sort((a, b) => b.length - a.length).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!t.length) return <>{text}</>;
  const parts = text.split(new RegExp(`(${t.join('|')})`, 'gi'));
  return <>{parts.map((p, i) => (i % 2 ? <mark key={i}>{p}</mark> : <span key={i}>{p}</span>))}</>;
}

function DrillPanel({ drill, receipt, onClose }: { drill: Drill; receipt: R; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => {
      removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
      prev?.focus();
    };
  }, [onClose]);
  const sources = drill.sourceIds.map((id) => receipt.sources.find((s) => s.id === id)).filter(Boolean) as Source[];
  const blocks = sources.map((s) => {
    const ex = drill.excerpts.filter((e) => e.sourceId === s.id);
    const shown: Excerpt[] = ex.length ? ex : s.caption ? [{ sourceId: s.id, field: 'caption', text: s.caption }] : [];
    return { s, shown };
  });
  const quotes = blocks.reduce((n, b) => n + b.shown.length, 0);
  return (
    <div className="drill-wrap" onClick={onClose}>
      <aside className="drill" role="dialog" aria-modal="true" aria-labelledby="drill-h" onClick={(e) => e.stopPropagation()}>
        <div className="drill-top">
          <p className="mono small">Video evidence</p>
          <button ref={closeRef} className="btn-line mono" onClick={onClose}>Close</button>
        </div>
        <p className="take-kicker mono">{drill.kicker}</p>
        <h3 id="drill-h" className="drill-h">{drill.title}</h3>
        {drill.detail && <p className="take-d">{drill.detail}</p>}
        {drill.code && <p className="stamp mono">Found in a video · not tested at checkout</p>}
        <p className="mono small drill-count">{plural(sources.length, 'video')} · {plural(quotes, 'quote')}, word for word</p>
        {blocks.map(({ s, shown }) => (
          <section className="ev" key={s.id}>
            {shown.map((e, i) => (
              <figure className="quote" key={i}>
                <figcaption className="mono small">{FIELD[e.field] ?? e.field}</figcaption>
                <blockquote><Highlight text={e.text} terms={drill.highlight} /></blockquote>
              </figure>
            ))}
            <a className="ev-src" href={s.url} target="_blank" rel="noopener noreferrer">
              <Thumb s={s} className="ev-img" />
              <span className="ev-meta mono">
                <strong>@{s.creatorHandle}</strong>
                {s.creatorName && s.creatorName !== s.creatorHandle && <span>{s.creatorName}</span>}
                <span>{PLATFORM[s.platform]} · {fmtViews(s.views)} views</span>
                <span>Published {fmtDate(s.publishedAt)}</span>
                <span className="ev-open">Watch original ↗</span>
              </span>
            </a>
          </section>
        ))}
      </aside>
    </div>
  );
}

function Footer() {
  return (
    <footer className="foot mono">
      <p>f0ny. quotes public TikTok, Instagram and YouTube videos word for word. It doesn’t test products, try codes at checkout, or know who paid whom unless the video says so. Only videos already indexed by our video search can be found.</p>
      <p>Built at Gather the Feeds, Dubai.</p>
    </footer>
  );
}
