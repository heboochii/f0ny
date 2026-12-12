import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Code, Excerpt, Finding, FindingKind, Receipt, Source } from '../shared/types';
import { fetchCases, fetchReceipt, getUnlock, postCheck, setUnlock } from './api';
import { FIELD, PLATFORM, fmtDate, fmtStamp, fmtViews } from './format';

type Drill = { title: string; note?: string; excerpts: Excerpt[]; sourceIds: string[]; highlight: string[] };
type Slip = { title: string; body: string; saved?: { id: string; subject: string }[] };

const KIND_LABEL: Record<FindingKind, string> = {
  promotion: 'Selling something',
  sponsorship: 'Disclosed as paid or gifted',
  experience: 'Said they tried it',
  conflict: 'Not everyone agrees',
};

function receiptPath(id: string) {
  return `/r/${encodeURIComponent(id)}`;
}
function idFromPath(): string | null {
  const m = location.pathname.match(/^\/r\/([^/]+)\/?$/);
  return m ? decodeURIComponent(m[1]) : null;
}
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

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
  // On desktop the receipt column is sticky and already in view; only phones need to scroll to it.
  const revealResult = () => {
    if (matchMedia('(min-width: 960px)').matches) {
      resultRef.current?.scrollTo({ top: 0 });
      return;
    }
    const smooth = !matchMedia('(prefers-reduced-motion: reduce)').matches;
    requestAnimationFrame(() => resultRef.current?.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' }));
  };

  const show = useCallback((r: Receipt, push: boolean) => {
    setReceipt(r);
    setSlip(null);
    setPrintKey((k) => k + 1);
    if (push && location.pathname !== receiptPath(r.id)) history.pushState({}, '', receiptPath(r.id));
    document.title = `f0ny. receipt — ${r.subject}`;
    revealResult();
  }, []);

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
    fetchCases().then(setCases).catch((e: Error) => setCasesErr(e.message));
    loadFromPath();
    const onPop = () => loadFromPath();
    addEventListener('popstate', onPop);
    return () => removeEventListener('popstate', onPop);
  }, [loadFromPath]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const input = q.trim();
    if (!input || busy) return;
    setNote('');
    const nq = norm(input);
    const saved = !/^https?:\/\//i.test(input) && cases.find((c) => nq.includes(norm(c.subject)) || norm(c.query) === nq);
    if (saved) {
      setNote(`Opened the saved case file for ${saved.subject}. No new search was run.`);
      show(saved, true);
      return;
    }
    setBusy(true);
    setSlip(null);
    const res = await postCheck(input);
    setBusy(false);
    if (res.status === 'ok') {
      setNote(res.creditsSpent ? `Live check · ${res.creditsSpent} credits used.` : 'Already checked recently. Reprinted from cache at no cost.');
      show(res.receipt, true);
      return;
    }
    if (res.status === 'locked') {
      setSlip({ title: 'Live checks are switched off.', body: 'You can still open any saved case file below.', saved: res.saved });
      return;
    }
    const titles: Record<string, string> = {
      no_match: 'No exact match.',
      unsupported_url: 'We can’t read that link.',
      need_subject: 'Name the thing.',
      budget_exhausted: 'The live budget is spent.',
      rate_limited: 'Slow down, detective.',
      error: 'The check didn’t finish.',
    };
    setSlip({ title: titles[res.status] ?? 'Something went wrong.', body: res.message });
    revealResult();
  }

  function newCheck() {
    history.pushState({}, '', '/');
    setReceipt(null);
    setSlip(null);
    setNote('');
    document.title = 'f0ny. — Check the hype';
    window.scrollTo({ top: 0 });
    inputRef.current?.focus();
  }

  const exhibits = useMemo(() => {
    const out: { s: Source; c: Receipt }[] = [];
    for (const c of cases) {
      const s = c.sources.find((x) => x.thumbnailUrl);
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
                placeholder="A product, a place, or a reel link"
                autoComplete="off"
                enterKeyHint="search"
              />
              <button type="submit" className="cta" disabled={busy || !q.trim()}>
                {busy ? 'Checking…' : 'Check the hype'}
              </button>
            </div>
            <p className="ask-help mono">
              Reads public TikTok, Instagram and YouTube videos indexed by Oriane. We never open the link you paste. Live checks share a small, capped budget; case files are free.
            </p>
          </form>

          <section className="files" aria-labelledby="files-h">
            <h2 id="files-h" className="kicker">Case files</h2>
            {casesErr && <p className="mono small">{casesErr}</p>}
            <ol className="file-list">
              {cases.map((c, i) => (
                <li key={c.id}>
                  <button className={`file ${receipt?.id === c.id ? 'is-open' : ''}`} onClick={() => { setNote(''); show(c, true); }}>
                    <span className="file-no mono">{String(i + 1).padStart(2, '0')}</span>
                    <span className="file-body">
                      <span className="file-title">{c.subject}</span>
                      <span className="file-meta mono">
                        {c.counts.sources} videos · {c.counts.creators} creators{c.codes.length ? ` · ${c.codes.length} code${c.codes.length > 1 ? 's' : ''}` : ''}
                      </span>
                    </span>
                    {c.sources[0]?.thumbnailUrl && <img className="file-thumb" src={c.sources.find((s) => s.thumbnailUrl)?.thumbnailUrl ?? ''} alt="" loading="lazy" referrerPolicy="no-referrer" />}
                  </button>
                </li>
              ))}
            </ol>
          </section>

          {exhibits.length > 0 && (
            <figure className="exhibits">
              {exhibits.map(({ s, c }, i) => (
                <a key={s.id} className="exhibit" href={s.url} target="_blank" rel="noopener noreferrer">
                  <img src={s.thumbnailUrl!} alt={`Frame from @${s.creatorHandle}’s ${PLATFORM[s.platform]} video about ${c.subject}`} loading="lazy" referrerPolicy="no-referrer" />
                  <span className="mono">Exhibit {'ABC'[i]} · @{s.creatorHandle} · {fmtViews(s.views)} views</span>
                </a>
              ))}
              <figcaption className="mono small">Real frames from the case files. Tap to open the original.</figcaption>
            </figure>
          )}
        </section>

        <section className="col-right" ref={resultRef} aria-live="polite">
          <div className="slot" aria-hidden="true"><span /></div>
          {note && <p className="note mono">{note}</p>}
          {slip && <SlipView slip={slip} onOpen={(id) => { const c = cases.find((x) => x.id === id); if (c) show(c, true); }} />}
          {receipt ? (
            <ReceiptView key={printKey} r={receipt} onDrill={setDrill} onNew={newCheck} />
          ) : (
            !slip && <EmptyPaper />
          )}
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
      <span>f</span>
      <span className="zero">0</span>
      <span>ny</span>
      <span className="dot">.</span>
    </div>
  );
}

function EmptyPaper() {
  return (
    <div className="paper paper-idle">
      <p className="mono small">Nothing printed yet.</p>
      <p className="idle-big">Name a product, a place or paste a reel. Or open a case file.</p>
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
          <p className="mono small">Saved case files:</p>
          {slip.saved.map((s) => (
            <button key={s.id} className="link-btn mono" onClick={() => onOpen(s.id)}>Open {s.subject}</button>
          ))}
        </div>
      )}
    </div>
  );
}

function distinctSources(ex: Excerpt[]) {
  return Array.from(new Set(ex.map((e) => e.sourceId)));
}

function ReceiptView({ r, onDrill, onNew }: { r: Receipt; onDrill: (d: Drill) => void; onNew: () => void }) {
  const [copied, setCopied] = useState<string>('');
  const [shared, setShared] = useState('');
  const by = (k: FindingKind) => r.findings.filter((f) => f.kind === k);
  const hype = by('promotion');
  const catchF = [...by('sponsorship'), ...by('conflict')];
  const exp = by('experience');

  const openFinding = (f: Finding) =>
    onDrill({ title: f.label, excerpts: f.excerpts, sourceIds: distinctSources(f.excerpts), highlight: [r.subject] });
  const openCode = (c: Code) =>
    onDrill({ title: `Code ${c.code}`, note: 'Found in video · unverified at checkout', excerpts: c.excerpts, sourceIds: distinctSources(c.excerpts), highlight: [c.code] });
  const openSource = (s: Source) => {
    const ex = [...r.findings.flatMap((f) => f.excerpts), ...r.codes.flatMap((c) => c.excerpts)].filter((e) => e.sourceId === s.id);
    const uniq = ex.filter((e, i) => ex.findIndex((x) => x.field === e.field && x.text === e.text) === i);
    onDrill({ title: `@${s.creatorHandle} on ${PLATFORM[s.platform]}`, excerpts: uniq, sourceIds: [s.id], highlight: [r.subject, ...r.codes.map((c) => c.code)] });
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
        setShared('Link copied. It opens this receipt read-only and never runs a new search.');
      }
    } catch (e) {
      if ((e as Error).name !== 'AbortError') setShared(url);
    }
  }

  return (
    <article className="paper receipt print" aria-label={`Evidence receipt for ${r.subject}`}>
      <header className="r-head">
        <Wordmark small />
        <p className="mono r-title">EVIDENCE RECEIPT</p>
        <dl className="r-meta mono">
          <div><dt>No.</dt><dd>{r.id.toUpperCase()}</dd></div>
          <div><dt>Printed</dt><dd>{fmtStamp(r.createdAt)}</dd></div>
          <div><dt>Type</dt><dd>{r.mode === 'saved' ? 'Saved investigation' : 'Live check'}</dd></div>
        </dl>
        <p className="r-subject"><span className="mono small">Checked</span>{r.subject}</p>
      </header>

      <Rule />
      <dl className="r-counts mono">
        <div><dt>Videos on this receipt</dt><dd>{r.counts.sources}</dd></div>
        <div><dt>Different creators</dt><dd>{r.counts.creators}</dd></div>
        <div><dt>Platforms</dt><dd>{r.counts.platforms.map((p) => PLATFORM[p]).join(', ') || '—'}</dd></div>
        <div><dt>Indexed matches</dt><dd>{r.counts.totalMatches.toLocaleString('en')}</dd></div>
        <div><dt>Reuploads removed</dt><dd>{r.counts.reuploadsRemoved}</dd></div>
        <div><dt>Incomplete, left out</dt><dd>{r.counts.incompleteExcluded}</dd></div>
      </dl>

      <Rule />
      <h3 className="r-h">What’s the hype?</h3>
      {r.codes.length === 0 && hype.length === 0 && <p className="mono small r-none">No selling found in these videos.</p>}
      {r.codes.map((c) => (
        <div className="code" key={c.code}>
          <div className="code-row">
            <span className="code-val mono">{c.code}</span>
            <button className="btn-ink mono" onClick={() => copy(c.code)} aria-label={`Copy code ${c.code}`}>{copied === c.code ? 'Copied' : 'Copy'}</button>
          </div>
          {c.discount && <p className="mono small">Advertised: {c.discount}</p>}
          {c.terms && <p className="mono small">Terms stated: {c.terms}</p>}
          <p className="stamp mono">Found in video · unverified at checkout</p>
          <button className="claim mono" onClick={() => openCode(c)}>
            <span>Where it was said</span>
            <span>{distinctSources(c.excerpts).length} video{distinctSources(c.excerpts).length > 1 ? 's' : ''} →</span>
          </button>
        </div>
      ))}
      {hype.map((f) => <ClaimRow key={f.id} f={f} onClick={() => openFinding(f)} />)}

      <Rule />
      <h3 className="r-h">What’s the catch?</h3>
      {catchF.map((f) => <ClaimRow key={f.id} f={f} onClick={() => openFinding(f)} />)}
      {r.missing.length > 0 && (
        <ul className="missing mono">
          {r.missing.map((m) => <li key={m}><span>NOT FOUND</span>{m}</li>)}
        </ul>
      )}
      {catchF.length === 0 && r.missing.length === 0 && <p className="mono small r-none">Nothing flagged in these videos.</p>}

      <Rule />
      <h3 className="r-h">Did anyone actually try it?</h3>
      {exp.length ? exp.map((f) => <ClaimRow key={f.id} f={f} onClick={() => openFinding(f)} />) : <p className="mono small r-none">No first-hand experience found in these videos.</p>}

      <Rule />
      <h3 className="r-h">Show me the receipts.</h3>
      <ol className="sources mono">
        {r.sources.map((s) => (
          <li key={s.id}>
            <button className="src" onClick={() => openSource(s)}>
              <span className="src-who">@{s.creatorHandle}{s.disclosed ? ' · disclosed' : ''}</span>
              <span className="src-line">{PLATFORM[s.platform]} · {fmtViews(s.views)} views · {fmtDate(s.publishedAt)}</span>
            </button>
            <a className="src-link" href={s.url} target="_blank" rel="noopener noreferrer">Original</a>
          </li>
        ))}
      </ol>

      <Rule />
      <div className="r-foot mono">
        <p>{r.mode === 'saved' ? 'Saved from real Oriane search results. Reopening costs nothing.' : `This check used ${r.creditsSpent} credits. Reopening is free.`}</p>
        <p>Every line above links to the words it came from. No scores. No guesses.</p>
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

function ClaimRow({ f, onClick }: { f: Finding; onClick: () => void }) {
  const n = distinctSources(f.excerpts).length;
  return (
    <button className={`claim claim-${f.kind} mono`} onClick={onClick}>
      <span>{f.label}</span>
      <span>{n} video{n > 1 ? 's' : ''} →</span>
    </button>
  );
}

function Rule() {
  return <div className="rule" aria-hidden="true" />;
}

function Highlight({ text, terms }: { text: string; terms: string[] }) {
  const t = terms.filter((x) => x && x.length > 1).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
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
  return (
    <div className="drill-wrap" onClick={onClose}>
      <aside className="drill" role="dialog" aria-modal="true" aria-labelledby="drill-h" onClick={(e) => e.stopPropagation()}>
        <div className="drill-top">
          <p className="mono small">Exact evidence</p>
          <button ref={closeRef} className="btn-line mono" onClick={onClose}>Close</button>
        </div>
        <h3 id="drill-h" className="drill-h">{drill.title}</h3>
        {drill.note && <p className="stamp mono">{drill.note}</p>}
        <p className="mono small">{sources.length} video{sources.length !== 1 ? 's' : ''} · {drill.excerpts.length} excerpt{drill.excerpts.length !== 1 ? 's' : ''}</p>
        {sources.map((s) => {
          const ex = drill.excerpts.filter((e) => e.sourceId === s.id);
          return (
            <section className="ev" key={s.id}>
              <a className="ev-src" href={s.url} target="_blank" rel="noopener noreferrer">
                {s.thumbnailUrl && <img src={s.thumbnailUrl} alt={`Thumbnail of @${s.creatorHandle}’s video`} loading="lazy" referrerPolicy="no-referrer" />}
                <span className="ev-meta mono">
                  <strong>@{s.creatorHandle}</strong>
                  {s.creatorName && s.creatorName !== s.creatorHandle && <span>{s.creatorName}</span>}
                  <span>{PLATFORM[s.platform]} · {fmtViews(s.views)} views</span>
                  <span>Published {fmtDate(s.publishedAt)}</span>
                  {s.disclosed && <span>Marked as ad, gifted or partnership</span>}
                  <span className="ev-open">Open original video</span>
                </span>
              </a>
              {ex.length === 0 && s.caption && (
                <figure className="quote">
                  <figcaption className="mono small">{FIELD.caption}</figcaption>
                  <blockquote><Highlight text={s.caption} terms={drill.highlight} /></blockquote>
                </figure>
              )}
              {ex.map((e, i) => (
                <figure className="quote" key={i}>
                  <figcaption className="mono small">{FIELD[e.field] ?? e.field}</figcaption>
                  <blockquote><Highlight text={e.text} terms={drill.highlight} /></blockquote>
                </figure>
              ))}
            </section>
          );
        })}
      </aside>
    </div>
  );
}

function Footer() {
  const [open, setOpen] = useState(false);
  const [val, setVal] = useState('');
  const [has, setHas] = useState(!!getUnlock());
  return (
    <footer className="foot mono">
      <p>f0ny. reads public videos indexed by Oriane and quotes them word for word. It does not test products, verify codes at checkout or know who paid whom unless the video says so.</p>
      <div className="foot-row">
        <span>Built at Gather the Feeds, Dubai.</span>
        {!open ? (
          <button className="link-btn" onClick={() => setOpen(true)}>{has ? 'Owner key set' : 'Owner key'}</button>
        ) : (
          <form className="owner" onSubmit={(e) => { e.preventDefault(); setUnlock(val); setHas(!!val); setVal(''); setOpen(false); }}>
            <label htmlFor="owner-k" className="sr">Owner key</label>
            <input id="owner-k" type="password" value={val} onChange={(e) => setVal(e.target.value)} placeholder={has ? 'Replace or leave empty to clear' : 'Owner key'} autoComplete="off" />
            <button className="link-btn" type="submit">{val ? 'Save' : has ? 'Clear' : 'Cancel'}</button>
          </form>
        )}
      </div>
    </footer>
  );
}
