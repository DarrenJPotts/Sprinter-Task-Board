import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'

import type { RefineAnswer, RefineGroup, RefineQuestion, RefineVerdict, RefineView } from '../../shared/types'
import { api } from './api'
import { Tag } from './Card'

// While the view is open it reads the board again this often: a chat that reaches its Decision pass shows up by itself.
const POLL_MS = 5000
// Opening the view refreshes the specs and the board when the last refresh is older than this.
const STALE_MS = 30 * 60_000

const KIND: Record<RefineQuestion['kind'], string> = { decision: 'Decision', question: 'Open question', assumption: 'Assumption' }
const VERDICT: Record<RefineVerdict, string> = { agree: 'Agree', answer: 'Our answer', defer: 'Defer', drop: 'Drop' }
const HOW: Record<RefineGroup['how'], string> = {
  type: 'Types it into the chat, which is waiting',
  resume: 'Reopens the conversation with it as the next turn',
  start: 'Starts a chat with it',
}

type Draft = { verdict: RefineVerdict; text: string; deferTo: string; decidedBy: string }

/** Backticked spans in a question become code; everything else stays text. */
function rich(text: string): ReactNode[] {
  return text.split(/(`[^`]+`)/).map((part, i) => (/^`[^`]+`$/.test(part) ? <code key={i}>{part.slice(1, -1)}</code> : part.replace(/\*\*/g, '')))
}

const when = (iso?: string) => (iso ? new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '')

type Props = {
  refOf: (id: number) => string
  /** Shows a chat's tab, e.g. the session the answers just went to. */
  onOpenTab: (key: string) => void
}

/**
 * Refinement, for your tickets only: every question a ticket chat is waiting on (its Decision pass table) and
 * every open question the harvester found in your stories' specs and tracker items, grouped by story. The room answers each row; Send puts a
 * group's answers back as one message to the chat that asked.
 */
export function Refinement({ refOf, onOpenTab }: Props) {
  const [view, setView] = useState<RefineView | null>(null)
  const [problem, setProblem] = useState<string>()
  const [owner, setOwner] = useState('all')
  const [search, setSearch] = useState('')
  const [isOpenOnly, setIsOpenOnly] = useState(false)
  const [isLarge, setIsLarge] = useState(() => {
    try {
      return localStorage.getItem('hq.refineLarge') === '1'
    } catch {
      return false
    }
  })
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [preview, setPreview] = useState<{ group: string; text: string; target: RefineGroup; missing: string[] } | null>(null)
  const [busy, setBusy] = useState<string>()

  const load = (work: Promise<RefineView>) =>
    work.then(
      next => {
        setView(next)
        setProblem(undefined)
        return next
      },
      (caught: unknown) => {
        setProblem(caught instanceof Error ? caught.message : String(caught))
        return null
      },
    )

  useEffect(() => {
    void load(api.refinement())
    const timer = setInterval(() => void load(api.refinement()), POLL_MS)
    return () => clearInterval(timer)
  }, [])

  // Chats are read on every poll; the specs and the board only on a refresh, which reads the tracker and spec branches.
  const refresh = async () => {
    setBusy('refresh')
    await load(view?.harvest.isAvailable ? api.harvest() : api.refinement())
    setBusy(undefined)
  }
  const hasAutoRefreshed = useRef(false)
  useEffect(() => {
    const harvest = view?.harvest
    if (!harvest || hasAutoRefreshed.current) return
    hasAutoRefreshed.current = true
    const age = harvest.harvestedAt ? Date.now() - new Date(harvest.harvestedAt).getTime() : Infinity
    if (harvest.isAvailable && !harvest.isHarvesting && age > STALE_MS) void refresh()
  }, [view])

  const questions = view?.questions ?? []
  const answers = view?.answers ?? {}
  const answerOf = (q: RefineQuestion): RefineAnswer | undefined => answers[q.qid]

  const counts = useMemo(() => {
    const c = { open: 0, decided: 0, deferred: 0, dropped: 0 }
    for (const q of questions) {
      const v = answers[q.qid]?.verdict
      if (!v) c.open++
      else if (v === 'defer') c.deferred++
      else if (v === 'drop') c.dropped++
      else c.decided++
    }
    return c
  }, [questions, answers])

  const owners = useMemo(() => {
    const m = new Map<string, number>()
    for (const q of questions) m.set(q.owner, (m.get(q.owner) ?? 0) + (answers[q.qid] ? 0 : 1))
    return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  }, [questions, answers])

  const people = useMemo(() => [...new Set(['Janet Viljoen', 'Jess McLaren', ...questions.map(q => q.owner).filter(o => o !== 'Developer')])], [questions])

  const needle = search.trim().toLowerCase()
  const shown = questions.filter(
    q =>
      (owner === 'all' || q.owner === owner) &&
      (!isOpenOnly || !answers[q.qid]) &&
      (!needle || `${q.story ?? ''} ${q.storyTitle} ${q.question} ${q.proposed} ${q.ref}`.toLowerCase().includes(needle)),
  )
  const groups = (view?.groups ?? [])
    .map(group => ({ group, rows: shown.filter(q => q.group === group.group), all: questions.filter(q => q.group === group.group) }))
    .filter(g => g.rows.length > 0)
    // Chats waiting on an answer first: they are blocked until they get one.
    .sort((a, b) => Number(b.group.origin === 'session') - Number(a.group.origin === 'session') || (a.group.story ?? 0) - (b.group.story ?? 0))

  const startDraft = (q: RefineQuestion, verdict: RefineVerdict) => {
    const known = answerOf(q)
    const base = drafts[q.qid] ?? {
      verdict,
      text: known?.text ?? '',
      deferTo: known?.deferTo ?? '',
      decidedBy: known?.decidedBy ?? (q.owner !== 'Developer' ? q.owner : ''),
    }
    setDrafts({ ...drafts, [q.qid]: { ...base, verdict, deferTo: base.deferTo || (verdict === 'defer' && q.owner !== 'Developer' ? q.owner : '') } })
  }
  const dropDraft = (qid: string) => {
    const next = { ...drafts }
    delete next[qid]
    setDrafts(next)
  }
  const saveDraft = async (q: RefineQuestion) => {
    const draft = drafts[q.qid]
    if (!draft) return
    setBusy(q.qid)
    const next = await load(api.answer(q.qid, draft))
    setBusy(undefined)
    if (next) dropDraft(q.qid)
  }

  const openPreview = async (group: string) => {
    setBusy(group)
    try {
      const message = await api.refineMessage(group)
      setPreview({ group, text: message.text, target: message.group, missing: message.missing })
      setProblem(undefined)
    } catch (caught) {
      setProblem(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(undefined)
    }
  }
  const send = async () => {
    if (!preview) return
    setBusy(preview.group)
    const next = await load(api.sendAnswers(preview.group))
    setBusy(undefined)
    if (next) {
      onOpenTab(preview.target.target)
      setPreview(null)
    }
  }

  const toggleLarge = () => {
    const next = !isLarge
    setIsLarge(next)
    try {
      localStorage.setItem('hq.refineLarge', next ? '1' : '0')
    } catch {
      // Storage refused: the choice lasts this visit only.
    }
  }

  const harvest = view?.harvest
  return (
    <div className={`refine${isLarge ? ' large' : ''}`}>
      <div className="refine-head">
        <div className="refine-tally" aria-live="polite">
          <span className="open"><b>{counts.open}</b> still open</span>
          <span><b>{counts.decided}</b> decided</span>
          <span><b>{counts.deferred}</b> deferred</span>
          <span><b>{counts.dropped}</b> dropped</span>
        </div>
        <div className="spacer" />
        {harvest?.harvestedAt && (
          <span className="count">
            refreshed {when(harvest.harvestedAt)}
            {harvest.lastMerge && ` · ${harvest.lastMerge.added} new · ${harvest.lastMerge.closed} closed`}
          </span>
        )}
        <button
          className="tool"
          disabled={!view || harvest?.isHarvesting || busy === 'refresh'}
          onClick={() => void refresh()}
          title={
            harvest?.isAvailable
              ? 'Pull new questions on your tickets: their specs in Spec Review and their items in Ready for Spec or being refined, plus your ticket chats'
              : 'Read your ticket chats again (this repo has no harvester for specs and the board)'
          }
        >
          {harvest?.isHarvesting || busy === 'refresh' ? 'Refreshing…' : '⟳ Refresh'}
        </button>
        <button className={`tool${isLarge ? ' primary' : ''}`} aria-pressed={isLarge} onClick={toggleLarge} title="Bigger text, for a projector">
          Aa<span className="label"> Large text</span>
        </button>
      </div>
      <div className="refine-filters">
        <div className="refine-chips" role="group" aria-label="Filter by owner">
          <button className={`chip${owner === 'all' ? ' on' : ''}`} aria-pressed={owner === 'all'} onClick={() => setOwner('all')}>
            Everyone <span className="n">{counts.open}</span>
          </button>
          {owners.map(([name, open]) => (
            <button key={name} className={`chip${owner === name ? ' on' : ''}`} aria-pressed={owner === name} onClick={() => setOwner(name)}>
              {name} <span className="n">{open}</span>
            </button>
          ))}
        </div>
        <input
          id="refine-search"
          className="refine-search"
          type="search"
          placeholder="Find a story or question"
          aria-label="Find a story or question"
          value={search}
          onChange={event => setSearch(event.target.value)}
        />
        <button className={`tool${isOpenOnly ? ' primary' : ''}`} aria-pressed={isOpenOnly} onClick={() => setIsOpenOnly(!isOpenOnly)}>
          Open only
        </button>
      </div>
      {(problem || harvest?.error) && <p className="error refine-problem">{problem ?? `Harvest: ${harvest?.error}`}</p>}

      {!view ? (
        <p className="lane-empty">Reading the chats…</p>
      ) : groups.length === 0 ? (
        <div className="refine-empty">
          <strong>{questions.length ? 'Nothing matches this filter.' : 'No questions waiting.'}</strong>
          {!questions.length && (
            <p>
              Only your tickets show here. A ticket chat shows up when it ends on a Decision pass table and waits for answers.
              {harvest?.isAvailable ? " Refresh adds the open questions in your stories' specs and tracker items." : ''}
            </p>
          )}
        </div>
      ) : (
        groups.map(({ group, rows, all }) => {
          const answered = all.filter(q => answers[q.qid]).length
          const lastSent = view.sent.find(s => s.group === group.group)
          const isPreviewing = preview?.group === group.group
          return (
            <section key={group.group} className="refine-story" aria-label={group.story ? refOf(group.story) : group.storyTitle}>
              <div className="refine-story-head">
                <h3>
                  {group.story ? <span className="card-ref">{refOf(group.story)}</span> : null} {group.storyTitle}
                </h3>
                <div className="refine-story-tags">
                  <Tag color={group.origin === 'session' ? 'pink' : 'gray'}>{group.origin === 'session' ? '⏳ Waiting in its chat' : 'From spec and board'}</Tag>
                  <span className="count">
                    {answered} of {all.length} answered
                  </span>
                  {lastSent && <span className="count">sent {when(lastSent.at)}</span>}
                  <div className="spacer" />
                  {group.origin === 'session' && (
                    <button className="tool" onClick={() => onOpenTab(group.target)} title="Show the chat that asked">
                      Open chat
                    </button>
                  )}
                  <button className="tool primary" disabled={answered === 0 || busy === group.group} onClick={() => void openPreview(group.group)}>
                    Preview and send
                  </button>
                </div>
              </div>
              {isPreviewing && preview && (
                <div className="refine-preview">
                  <div className="refine-preview-head">
                    <b>{preview.target.target === 'refine' ? 'A write-back chat at the repo root' : `The ${preview.target.target} chat`}</b>
                    <span>{HOW[preview.target.how]}</span>
                  </div>
                  <pre>{preview.text}</pre>
                  {preview.target.blocked && <p className="error">{preview.target.blocked}</p>}
                  {group.origin === 'session' && preview.missing.length > 0 && (
                    <p className="error">Answer every row first: {preview.missing.join(', ')} still open.</p>
                  )}
                  <div className="refine-preview-acts">
                    <button
                      className="tool primary"
                      disabled={Boolean(preview.target.blocked) || (group.origin === 'session' && preview.missing.length > 0) || busy === group.group}
                      onClick={() => void send()}
                    >
                      Send
                    </button>
                    <button className="tool" onClick={() => setPreview(null)}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}
              {rows.map(q => (
                <QuestionCard
                  key={q.qid}
                  q={q}
                  answer={answerOf(q)}
                  draft={drafts[q.qid]}
                  people={people}
                  isBusy={busy === q.qid}
                  onPick={verdict => startDraft(q, verdict)}
                  onDraft={draft => setDrafts({ ...drafts, [q.qid]: draft })}
                  onCancel={() => dropDraft(q.qid)}
                  onSave={() => void saveDraft(q)}
                  onClear={() => void load(api.clearAnswer(q.qid))}
                />
              ))}
            </section>
          )
        })
      )}
      <datalist id="refine-people">
        {people.map(name => (
          <option key={name} value={name} />
        ))}
      </datalist>
    </div>
  )
}

function QuestionCard(props: {
  q: RefineQuestion
  answer?: RefineAnswer
  draft?: Draft
  people: string[]
  isBusy: boolean
  onPick: (verdict: RefineVerdict) => void
  onDraft: (draft: Draft) => void
  onCancel: () => void
  onSave: () => void
  onClear: () => void
}) {
  const { q, answer, draft } = props
  const verdict = draft?.verdict ?? answer?.verdict
  const id = (name: string) => `${name}-${q.qid}`
  const missing =
    draft && (draft.verdict === 'answer' && !draft.text.trim()
      ? 'Type the answer first.'
      : draft.verdict === 'defer' && !draft.deferTo.trim()
        ? 'Name the person who owes the answer.'
        : (draft.verdict === 'agree' || draft.verdict === 'answer') && !draft.decidedBy.trim()
          ? 'Say who made the call.'
          : '')
  return (
    <article className={`refine-q${verdict ? ` v-${verdict}` : ''}`}>
      <div className="refine-q-top">
        <span className="refine-ref">{q.ref}</span>
        <span className="refine-kind">{KIND[q.kind]}</span>
        {q.isNew && <span className="refine-new">New</span>}
        {q.class && <Tag color="gray">{q.class}</Tag>}
        <span className="refine-owner" title={q.ownerBasis}>
          Owner <b>{q.owner}</b>
        </span>
      </div>
      <div className="refine-question">{rich(q.question)}</div>
      {q.proposed && (
        <dl className="refine-proposed">
          <dt>{q.kind === 'assumption' ? 'Assumed' : 'Proposed'}</dt>
          <dd>{rich(q.proposed)}</dd>
        </dl>
      )}
      <div className="refine-source">{q.source}</div>

      {answer && !draft ? (
        <div className="refine-result">
          <b>{answer.verdict === 'defer' ? `Deferred to ${answer.deferTo}` : answer.verdict === 'answer' ? 'Our answer' : answer.verdict === 'agree' ? 'Agreed' : 'Dropped'}</b>
          {answer.decidedBy && <span className="count">decided by {answer.decidedBy}</span>}
          {answer.text && <div className="refine-result-text">{rich(answer.text)}</div>}
          <div className="spacer" />
          <button className="tool" onClick={() => props.onPick(answer.verdict)}>
            Change
          </button>
          <button className="tool" onClick={props.onClear} title="Back to open">
            Clear
          </button>
        </div>
      ) : !draft ? (
        <div className="refine-acts" role="group" aria-label={`Answer ${q.ref}`}>
          {(['agree', 'answer', 'defer', 'drop'] as RefineVerdict[]).map(v => (
            <button key={v} className={`refine-act a-${v}`} aria-pressed={false} onClick={() => props.onPick(v)}>
              {VERDICT[v]}
            </button>
          ))}
        </div>
      ) : null}

      {draft && (
        <form
          className="refine-editor"
          onSubmit={event => {
            event.preventDefault()
            if (!missing) props.onSave()
          }}
        >
          <div className="refine-acts" role="group" aria-label={`Answer ${q.ref}`}>
            {(['agree', 'answer', 'defer', 'drop'] as RefineVerdict[]).map(v => (
              <button
                type="button"
                key={v}
                className={`refine-act a-${v}${draft.verdict === v ? ' on' : ''}`}
                aria-pressed={draft.verdict === v}
                onClick={() => props.onDraft({ ...draft, verdict: v })}
              >
                {VERDICT[v]}
              </button>
            ))}
          </div>
          <label htmlFor={id('text')}>
            {draft.verdict === 'answer' ? 'Our answer' : draft.verdict === 'defer' ? 'What they need to answer (optional)' : 'Note (optional)'}
            <textarea id={id('text')} value={draft.text} autoFocus={draft.verdict === 'answer'} onChange={event => props.onDraft({ ...draft, text: event.target.value })} />
          </label>
          <div className="refine-editor-row">
            {draft.verdict === 'defer' ? (
              <label htmlFor={id('defer')}>
                Defer to
                <input id={id('defer')} list="refine-people" value={draft.deferTo} onChange={event => props.onDraft({ ...draft, deferTo: event.target.value })} />
              </label>
            ) : draft.verdict !== 'drop' ? (
              <label htmlFor={id('by')}>
                Decided by
                <input id={id('by')} list="refine-people" value={draft.decidedBy} onChange={event => props.onDraft({ ...draft, decidedBy: event.target.value })} />
              </label>
            ) : null}
            <button className="tool primary" type="submit" disabled={Boolean(missing) || props.isBusy}>
              Save
            </button>
            <button className="tool" type="button" onClick={props.onCancel}>
              Cancel
            </button>
          </div>
          {missing && <p className="refine-hint">{missing}</p>}
        </form>
      )}
    </article>
  )
}
