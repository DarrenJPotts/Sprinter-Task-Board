export type Task = {
  id: number
  title: string
  state: string
  remaining: number
  completed: number
}

export type Pr = {
  id: number
  title: string
  branch: string
  isDraft: boolean
  url: string
  /** Lowest reviewer vote: -10 rejected, -5 waiting, 0 none, 5/10 approved. */
  vote: number
  isCompleted: boolean
  /** Active review threads with a comment from someone other than the author. */
  openThreads: number
}

/** The checks a PR's builds report: none set up (or none started), still running, all passed, or one failed. */
export type Checks = 'none' | 'running' | 'pass' | 'fail'

/** One of your own PRs, for the PR view: linked to a story or not. */
export type MyPr = Pr & {
  /** The branch it merges into. */
  target: string
  /** Read from the branch: a spec, an implementation, or a ship PR into an environment branch. */
  kind: 'spec' | 'impl' | 'ship' | 'other'
  /** The work item it belongs to, from its branch name or its links. */
  storyId?: number
  approvals: number
  changesAsked: number
  checks: Checks
  createdAt: string
  closedAt?: string
}

export type Story = {
  id: number
  type: string
  title: string
  column: string
  state: string
  tags: string[]
  tier?: string
  points?: number
  priority: number
  rank: number
  isOffSprint: boolean
  iteration: string
  url: string
  tasks: Task[]
  prs: Pr[]
}

/** The current sprint or iteration; `start` and `finish` are empty when the tracker has none. */
export type Sprint = { name: string; path: string; start: string; finish: string }

/** `columns` are the tracker board's own columns, in its order. */
export type Board = {
  sprint: Sprint
  stories: Story[]
  columns: string[]
  fetchedAt: number
  /** Your open PRs and those completed lately; absent on a board saved before the PR view. */
  prs?: MyPr[]
}

export type TrackerKind = 'ado' | 'github'
export type Workflow = 'aidlc' | 'plain'
export type WorkflowChoice = 'auto' | Workflow

export type ProjectSummary = { id: string; name: string; tracker: TrackerKind }

/** What the New project form sends. */
export type NewProject = {
  name: string
  repoPath: string
  baseRef: string
  tracker: TrackerKind
  workflow: WorkflowChoice
  ado?: { org: string; project: string; repo: string; tenant: string; areaPath: string; team: string }
  github?: { repo: string; projectNumber?: number }
}

export type When = 'today' | 'week' | 'next' | 'later'

export type Prefs = {
  /** Saved moves on the Plan view, by work-item id. */
  when: Record<string, When>
  /** Starred ids, in the order starred. */
  pinned: number[]
}

/** What the planner's own JSON says about a story, when one exists for the sprint. */
export type PlanHint = { cmd?: string; why?: string; when?: When; step?: number }

export type TerminalState = 'working' | 'asking' | 'idle' | 'exited'

export type TerminalInfo = {
  /** A work-item id, `<id>-shell` for its plain shell, or `planner` for the repo-root terminal. */
  key: string
  isAlive: boolean
  cwd: string
  startedAt: number
  state: TerminalState
  /** Claude is asking something, or has finished its turn since you last typed. */
  needsYou: boolean
  /** The choice Claude is waiting on, when it is asking one. */
  prompt?: ChatPrompt
  /** Claude was typed in but has not drawn its screen yet: the terminal shows only the shell for now. */
  isBooting?: boolean
}

/** Where a terminal that was asked for, and is not running yet, has got to. */
export type OpeningPhase = 'queued' | 'worktree' | 'starting'

/** A question Claude Code shows with numbered options, as read off its screen. */
export type ChatPrompt = {
  question: string
  options: string[]
  /** The option the cursor is on now. */
  selected: number
  /** The option that takes your own words ("Type something."), if there is one. */
  typed?: number
  /** Each option's description, '' for none; absent when no option has one. */
  details?: string[]
  /** The box Claude shows beside the list for the highlighted option (AskUserQuestion's preview). */
  preview?: string
  /** The form's tab row when Claude asks several questions at once, e.g. "☒ D3 Scope   ☐ D4 Endings   ✔ Submit". */
  header?: string
}

/** Tokens a ticket's Claude session has used, from its transcript. */
export type TokenUsage = {
  /** Uncached input. */
  input: number
  /** Input written to the prompt cache (billed above plain input). */
  cacheWrite: number
  /** Input read back from the cache (billed at a tenth of plain input). */
  cacheRead: number
  output: number
  /** API requests, one per model step. */
  turns: number
  /** input + cacheWrite + output since midnight. */
  today: number
  lastAt?: string
}

/** A background shell command or agent a Claude session started, as its transcript records it. */
export type BgTask = {
  id: string
  kind: 'shell' | 'agent'
  description: string
  /** running, completed, failed, killed: whatever the completion notice said. */
  status: string
  startedAt?: string
  /** When an agent was last sent back to work (SendMessage), so a later process owns it again. */
  resumedAt?: string
  endedAt?: string
  summary?: string
  outputFile?: string
}

/** A saved Claude session of the project: what it is, and whether it can be resumed. */
export type SessionInfo = {
  key: string
  sessionId: string
  hasTranscript: boolean
  lastAt?: string
  tokens?: number
}

/** One failure for the debug log: from the server, or from the page's own calls. */
export type LogEntry = { at: number; side: 'server' | 'page'; source: string; message: string }

export type HealthCheck = {
  name: string
  isOk: boolean
  detail: string
  /** The command or step that fixes it. */
  fix?: string
  /** Needed only for some projects (a tracker's CLI), so a miss is not a problem on its own. */
  isOptional?: boolean
}

/**
 * A pinned chat: a named Claude terminal at the repo root, opened from the pin bar.
 * `resume` keeps one conversation and sends the prompt only the first time;
 * `fresh` starts a new conversation with the prompt on every press.
 */
export type Pin = {
  key: string
  label: string
  icon: string
  /** `{sprint}` becomes the current sprint's name. */
  prompt: string
  mode: 'resume' | 'fresh'
  /** Floats in that view's corner instead of sitting on the pin bar, e.g. a re-plan on the Plan. */
  view?: BoardView
}

/** The ways the board can be shown. */
export type BoardView = 'board' | 'plan' | 'prs' | 'refine'

/** The machine-wide lock heavy check runs take turns on: the first in the queue holds it. */
export type HeavyStatus = {
  queue: { lane: string; what: string; since: string; deadline?: string }[]
  /** The latest lines of heavy.log, newest first. */
  recent: string[]
}

/** A PR someone else opened, waiting for review. */
export type ReviewPr = {
  id: number
  title: string
  author: string
  createdAt: string
  isDraft: boolean
  /** Reviewer votes of 10 (approved) or 5 (approved with suggestions). */
  approvals: number
  /** Votes asking for changes: -5 waiting on author, -10 rejected. */
  changesAsked: number
  url: string
}

export type Settings = {
  name: string
  repoPath: string
  baseRef: string
  useWorktrees: boolean
  shell: string
  claudeCommand: string
  tracker: TrackerKind
  ado?: NewProject['ado']
  github?: NewProject['github']
  workflow: WorkflowChoice
  commandTemplate: string
  syncTasksCommand: string
  focusHoursPerDay: number
  pins: Pin[]
}

export type Snapshot = {
  /** Terminals asked for and not running yet, by key. */
  opening: Record<string, OpeningPhase>
  board: Board | null
  prefs: Prefs
  hints: Record<string, PlanHint>
  terminals: TerminalInfo[]
  /** Token use per terminal key that has a Claude session. */
  usage: Record<string, TokenUsage>
  /** Terminal keys whose last screen is saved, shown when they are not running. */
  scrollback: string[]
  /** Terminal keys with a Claude conversation that Resume can reopen. */
  resumable: string[]
  /** Your names for tabs, by terminal key. */
  names: Record<string, string>
  sessions: SessionInfo[]
  /** Background tasks per terminal key, newest first. */
  tasks: Record<string, BgTask[]>
  /** Ticket ids that have a worktree on disk. */
  worktrees: string[]
  error?: string
  isRefreshing: boolean
  /** The project this snapshot is for, and every project there is. */
  project: ProjectSummary
  projects: ProjectSummary[]
  workflow: Workflow
  commandTemplate: string
  /** Run from a ticket whose stage tasks lag its column; empty hides the button. `{id}` is filled in. */
  syncTasksCommand: string
  /** Hours a working day holds, for the sprint load bar. */
  focusHoursPerDay: number
  pins: Pin[]
  /** Other people's active PRs, for the reviewer. */
  reviews: ReviewPr[]
  heavy: HeavyStatus
  /** Changes with every UI build; an open page that sees a new one reloads itself. */
  buildId: string
  /** Time worked in each ticket's chat, and how much of it is not yet logged on the board. */
  time: Record<string, ChatTime>
  launched: Launched
}

export type ChatTime = { activeMs: number; unloggedMs: number }

/** Ticket sessions a chat started through the API; the page opens a tab for each new batch. */
export type Launched = { seq: number; keys: string[] }

/** One ticket and the command its next step runs, as the API lists it for a chat to choose from. */
export type NextStep = {
  id: number
  title: string
  column: string
  stage: string
  command: string
  isRunning: boolean
  /** It has a conversation from before, which a start with `resume` reopens. */
  hasConversation: boolean
  isOffSprint: boolean
}

/** One hunk of a file change in unified-diff form: each line starts with ' ', '-' or '+'. */
export type Hunk = {
  /** First line number on each side; 0 when not known yet (the edit has not run). */
  oldStart: number
  newStart: number
  lines: string[]
}

/** What an edit tool changes in a file, so the chat can show it as a diff. */
export type FileChange = {
  file: string
  /** A new file, or a whole file written over; else an edit of part of one. */
  mode: 'create' | 'rewrite' | 'edit'
  hunks: Hunk[]
  /** Lines were left out to keep the chat light. */
  isClipped?: boolean
}

/** One entry of a chat's conversation, as the chat view shows it. */
export type ChatItem =
  | { kind: 'user'; id: string; at?: string; text: string }
  | { kind: 'assistant'; id: string; at?: string; text: string }
  | { kind: 'tool'; id: string; at?: string; name: string; summary: string; isBackground?: boolean; change?: FileChange }
  | { kind: 'result'; id: string; toolUseId: string; text: string; isError?: boolean; change?: FileChange }
  | { kind: 'notice'; id: string; at?: string; text: string }

/** A slice of a chat's conversation: what was written from byte `from` up to `next`. */
export type ChatPage = {
  items: ChatItem[]
  /** Where to ask from next time. */
  next: number
  /** True when older conversation was left out of the first read. */
  isCut: boolean
  /** False when the chat has no conversation saved yet. */
  hasTranscript: boolean
}

/** How the room settled one refinement question. */
export type RefineVerdict = 'agree' | 'answer' | 'defer' | 'drop'

/** One open question or undecided decision on the Refinement board. */
export type RefineQuestion = {
  qid: string
  /** Questions answered together and sent in one message: a session's table, or a story's harvested rows. */
  group: string
  story: number | null
  storyTitle: string
  /** The row's own id in its table (D1, D-3, C-1…), used verbatim in the reply. */
  ref: string
  kind: 'decision' | 'question' | 'assumption'
  question: string
  class: string
  proposed: string
  owner: string
  ownerBasis: string
  /** Where it came from, for the reader: "waiting in 53892's chat", or a spec file and line. */
  source: string
  origin: 'session' | 'spec' | 'item'
  url?: string
  /** First found by the latest refresh. */
  isNew?: boolean
}

export type RefineAnswer = {
  verdict: RefineVerdict
  /** The answer (answer), a note (agree, drop) or what the owner needs to answer (defer). */
  text: string
  /** Who owes the answer, for a deferral. */
  deferTo: string
  /** Who made the call, so the spec can record "decided by <name>". */
  decidedBy: string
  at: string
}

/** A group's answers on their way: to a session that is waiting, or to a story's write-back. */
export type RefineGroup = {
  group: string
  story: number | null
  storyTitle: string
  origin: 'session' | 'harvest'
  /** The terminal the answers go to. */
  target: string
  /** What sending does: type into a running chat, reopen the conversation with it, or start a new chat. */
  how: 'type' | 'resume' | 'start'
  /** Why it cannot be sent right now, if it cannot. */
  blocked?: string
}

export type RefineSent = { group: string; story: number | null; target: string; at: string; text: string; count: number }

export type RefineView = {
  questions: RefineQuestion[]
  groups: RefineGroup[]
  answers: Record<string, RefineAnswer>
  sent: RefineSent[]
  harvest: {
    /** False when the repo carries no harvest script. */
    isAvailable: boolean
    harvestedAt?: string
    /** What the latest refresh changed; absent after the first harvest, when everything was new. */
    lastMerge?: { added: number; refreshed: number; closed: number }
    isHarvesting: boolean
    error?: string
  }
}
