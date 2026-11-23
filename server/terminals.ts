import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import type { WriteStream } from 'node:fs'
import { join } from 'node:path'

import pty from '@lydell/node-pty'
import type { IPty } from '@lydell/node-pty'
import type { WebSocket } from 'ws'

import type { OpeningPhase, TerminalInfo } from '../shared/types.js'
import { plain, terminalState } from './attention.js'
import type { Screen } from './prompt.js'
import { newScreen, readPrompt, screenLines } from './prompt.js'
import type { Project } from './projects.js'
import { saveState } from './projects.js'
import { heavyRules } from './heavy.js'
import { hasTranscript } from './usage.js'

// Enough scrollback that a reopened tab shows where the conversation stands.
const SCROLLBACK_BYTES = 400_000
const TAIL_CHARS = 4000
// Each terminal's output is also written to disk, so a tab still shows its last screen after
// the server restarts. A log past this size is cut back to its newest scrollback on the next open.
const LOG_MAX_BYTES = 2_000_000

type Terminal = {
  project: string
  key: string
  pty: IPty
  cwd: string
  startedAt: number
  isAlive: boolean
  scrollback: string
  clients: Set<WebSocket>
  /** Each attached window's size; the terminal runs at the smallest, so none of them wraps it. */
  sizes: Map<WebSocket, { cols: number; rows: number }>
  cols: number
  rows: number
  isClaude: boolean
  lastOutputAt: number
  lastInputAt: number
  /** The latest output as plain text, for spotting a question on screen. */
  tail: string
  /** What the terminal shows now, drawn as a window would, for reading a question's options. */
  screen: Screen
  log: WriteStream
  /** Output not yet sent to the windows, and the timer that will send it. */
  pending: string
  flush: NodeJS.Timeout | null
  /** When the chat view last moved a question's cursor without answering it. */
  movedAt?: number
  /** Claude has drawn its screen at least once since this terminal started. */
  hasDrawn?: boolean
}

// Moving a question's cursor makes Claude repaint, which reads as work for a few seconds; the question is
// still on screen, so for this long after a move it is read off the screen regardless.
const MOVED_MS = 5_000

// Keyed `<project>/<key>`: two projects may both have an issue 12.
const terminals = new Map<string, Terminal>()
const slot = (p: Project, key: string) => `${p.config.id}/${key}`

// Terminals asked for and not running yet. Cutting a worktree can take a minute, with no terminal to show.
const opening = new Map<string, OpeningPhase>()

/** Marks terminals that will open one after another, so each shows as waiting until its turn. */
export function queueOpen(p: Project, keys: string[]) {
  for (const key of keys) if (!terminals.get(slot(p, key))?.isAlive) opening.set(slot(p, key), 'queued')
}

export function listOpening(p: Project): Record<string, OpeningPhase> {
  const prefix = `${p.config.id}/`
  return Object.fromEntries([...opening].filter(([at]) => at.startsWith(prefix)).map(([at, phase]) => [at.slice(prefix.length), phase]))
}

// Claude Code's own screen: its banner, its input box's rule, its footer or its trust question. Until one
// shows, the terminal holds only the shell that Claude was typed into.
const CLAUDE_UP = /Claude Code|for shortcuts|esc to interrupt|trust (this|the files)|─{20}/i
// A Claude that has not drawn by now has likely failed to start; its terminal shows why.
const BOOT_MS = 30_000

const logDir = (p: Project) => join(p.config.dataDir, 'scrollback')
const logPath = (p: Project, key: string) => join(logDir(p), `${key}.log`)

/** The newest stretch of a terminal's saved output, or '' when it has none. */
export function savedScrollback(p: Project, key: string): string {
  const file = logPath(p, key)
  if (!existsSync(file)) return ''
  return readFileSync(file, 'utf8').slice(-SCROLLBACK_BYTES)
}

/** Terminal keys with output saved on disk. */
export function scrollbackKeys(p: Project): string[] {
  if (!existsSync(logDir(p))) return []
  return readdirSync(logDir(p))
    .filter(name => name.endsWith('.log'))
    .map(name => name.slice(0, -4))
}

function openLog(p: Project, key: string): WriteStream {
  mkdirSync(logDir(p), { recursive: true })
  const file = logPath(p, key)
  if (existsSync(file) && statSync(file).size > LOG_MAX_BYTES) writeFileSync(file, savedScrollback(p, key))
  return createWriteStream(file, { flags: 'a' })
}

// Variables a Claude Code session sets for its own children. Sprinter's server is often started
// from one, and a Claude started with them inherited thinks it is a child session: it stops saving
// its transcript (so it cannot be resumed or counted) and talks to the parent's host instead.
const INHERITED = /^(CLAUDECODE|CLAUDE_.*|ANTHROPIC_BASE_URL|ANTHROPIC_AUTH_TOKEN)$/

/** The server's environment without the variables of a Claude session it may have been started from. */
function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined && !INHERITED.test(name)) env[name] = value
  return env
}

/** Runs the terminal at the smallest size any attached window has, as tmux does. */
function fitToClients(terminal: Terminal) {
  if (!terminal.isAlive || terminal.sizes.size === 0) return
  const sizes = [...terminal.sizes.values()]
  const cols = Math.max(20, Math.min(...sizes.map(s => s.cols)))
  const rows = Math.max(5, Math.min(...sizes.map(s => s.rows)))
  if (cols === terminal.cols && rows === terminal.rows) return
  terminal.cols = cols
  terminal.rows = rows
  terminal.pty.resize(cols, rows)
  terminal.screen.resize(cols, rows)
}

/** A one-column wiggle: a full-screen program (Claude Code's TUI) repaints on any resize. */
function redraw(terminal: Terminal) {
  if (!terminal.isAlive) return
  const { cols, rows } = terminal
  terminal.pty.resize(Math.max(20, cols - 1), rows)
  setTimeout(() => terminal.isAlive && terminal.pty.resize(cols, rows), 60)
}

export function git(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, timeout: 120_000 }, (error, stdout, stderr) =>
      error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout.trim()),
    )
  })
}

export const isTicketKey = (key: string) => /^\d+(-shell)?$/.test(key)

// A ticket's plain shell (`<id>-shell`) shares the ticket's worktree.
const ticketOf = (key: string) => key.replace(/-shell$/, '')
const worktreeDir = (p: Project) => join(p.config.dataDir, 'worktrees')
const worktreePath = (p: Project, key: string) => join(worktreeDir(p), ticketOf(key))

export const worktreeKeys = (p: Project) => (existsSync(worktreeDir(p)) ? readdirSync(worktreeDir(p)) : [])

/** The folder a ticket works in: its own worktree off the base, or the repo itself. */
async function workdir(p: Project, key: string): Promise<string> {
  const { config } = p
  if (!config.repoPath) throw new Error('This project has no repo folder set: add it in Setup')
  // Pins work at the repo root; only tickets (numeric ids) get a worktree of their own.
  if (!isTicketKey(key) || !config.useWorktrees) return config.repoPath

  const path = worktreePath(p, key)
  if (!existsSync(path)) {
    mkdirSync(worktreeDir(p), { recursive: true })
    const [remote, ...branch] = config.baseRef.split('/')
    if (remote && branch.length > 0) await git(['fetch', remote, branch.join('/')], config.repoPath)
    // Detached: the work's own branch is cut by whatever runs in it.
    await git(['worktree', 'add', '--detach', path, config.baseRef], config.repoPath)
  }
  // Claude asks in every new folder which of the repo's MCP servers to use, and keeps the answer in the
  // git-ignored .claude/settings.local.json. A worktree starts with the repo's own answer instead.
  const local = join(config.repoPath, '.claude', 'settings.local.json')
  const copy = join(path, '.claude', 'settings.local.json')
  if (existsSync(local) && !existsSync(copy)) {
    mkdirSync(join(path, '.claude'), { recursive: true })
    copyFileSync(local, copy)
  }

  return path
}

// The chat shows each edit as a diff; a line from Claude just before it says what the diff is for. Claude
// Code records a conversation's system prompt on its first turn, so a chat started before this keeps its own.
const NARRATE =
  'Someone may be watching this session to follow along. Before each file edit or write, say in one short plain sentence what you are changing and why.'

/**
 * Quotes a prompt as one argument for the terminal's shell. Windows PowerShell 5.1 strips
 * double quotes when it hands an argument to a program, so they go in escaped as \" there.
 */
function quote(text: string, shell: string) {
  const single = text.replace(/'/g, "''")
  if (/pwsh/i.test(shell)) return `'${single}'`
  if (/powershell/i.test(shell)) return `'${single.replace(/"/g, '\\"')}'`

  return `'${text.replace(/'/g, `'\\''`)}'`
}

function broadcast(terminal: Terminal, message: object) {
  const text = JSON.stringify(message)
  for (const client of terminal.clients) client.send(text)
}

function info(t: Terminal): TerminalInfo {
  let { state, needsYou } = terminalState({ ...t, now: Date.now() })
  const isJustMoved = t.isAlive && t.movedAt !== undefined && Date.now() - t.movedAt < MOVED_MS
  const prompt = state === 'asking' || isJustMoved ? readPrompt(screenLines(t.screen)) : undefined
  if (prompt && isJustMoved) ({ state, needsYou } = { state: 'asking', needsYou: true })

  if (t.isClaude && !t.hasDrawn && CLAUDE_UP.test(screenLines(t.screen).join('\n'))) t.hasDrawn = true
  const isBooting = t.isAlive && t.isClaude && !t.hasDrawn && Date.now() - t.startedAt < BOOT_MS

  return { key: t.key, isAlive: t.isAlive, cwd: t.cwd, startedAt: t.startedAt, state, needsYou, ...(prompt && { prompt }), ...(isBooting && { isBooting }) }
}

export function listTerminals(p: Project): TerminalInfo[] {
  return [...terminals.values()].filter(t => t.project === p.config.id).map(info)
}

/**
 * Opens a ticket's terminal: a shell in its worktree with Claude Code typed into it.
 * The first open starts a new conversation under a fixed session id with `prompt`;
 * every later open resumes that conversation, so the ticket keeps its context.
 */
export async function openTerminal(
  p: Project,
  key: string,
  options: { prompt?: string; isShellOnly?: boolean; isPromptOnlyIfNew?: boolean },
): Promise<TerminalInfo> {
  const { config, saved } = p
  const running = terminals.get(slot(p, key))
  if (running?.isAlive) return info(running)

  const at = slot(p, key)
  opening.set(at, isTicketKey(key) && config.useWorktrees && !existsSync(worktreePath(p, key)) ? 'worktree' : 'starting')
  let cwd: string
  try {
    cwd = await workdir(p, key)
  } finally {
    opening.delete(at)
  }
  const shell = pty.spawn(config.shell, [], {
    name: 'xterm-256color',
    cols: 120,
    rows: 32,
    cwd,
    env: { ...cleanEnv(), HQ_PROJECT: config.id, HQ_TICKET: ticketOf(key) },
  })
  const terminal: Terminal = {
    project: config.id,
    key,
    pty: shell,
    cwd,
    startedAt: Date.now(),
    isAlive: true,
    scrollback: running?.scrollback ?? savedScrollback(p, key),
    clients: running?.clients ?? new Set(),
    sizes: running?.sizes ?? new Map(),
    cols: 120,
    rows: 32,
    isClaude: !options.isShellOnly,
    lastOutputAt: Date.now(),
    lastInputAt: Date.now(),
    tail: '',
    screen: newScreen(120, 32),
    log: openLog(p, key),
    pending: '',
    flush: null,
  }
  terminals.set(slot(p, key), terminal)
  if (terminal.scrollback) {
    // A line between the old screen and the new run, so the restart is visible in the history.
    const mark = `\r\n\x1b[2m── reopened ${new Date().toLocaleString()} ──\x1b[0m\r\n`
    terminal.scrollback += mark
    terminal.log.write(mark)
  }

  shell.onData(data => {
    terminal.scrollback = (terminal.scrollback + data).slice(-SCROLLBACK_BYTES)
    terminal.tail = (terminal.tail + plain(data)).slice(-TAIL_CHARS)
    terminal.screen.write(data)
    terminal.lastOutputAt = Date.now()
    terminal.log.write(data)
    terminal.pending += data
    // Claude Code repaints its whole screen by clearing it first; sent in pieces, the page would draw
    // the blank in between. A few milliseconds is enough to keep a repaint in one message.
    terminal.flush ??= setTimeout(() => {
      terminal.flush = null
      const chunk = terminal.pending
      terminal.pending = ''
      if (chunk) broadcast(terminal, { type: 'output', data: chunk })
    }, 12)
  })
  shell.onExit(() => {
    terminal.isAlive = false
    terminal.log.end()
    broadcast(terminal, { type: 'exit' })
  })

  if (!options.isShellOnly) {
    // Resume only once Claude has written the conversation: a start that never got a reply
    // leaves none, and --resume refuses an id it cannot find.
    const known = saved.sessions[key]
    let command: string
    if (known && hasTranscript(known, true)) {
      // Same conversation, so the ticket keeps its context; a new prompt goes in as the next turn.
      const prompt = options.isPromptOnlyIfNew ? undefined : options.prompt
      command = `${config.claudeCommand} --resume ${known} --append-system-prompt ${quote(`${NARRATE} ${heavyRules(key)}`, config.shell)}${prompt ? ` ${quote(prompt, config.shell)}` : ''}`
    } else {
      const id = randomUUID()
      saved.sessions[key] = id
      saveState(p)
      command = `${config.claudeCommand} --session-id ${id} --append-system-prompt ${quote(`${NARRATE} ${heavyRules(key)}`, config.shell)}${options.prompt ? ` ${quote(options.prompt, config.shell)}` : ''}`
    }
    shell.write(`${command}\r`)
  }

  return info(terminal)
}

export function attach(p: Project, key: string, socket: WebSocket) {
  const terminal = terminals.get(slot(p, key))
  if (!terminal) {
    // Not running (the server restarted, or it ended): show what it last printed, read-only.
    const saved = savedScrollback(p, key)
    socket.send(JSON.stringify(saved ? { type: 'output', data: saved } : { type: 'missing' }))
    if (saved) socket.send(JSON.stringify({ type: 'exit' }))
    socket.close()

    return
  }
  terminal.clients.add(socket)
  socket.send(JSON.stringify({ type: 'output', data: terminal.scrollback }))
  if (!terminal.isAlive) socket.send(JSON.stringify({ type: 'exit' }))

  socket.on('message', raw => {
    const message = JSON.parse(String(raw)) as { type: string; data?: string; cols?: number; rows?: number }
    if (!terminal.isAlive) return
    if (message.type === 'input' && message.data) {
      terminal.lastInputAt = Date.now()
      terminal.pty.write(message.data)
    }
    if (message.type === 'resize' && message.cols && message.rows) {
      const isFirst = !terminal.sizes.has(socket)
      terminal.sizes.set(socket, { cols: message.cols, rows: message.rows })
      fitToClients(terminal)
      // A window that just attached replayed history drawn at other widths: have the program repaint.
      if (isFirst) redraw(terminal)
    }
  })
  socket.on('close', () => {
    terminal.clients.delete(socket)
    terminal.sizes.delete(socket)
    fitToClients(terminal)
  })
}

/**
 * Types a line into a running Claude terminal, as if you had. Refused when the terminal is
 * back at its shell prompt, where the line would run as a command instead of a message.
 */
export function sendLine(p: Project, key: string, text: string) {
  const terminal = terminals.get(slot(p, key))
  if (!terminal?.isAlive) throw new Error(`${key} is not running`)
  if (!terminal.isClaude) throw new Error(`${key} is a plain shell, not a Claude chat`)
  const lastLine = terminal.tail.trimEnd().split('\n').pop() ?? ''
  // ConPTY paints the prompt without a line break, so match how the line ends, not how it starts.
  if (/PS [A-Z]:\\[^>]*>\s*$/.test(lastLine) || /[$#]\s*$/.test(lastLine)) {
    throw new Error(`Claude is not running in ${key}: it is at the shell prompt`)
  }
  terminal.lastInputAt = Date.now()
  // The message goes in as one paste, so a line break in it stays part of the message. Enter follows on
  // its own a moment later: in the same write, Claude Code reads the burst as a paste and the Enter
  // becomes a new line in its prompt instead of sending.
  terminal.pty.write(`\x1b[200~${text.replace(/\r\n?/g, '\n')}\x1b[201~`)
  setTimeout(() => terminal.isAlive && terminal.pty.write('\r'), 150)
}

/**
 * Picks option `index` of the choice Claude is showing: arrow keys from where its cursor is, then Enter,
 * as pressing them in the terminal would. The screen is read again first, so a stale page cannot pick wrong.
 */
export async function choose(p: Project, key: string, index: number, text?: string, isMoveOnly = false) {
  const terminal = terminals.get(slot(p, key))
  if (!terminal?.isAlive) throw new Error(`${key} is not running`)
  const prompt = readPrompt(screenLines(terminal.screen))
  if (!prompt) throw new Error('Claude is not showing a choice right now')
  if (!Number.isInteger(index) || index < 0 || index >= prompt.options.length) throw new Error(`There is no option ${index + 1}`)
  terminal.lastInputAt = Date.now()
  // A move only highlights the option, so its preview shows; it is not an answer.
  terminal.movedAt = isMoveOnly ? Date.now() : undefined
  // The arrow keys' code depends on the mode the program set, as it does for any terminal.
  const arrow = terminal.screen.modes.applicationCursorKeysMode ? '\x1bO' : '\x1b['
  const step = index > prompt.selected ? `${arrow}B` : `${arrow}A`
  // On "Type something." the words go in where the cursor is, then Enter sends them.
  const words = text?.trim() && index === prompt.typed && !isMoveOnly ? [text.trim()] : []
  const keys = [...Array.from({ length: Math.abs(index - prompt.selected) }, () => step), ...words, ...(isMoveOnly ? [] : ['\r'])]
  // One key at a time: a burst can be read as typed text rather than separate key presses.
  keys.forEach((k, at) => setTimeout(() => terminal.isAlive && terminal.pty.write(k), at * 60))
  // A move waits for the repaint, so the answer carries the newly highlighted option and its preview.
  if (isMoveOnly) await new Promise(resolve => setTimeout(resolve, keys.length * 60 + 250))
}

/** Esc to a Claude chat: it stops what Claude is doing, as pressing Esc in the terminal does. */
export function sendEscape(p: Project, key: string) {
  const terminal = terminals.get(slot(p, key))
  if (!terminal?.isAlive) throw new Error(`${key} is not running`)
  if (!terminal.isClaude) throw new Error(`${key} is a plain shell, not a Claude chat`)
  terminal.pty.write('\x1b')
}

export function closeTerminal(p: Project, key: string) {
  const terminal = terminals.get(slot(p, key))
  if (terminal?.isAlive) terminal.pty.kill()
  terminals.delete(slot(p, key))
}

export function closeAll() {
  for (const terminal of terminals.values()) if (terminal.isAlive) terminal.pty.kill()
  terminals.clear()
}

/**
 * Removes a finished ticket's worktree and stops its terminals. Git refuses a
 * worktree with uncommitted changes, and that refusal is passed back as is.
 */
export async function removeWorktree(p: Project, key: string) {
  const ticket = ticketOf(key)
  closeTerminal(p, ticket)
  closeTerminal(p, `${ticket}-shell`)
  const path = worktreePath(p, ticket)
  if (existsSync(path)) await git(['worktree', 'remove', path], p.config.repoPath)
}
