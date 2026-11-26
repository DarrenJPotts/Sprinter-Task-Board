import { execFile } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import type { RefineAnswer, RefineGroup, RefineQuestion, RefineSent, RefineVerdict, RefineView } from '../shared/types.js'
import { logError } from './log.js'
import type { Project } from './projects.js'
import { isTicketKey, listTerminals, openTerminal, sendLine } from './terminals.js'
import { locate } from './usage.js'

/**
 * The Refinement board, for your tickets only: every question a Claude session is waiting on (the Decision
 * pass table at the end of its last message) plus, when the repo has the harvest script, the open questions in
 * the specs and tracker items of the stories on your board. Each group's answers then go back as one message
 * to the session that asked, or to the story's own chat for its harvested rows.
 */

// The monorepo's harvester (AI-DLC repos with the refinement-qa team skill); it writes board.json.
const HARVEST_SCRIPT = join('.claude', 'skills', 'local', 'refinement-qa', 'harvest.mjs')
const harvestDir = (p: Project) => join(p.config.repoPath, '.aidlc', 'notes', 'refinement-qa')
// Your board holds the work items assigned to you, so it is what "my tickets" means here.
const myStoryIds = (p: Project) => (p.saved.board?.stories ?? []).map(story => String(story.id))
// A Decision pass table sits in the last message; this much of the transcript's end always holds it.
const TAIL_BYTES = 800_000
const SENT_KEPT = 50
// The team's follow-up convention: design questions go to Jess, product questions to Janet.
const DESIGN_OWNER = 'Jess McLaren'
const PRODUCT_OWNER = 'Janet Viljoen'

type Store = { answers: Record<string, RefineAnswer>; sent: RefineSent[] }
const storeFile = (p: Project) => join(p.config.dataDir, 'refinement.json')

function loadStore(p: Project): Store {
  try {
    const parsed = JSON.parse(readFileSync(storeFile(p), 'utf8')) as Partial<Store>
    return { answers: parsed.answers ?? {}, sent: parsed.sent ?? [] }
  } catch {
    return { answers: {}, sent: [] }
  }
}

function saveStore(p: Project, store: Store) {
  mkdirSync(p.config.dataDir, { recursive: true })
  const file = storeFile(p)
  // Written whole, then swapped in, so a crash never leaves half a file of answers.
  writeFileSync(`${file}.tmp`, JSON.stringify(store, null, 2))
  renameSync(`${file}.tmp`, file)
}

// ---------- tables ----------

const splitRow = (line: string) => {
  const cells: string[] = []
  let cur = ''
  let tick = false
  const s = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (c === '\\' && s[i + 1] === '|') {
      cur += '|'
      i++
      continue
    }
    if (c === '`') tick = !tick
    if (c === '|' && !tick) {
      cells.push(cur.trim())
      cur = ''
      continue
    }
    cur += c
  }
  cells.push(cur.trim())
  return cells
}
const isRule = (line: string) => /^[\s|:-]+$/.test(line) && line.includes('-')

type Row = { ref: string; question: string; class: string; proposed: string }

/** The last table in `text` shaped like a Decision pass: a # column, a question, and a recommendation. */
export function decisionTable(text: string): Row[] {
  const tables: string[][] = []
  let current: string[] | null = null
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\|/.test(line)) (current ??= []).push(line)
    else if (current) {
      tables.push(current)
      current = null
    }
  }
  if (current) tables.push(current)
  for (const table of tables.reverse()) {
    const header = splitRow(table[0]!).map(cell => cell.toLowerCase())
    const at = (...names: string[]) => header.findIndex(h => names.some(n => h.startsWith(n)))
    const iRef = header.indexOf('#')
    const iQ = at('question', 'decision')
    const iRec = at('recommendation', 'proposed', 'default')
    const iClass = at('class')
    if (iRef < 0 || iQ < 0 || iRec < 0) continue
    const rows = table
      .slice(1)
      .filter(line => !isRule(line))
      .map(splitRow)
      .filter(cells => cells[iRef] && cells[iQ])
      .map(cells => ({ ref: cells[iRef]!, question: cells[iQ]!, class: iClass >= 0 ? (cells[iClass] ?? '') : '', proposed: cells[iRec] ?? '' }))
    if (rows.length) return rows
  }
  return []
}

function ownerFor(cls: string): { owner: string; ownerBasis: string } {
  const c = cls.toLowerCase()
  if (c === 'design') return { owner: DESIGN_OWNER, ownerBasis: 'design question' }
  if (c === 'product' || c === 'business') return { owner: PRODUCT_OWNER, ownerBasis: `${c} question` }
  return { owner: 'Developer', ownerBasis: c ? `${c} call` : 'no class given' }
}

// ---------- sessions waiting on a table ----------

type Waiting = { messageId: string; rows: Row[] }
const scans = new Map<string, { size: number; waiting: Waiting | null }>()

/** What a person typed (a prompt or a slash command), as opposed to tool results and harness notes. */
function isTyped(content: unknown): boolean {
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .filter((block: { type?: string }) => block?.type === 'text')
            .map((block: { text?: string }) => block.text ?? '')
            .join('\n')
        : ''
  if (/<command-name>/.test(text)) return true
  const clean = text.replace(/<(system-reminder|local-command-caveat)>[\s\S]*?<\/\1>/g, '').trim()
  return clean.length > 0 && !clean.startsWith('<')
}

/** The Decision pass table a session's last message ends on, when nobody has answered it since. */
function waitingTable(sessionId: string): Waiting | null {
  const file = locate(sessionId)
  if (!file) return null
  const size = statSync(file).size
  const known = scans.get(sessionId)
  if (known && known.size === size) return known.waiting

  const length = Math.min(size, TAIL_BYTES)
  const buffer = Buffer.alloc(length)
  const fd = openSync(file, 'r')
  try {
    readSync(fd, buffer, 0, length, size - length)
  } finally {
    closeSync(fd)
  }
  let last: { at: number; id: string; text: string } | null = null
  let lastTyped = -1
  let index = 0
  for (const raw of buffer.toString('utf8').split('\n')) {
    let line: { type?: string; uuid?: string; isSidechain?: boolean; isMeta?: boolean; message?: { content?: unknown } }
    try {
      line = JSON.parse(raw)
    } catch {
      continue
    }
    index++
    if (line.isSidechain) continue
    if (line.type === 'assistant' && Array.isArray(line.message?.content)) {
      const text = (line.message!.content as { type?: string; text?: string }[])
        .filter(block => block.type === 'text')
        .map(block => block.text ?? '')
        .join('\n')
      if (text.trim()) last = { at: index, id: line.uuid ?? String(index), text }
    } else if (line.type === 'user' && !line.isMeta && isTyped(line.message?.content)) {
      lastTyped = index
    }
  }
  const rows = last && last.at > lastTyped ? decisionTable(last.text) : []
  const waiting = rows.length ? { messageId: last!.id, rows } : null
  scans.set(sessionId, { size, waiting })
  return waiting
}

const safe = (text: string) => text.replace(/[^A-Za-z0-9_.-]+/g, '_')

// ---------- harvested rows ----------

type Harvested = {
  qid: string
  story: string | number
  storyTitle?: string
  storyUrl?: string
  kind?: 'decision' | 'question' | 'assumption'
  ref?: string
  question?: string
  class?: string
  proposedDefault?: string
  owner?: string
  ownerBasis?: string
  source?: string
  origin?: 'spec' | 'item'
  active?: boolean
  firstSeen?: string
}

type HarvestBoard = {
  questions: Harvested[]
  harvestedAt?: string
  previousHarvestedAt?: string | null
  lastMerge?: { added: number; refreshed: number; closed: number }
}

function readHarvest(p: Project): HarvestBoard {
  const file = join(harvestDir(p), 'board.json')
  if (!existsSync(file)) return { questions: [] }
  try {
    const board = JSON.parse(readFileSync(file, 'utf8')) as Omit<HarvestBoard, 'questions'> & { questions?: Record<string, Harvested> }
    return { ...board, questions: Object.values(board.questions ?? {}).filter(q => q.active !== false) }
  } catch (caught) {
    logError(`${p.config.id}: refinement board.json`, caught)
    return { questions: [] }
  }
}

// ---------- the view ----------

const harvesting = new Map<string, Promise<void>>()
const harvestErrors = new Map<string, string>()

function terminalOf(p: Project, key: string) {
  return listTerminals(p).find(t => t.key === key)
}

/** Where a group's answers go, and whether they can go now. */
function routeOf(p: Project, key: string, canStart: boolean): Pick<RefineGroup, 'target' | 'how' | 'blocked'> {
  const terminal = terminalOf(p, key)
  if (terminal?.isAlive) {
    if (terminal.state === 'working') return { target: key, how: 'type', blocked: 'Claude is working in that chat; send when its turn ends' }
    if (terminal.prompt) return { target: key, how: 'type', blocked: 'That chat is showing a choice; answer it first' }
    return { target: key, how: 'type' }
  }
  if (p.saved.sessions[key]) return { target: key, how: 'resume' }
  return canStart ? { target: key, how: 'start' } : { target: key, how: 'start', blocked: 'No chat to send to' }
}

export function refinementView(p: Project): RefineView {
  const store = loadStore(p)
  const stories = new Map((p.saved.board?.stories ?? []).map(story => [String(story.id), story]))
  const questions: RefineQuestion[] = []
  const groups: RefineGroup[] = []
  const waitingStories = new Set<string>()

  for (const [key, sessionId] of Object.entries(p.saved.sessions)) {
    const waiting = waitingTable(sessionId)
    if (!waiting) continue
    const ticket = isTicketKey(key) ? key.replace(/-shell$/, '') : null
    if (!ticket) continue
    const story = ticket ? stories.get(ticket) : undefined
    const group = `session:${key}`
    if (ticket) waitingStories.add(ticket)
    const title = story?.title ?? (ticket ? `Work item ${ticket}` : `The ${key} chat`)
    groups.push({ group, story: ticket ? Number(ticket) : null, storyTitle: title, origin: 'session', ...routeOf(p, key, false) })
    for (const row of waiting.rows) {
      questions.push({
        qid: `s.${safe(key)}.${safe(waiting.messageId.slice(0, 8))}.${safe(row.ref)}`,
        group,
        story: ticket ? Number(ticket) : null,
        storyTitle: title,
        ref: row.ref,
        kind: 'decision',
        question: row.question,
        class: row.class,
        proposed: row.proposed,
        ...ownerFor(row.class),
        source: `waiting in the ${ticket ?? key} chat`,
        origin: 'session',
      })
    }
  }

  const harvest = readHarvest(p)
  const byStory = new Map<string, Harvested[]>()
  for (const q of harvest.questions) {
    const id = String(q.story)
    // Only your tickets; and a story whose chat is waiting on its own table answers there, so its older rows wait.
    if (!stories.has(id) || waitingStories.has(id)) continue
    byStory.set(id, [...(byStory.get(id) ?? []), q])
  }
  for (const [id, list] of byStory) {
    const group = `story:${id}`
    const route = routeOf(p, id, true)
    groups.push({ group, story: Number(id), storyTitle: list[0]!.storyTitle ?? `Work item ${id}`, origin: 'harvest', ...route })
    for (const q of list) {
      questions.push({
        qid: `h.${safe(q.qid)}`,
        group,
        story: Number(id),
        storyTitle: q.storyTitle ?? `Work item ${id}`,
        ref: q.ref ?? '?',
        kind: q.kind ?? 'question',
        question: q.question ?? '',
        class: q.class ?? '',
        proposed: q.proposedDefault ?? '',
        owner: q.owner ?? PRODUCT_OWNER,
        ownerBasis: q.ownerBasis ?? '',
        source: q.source ?? '',
        origin: q.origin ?? 'item',
        url: q.storyUrl?.startsWith('https://') ? q.storyUrl : undefined,
        // Added by the latest refresh; on the very first harvest every row is new, so none is marked.
        isNew: Boolean(harvest.previousHarvestedAt && q.firstSeen && q.firstSeen === harvest.harvestedAt),
      })
    }
  }

  return {
    questions,
    groups,
    answers: store.answers,
    sent: store.sent,
    harvest: {
      isAvailable: existsSync(join(p.config.repoPath, HARVEST_SCRIPT)),
      harvestedAt: harvest.harvestedAt,
      lastMerge: harvest.previousHarvestedAt ? harvest.lastMerge : undefined,
      isHarvesting: harvesting.has(p.config.id),
      error: harvestErrors.get(p.config.id),
    },
  }
}

// ---------- answers ----------

const VERDICTS: RefineVerdict[] = ['agree', 'answer', 'defer', 'drop']
const field = (value: unknown, max = 4000) => (typeof value === 'string' ? value.trim().slice(0, max) : '')

export function setAnswer(p: Project, qid: string, body: unknown): RefineView {
  const view = refinementView(p)
  if (!view.questions.some(q => q.qid === qid)) throw new Error('That question is no longer open: refresh the board')
  const input = (body ?? {}) as Record<string, unknown>
  const verdict = input.verdict as RefineVerdict
  if (!VERDICTS.includes(verdict)) throw new Error('Pick agree, our answer, defer or drop')
  const answer: RefineAnswer = {
    verdict,
    text: field(input.text),
    deferTo: verdict === 'defer' ? field(input.deferTo, 120) : '',
    decidedBy: verdict === 'defer' ? '' : field(input.decidedBy, 120),
    at: new Date().toISOString(),
  }
  if (verdict === 'answer' && !answer.text) throw new Error('Type the answer first')
  if (verdict === 'defer' && !answer.deferTo) throw new Error('Name the person who owes the answer')
  if ((verdict === 'agree' || verdict === 'answer') && !answer.decidedBy) throw new Error('Say who made the call, so the spec records it')
  const store = loadStore(p)
  store.answers[qid] = answer
  saveStore(p, store)
  return refinementView(p)
}

export function clearAnswer(p: Project, qid: string): RefineView {
  const store = loadStore(p)
  delete store.answers[qid]
  saveStore(p, store)
  return refinementView(p)
}

// ---------- sending ----------

const oneLine = (text: string) => text.replace(/\s*\n+\s*/g, ' ').trim()

/** One row's reply, in the Decision pass's own words: "D1 agree", "D2 <answer>", "D3 ask <person>, deferred", "D4 drop". */
function replyOf(q: RefineQuestion, a: RefineAnswer): string {
  const note = a.text ? `: ${oneLine(a.text)}` : ''
  switch (a.verdict) {
    case 'agree':
      return `${q.ref} agree (decided by ${a.decidedBy})${note}`
    case 'answer':
      return `${q.ref} ${oneLine(a.text)} (decided by ${a.decidedBy})`
    case 'defer':
      return `${q.ref} ask ${a.deferTo}, deferred${note}`
    case 'drop':
      return `${q.ref} drop${note}`
  }
}

/** The message a group's answers go out as. Nothing is sent: this is what Preview shows. */
export function messageFor(p: Project, group: string): { group: RefineGroup; text: string; count: number; missing: string[] } {
  const view = refinementView(p)
  const target = view.groups.find(g => g.group === group)
  if (!target) throw new Error('Nothing is waiting in that group any more: refresh the board')
  const rows = view.questions.filter(q => q.group === group)
  const answered = rows.filter(q => view.answers[q.qid])
  const missing = rows.filter(q => !view.answers[q.qid]).map(q => q.ref)
  const day = new Date().toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' })
  const lines = answered.map(q => replyOf(q, view.answers[q.qid]!))
  let text: string
  if (target.origin === 'session') {
    text = [
      `Answers from refinement, ${day}. Record each row as decided by the person named; a deferred row stays in Open questions with that owner.`,
      ...lines,
      ...(missing.length ? [`Not settled in refinement, keep them open and ask me again: ${missing.join(', ')}`] : []),
    ].join('\n')
  } else {
    text = `/local:refinement-qa writeback AB#${target.story} — answers from refinement, ${day}: ${lines.join(' · ')}`
  }
  return { group: target, text, count: answered.length, missing }
}

export async function sendGroup(p: Project, group: string): Promise<RefineView> {
  const { group: target, text, count, missing } = messageFor(p, group)
  if (target.blocked) throw new Error(target.blocked)
  if (count === 0) throw new Error('Answer at least one row first')
  // A waiting Decision pass wants every row; sending half would make it ask again for the rest.
  if (target.origin === 'session' && missing.length) throw new Error(`Answer every row first: ${missing.join(', ')} still open`)
  if (target.how === 'type') sendLine(p, target.target, text)
  // A reopened or new chat takes the message as its first prompt, on its command line: keep it one line.
  else await openTerminal(p, target.target, { prompt: oneLine(text) })
  const store = loadStore(p)
  store.sent = [{ group, story: target.story, target: target.target, at: new Date().toISOString(), text, count }, ...store.sent].slice(0, SENT_KEPT)
  saveStore(p, store)
  return refinementView(p)
}

// ---------- harvesting ----------

const nodeBinary = () => (/electron|sprinter/i.test(basename(process.execPath)) ? 'node' : process.execPath)

/** Runs the repo's harvester, which merges the open questions it finds into board.json. */
export function harvest(p: Project): Promise<void> {
  const running = harvesting.get(p.config.id)
  if (running) return running
  const script = join(p.config.repoPath, HARVEST_SCRIPT)
  if (!existsSync(script)) return Promise.reject(new Error(`This repo has no harvester (${HARVEST_SCRIPT})`))
  // Reading only your stories' specs is quicker, and leaves everyone else's rows in board.json as they were.
  const mine = myStoryIds(p)
  const args = mine.length ? [script, '--only', mine.join(',')] : [script]
  const work = new Promise<void>((resolve, reject) => {
    execFile(nodeBinary(), args, { cwd: p.config.repoPath, timeout: 5 * 60_000, maxBuffer: 16 << 20 }, (error, _stdout, stderr) => {
      if (error) {
        const why = stderr.trim().split('\n').filter(Boolean).pop() ?? error.message
        harvestErrors.set(p.config.id, why)
        logError(`${p.config.id}: refinement harvest`, why)
        reject(new Error(why))
        return
      }
      harvestErrors.delete(p.config.id)
      resolve()
    })
  }).finally(() => harvesting.delete(p.config.id))
  harvesting.set(p.config.id, work)
  return work
}
