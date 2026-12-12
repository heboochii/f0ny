import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Excerpt, Receipt, Source, Takeaway } from '../shared/types';
import { fetchCases, fetchReceipt, postCheck } from './api';
import { FIELD, PLATFORM, fmtDate, fmtStamp, fmtViews } from './format';

type Drill = { kicker: string; title: string; detail?: string | null; code?: string | null; excerpts: Excerpt[]; sourceIds: string[]; highlight: string[] };
type Slip = { title: string; body: string; saved?: { id: string; subject: string }[] };

const SLIP: Record<string, { title: string; body?: string }> = {
  no_match: { title: 'No exact match.' },
  unsupported_url: { title: 'We can’t read that link.' },
  need_subject: { title: 'Name the thing.' },
  budget_exhausted: { title: 'Fresh checks are resting.', body: 'We’ve hit today’s limit for new checks. The case files still open instantly.' },
  rate_limited: { title: 'Slow down, detective.', body: 'Too many checks at once. Give it a minute, or open a case file.' },
  error: { title: 'The check didn’t finish.', body: 'Nothing was printed. Try again in a moment.' },
};

function receiptPath(id: string) {
  return `/r/${encodeURIComponent(id)}`;
}
function idFromPath(): string | null {
  const m = location.pathname.match(/^\/r\/([^/]+)\/?$/);
  return m ? decodeURIComponent(m[1]) : null;
}
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
const squash = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, '');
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
  const [cases, setCases] = useState<Receipt[]>([]);
  const [casesErr, setCasesErr] = useState('');
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [printKey, setPrintKey] = useState(0);
  const [slip, setSlip] = useState<Slip | null>(null);
  const [note, setNote] = useState('');
  const [drill, setDrill] = useState<Drill | null>(null);
  const resultRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const firstLoad = useRef(true);

  const show = useCallback((r: Receipt, push: boolean) => {
    setReceipt(r);
    setSlip(null);
    setPrintKey((k) => k + 1);
    if (push && location.pathname !== receiptPath(r.id)) history.pushState({}, '', receiptPath(r.id));
    document.title = `f0ny. receipt — ${r.subject}`;
  }, []);

  // Phones: bring the top of the printed receipt (not the search box) into view. Desktop keeps it in the sticky column.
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
    const id = idFromPath();
    if (!id) {
      setReceipt(null);
      document.title = 'f0ny. — Check the hype';
      return;
    }
    try {
      const r = await fetchReceipt(id);
      if (r) show(r, false);
      else {
        setReceipt(null);
        setSlip({ title: 'No receipt with that number.', body: 'It may have been mistyped. Open a case file or check something new.' });
      }
    } catch {
      setSlip({ title: 'Could not open that receipt.', body: 'Try again in a moment.' });
    }
  }, [show]);

  useEffect(() => {
    fetchCases().then(setCases).catch(() => setCasesErr('Case files didn’t load. Refresh to try again.'));
    loadFromPath();
    const onPop = () => loadFromPath();
    addEventListener('popstate', onPop);
    return () => removeEventListener('popstate', onPop);
  }, [loadFromPath]);

  function openCase(c: Receipt) {
    setNote('Opened from the case files.');
    show(c, true);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const input = q.trim();
    if (!input || busy) return;
    setNote('');
    const nq = norm(input);
    const saved = !/^https?:\/\//i.test(input) && cases.find((c) => nq.includes(norm(c.subject)) || norm(c.query) === nq);
    if (saved) {
      openCase(saved);
      return;
    }
    setBusy(true);
    setSlip(null);
    const res = await postCheck(input);
    setBusy(false);
    if (res.status === 'ok') {
      setNote(res.creditsSpent ? 'Fresh check, printed just now.' : 'Checked recently. Reprinted as it was.');
      show(res.receipt, true);
      return;
    }
    if (res.status === 'locked') {
      setSlip({ title: 'Fresh checks are off right now.', body: 'Every case file below still opens.', saved: res.saved });
      return;
    }
    const s = SLIP[res.status] ?? SLIP.error;
    setSlip({ title: s.title, body: s.body ?? res.message });
  }

  function newCheck() {
    history.pushState({}, '', '/');
    setReceipt(null);
    setSlip(null);
    setNote('');
    setQ('');
    document.title = 'f0ny. — Check the hype';
    window.scrollTo({ top: 0 });
    inputRef.current?.focus();
  }

  const exhibits = useMemo(() => {
    const out: { s: Source; c: Receipt }[] = [];
    for (const c of cases) {
      const lead = takeawaysOf(c).find((t) => t.tone === 'deal') ?? takeawaysOf(c)[0];
      const ids = lead ? uniqSources(lead.excerpts) : [];
      const s = c.sources.find((x) => ids.includes(x.id) && x.thumbnailUrl) ?? c.sources.find((x) => x.thumbnailUrl);
      if (s) out.push({ s, c });
    }
    return out.slice(0, 3);
  }, [cases]);

  return (
    <div className="page">
      <header className="mast">
        <div className="mast-top mono">
          <span>Independent consumer detective</span>
          <span>Dubai · Issue 0</span>
        </div>
        <Wordmark />
        <p className="tagline">You’ve been influenced enough.</p>
      </header>

      <main className="grid">
        <section className="col-left">
          <form className="ask" onSubmit={submit} aria-busy={busy}>
            <label htmlFor="q" className="ask-label">What’s the internet selling you?</label>
            <div className="ask-row">
              <input
                id="q"
                ref={inputRef}
                value={q}
                maxLength={300}
                onChange={(e) => setQ(e.target.value)}
                placeholder="A brand, a restaurant, or a reel link"
                autoComplete="off"
                enterKeyHint="search"
              />
              <button type="submit" className="cta" disabled={busy || !q.trim()}>
                {busy ? 'Checking…' : 'Check the hype'}
              </button>
            </div>
            <p className="ask-help mono">We read what creators said in public videos, then show you their exact words.</p>
          </form>

          <section className="files" aria-labelledby="files-h">
            <h2 id="files-h" className="kicker">Case files</h2>
            {casesErr && <p className="mono small">{casesErr}</p>}
            <ol className="file-list">
              {cases.map((c, i) => (
                <li key={c.id}>
                  <button className={`file ${receipt?.id === c.id ? 'is-open' : ''}`} onClick={() => openCase(c)}>
                    <span className="file-no mono">{String(i + 1).padStart(2, '0')}</span>
                    <span className="file-body">
                      <span className="file-title">{c.subject}</span>
                      {c.teaser && <span className="file-teaser">{c.teaser}</span>}
                      <span className="file-meta mono">{plural(c.counts.sources, 'video')} · {plural(c.counts.creators, 'creator')} · Open the file →</span>
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          </section>

          {exhibits.length > 0 && (
            <section className="exhibits" aria-label="Exhibits from the case files">
              {exhibits.map(({ s, c }, i) => (
                <button key={s.id} className="exhibit" onClick={() => openCase(c)}>
                  <Thumb s={s} className="exhibit-img" />
                  <span className="exhibit-cap mono">
                    <strong>Exhibit {'ABC'[i]} · {c.subject}</strong>
                    <span>@{s.creatorHandle}</span>
                    <span>{PLATFORM[s.platform]} · {fmtViews(s.views)} views</span>
                    <span>{fmtDate(s.publishedAt)}</span>
                  </span>
                </button>
              ))}
            </section>
          )}
        </section>

        <section className="col-right" ref={resultRef} aria-live="polite">
          {note && <p className="note mono">{note}</p>}
          <div className="slot" aria-hidden="true"><span /></div>
          {slip && <SlipView slip={slip} onOpen={(id) => { const c = cases.find((x) => x.id === id); if (c) openCase(c); }} />}
          {receipt ? <ReceiptView key={printKey} r={receipt} onDrill={setDrill} onNew={newCheck} /> : !slip && <EmptyPaper />}
        </section>
      </main>

      <Footer />
      {drill && receipt && <DrillPanel drill={drill} receipt={receipt} onClose={() => setDrill(null)} />}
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

function EmptyPaper() {
  return (
    <div className="paper paper-idle">
      <p className="mono small">Nothing printed yet.</p>
      <p className="idle-big">Name a product or a place, paste a reel, or open a case file.</p>
      <ul className="idle-list mono">
        <li>What’s the hype?</li>
        <li>What’s the catch?</li>
        <li>Show me the receipts.</li>
      </ul>
    </div>
  );
}

function SlipView({ slip, onOpen }: { slip: Slip; onOpen: (id: string) => void }) {
  return (
    <div className="paper slip print" role="status">
      <p className="slip-title">{slip.title}</p>
      <p className="mono">{slip.body}</p>
      {slip.saved && slip.saved.length > 0 && (
        <div className="slip-saved">
          {slip.saved.map((s) => (
            <button key={s.id} className="link-btn mono" onClick={() => onOpen(s.id)}>Open {s.subject}</button>
          ))}
        </div>
      )}
    </div>
  );
}

function ReceiptView({ r, onDrill, onNew }: { r: Receipt; onDrill: (d: Drill) => void; onNew: () => void }) {
  const [copied, setCopied] = useState('');
  const [shared, setShared] = useState('');
  const takes = takeawaysOf(r);
  const deals = takes.filter((t) => t.tone === 'deal');
  const catches = takes.filter((t) => t.tone === 'catch');
  const notes = takes.filter((t) => t.tone === 'note');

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
        await navigator.share({ title: `f0ny. receipt — ${r.subject}`, url });
        setShared('Shared.');
      } else {
        await navigator.clipboard.writeText(url);
        setShared('Link copied. It opens this exact receipt.');
      }
    } catch (e) {
      if ((e as Error).name !== 'AbortError') setShared(url);
    }
  }

  const take = (t: Takeaway) => (
    <TakeView key={t.id} t={t} copied={copied === t.code} onCopy={copy} onOpen={() => openTake(t)} />
  );

  return (
    <article className="paper receipt print" aria-label={`Evidence receipt for ${r.subject}`}>
      <header className="r-head">
        <Wordmark small />
        <dl className="r-meta mono">
          <div><dt>No.</dt><dd>{r.id.toUpperCase()}</dd></div>
          <div><dt>Printed</dt><dd>{fmtStamp(r.createdAt)}</dd></div>
          <div><dt>From</dt><dd>{r.mode === 'saved' ? 'Case files' : 'Fresh check'}</dd></div>
        </dl>
        <p className="r-subject"><span className="mono small">Checked</span>{r.subject}</p>
      </header>

      {deals.length > 0 && (
        <>
          <Rule />
          <h3 className="r-h">What’s the hype?</h3>
          {deals.map(take)}
        </>
      )}
      {catches.length > 0 && (
        <>
          <Rule />
          <h3 className="r-h">What’s the catch?</h3>
          {catches.map(take)}
        </>
      )}
      {notes.length > 0 && (
        <>
          <Rule />
          <h3 className="r-h r-h-sm">Also on file</h3>
          {notes.map(take)}
        </>
      )}

      <Rule />
      <h3 className="r-h">Show me the receipts.</h3>
      <ol className="sources">
        {r.sources.map((s) => {
          const m = mentionOf(s, r.subject);
          return (
            <li key={s.id}>
              <button className="src" onClick={() => openSource(s)} aria-label={`Evidence from @${s.creatorHandle}`}>
                <Thumb s={s} className="src-img" />
                <span className="src-body">
                  <span className="src-who mono">@{s.creatorHandle}</span>
                  <span className="src-line mono">{PLATFORM[s.platform]} · {fmtViews(s.views)} views · {fmtDate(s.publishedAt)}</span>
                  {m && <span className="src-mention">“<Highlight text={m.text.replace(/^[^\p{L}\p{N}@#]+/u, '')} terms={[r.subject]} />”</span>}
                </span>
              </button>
              <a className="src-link mono" href={s.url} target="_blank" rel="noopener noreferrer" aria-label={`Open @${s.creatorHandle}’s original video`}>Original ↗</a>
            </li>
          );
        })}
      </ol>

      <details className="coverage mono">
        <summary>Coverage · {plural(r.counts.sources, 'video')} · {plural(r.counts.creators, 'creator')} · {r.counts.platforms.map((p) => PLATFORM[p]).join(', ')}</summary>
        <dl className="r-counts">
          <div><dt>Videos indexed with this name</dt><dd>{r.counts.totalMatches.toLocaleString('en')}</dd></div>
          <div><dt>Read closely for this receipt</dt><dd>{r.counts.sources}</dd></div>
          <div><dt>Reuploads removed</dt><dd>{r.counts.reuploadsRemoved}</dd></div>
          <div><dt>Incomplete, left out</dt><dd>{r.counts.incompleteExcluded}</dd></div>
        </dl>
        {r.missing.length > 0 && <ul className="missing">{r.missing.map((m) => <li key={m}>{m}</li>)}</ul>}
      </details>

      <Rule />
      <div className="r-foot mono">
        <p>Every line above opens the words it came from. No scores. No guesses.</p>
        <div className="r-actions">
          <button className="btn-ink" onClick={share}>Share receipt</button>
          <button className="btn-line" onClick={onNew}>Check something else</button>
        </div>
        {shared && <p className="small" role="status">{shared}</p>}
        <p className="r-bye">KEEP YOUR RECEIPTS.</p>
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
      {t.code && <p className="stamp mono">Found in video · unverified at checkout</p>}
      {n > 0 && (
        <button className="claim mono" onClick={onOpen}>
          <span>Show me the receipt</span>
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

function DrillPanel({ drill, receipt, onClose }: { drill: Drill; receipt: Receipt; onClose: () => void }) {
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
          <p className="mono small">Show me the receipt</p>
          <button ref={closeRef} className="btn-line mono" onClick={onClose}>Close</button>
        </div>
        <p className="take-kicker mono">{drill.kicker}</p>
        <h3 id="drill-h" className="drill-h">{drill.title}</h3>
        {drill.detail && <p className="take-d">{drill.detail}</p>}
        {drill.code && <p className="stamp mono">Found in video · unverified at checkout</p>}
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
                <span className="ev-open">Open original video ↗</span>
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
      <p>f0ny. quotes public TikTok, Instagram and YouTube videos word for word. It doesn’t test products, confirm codes at checkout, or know who paid whom unless the video says so.</p>
      <p>Built at Gather the Feeds, Dubai.</p>
    </footer>
  );
}
