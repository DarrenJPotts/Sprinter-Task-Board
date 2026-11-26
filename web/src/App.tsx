import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { WHENS, isReviewWaiting, order, prLane, remainingHours, reviewThreads, shortDate, workingDaysLeft } from '../../shared/model'
import { makeRules } from '../../shared/workflow'
import type { Rules } from '../../shared/workflow'
import type { PillColor } from '../../shared/model'
import type { BgTask, BoardView, ChatTime, HeavyStatus, OpeningPhase, Pin, Prefs, ProjectSummary, Snapshot, Story, TerminalInfo, TerminalState, TokenUsage, When } from '../../shared/types'
import { api, setProject } from './api'
import { Card, Tag, itemRef } from './Card'
import { PrBoard } from './PrBoard'
import { Refinement } from './Refinement'
import { DialogHost, ask } from './Dialog'
import { useKeepOnScreen } from './onScreen'
import { SetupGuide } from './SetupGuide'
import { AddPin, DebugLog, Inbox, NewProjectForm, Setup, inboxItems, useSetupProblems } from './Panels'
import { activate, addTabs, allTabs, closeTab as closeIn, emptyPane, moveTab, openTab as openIn, panes, setRatio, zoneAt } from './layout'
import type { LayoutNode, PaneNode, SplitNode, Zone } from './layout'
import { ChatView } from './ChatView'
import { PaneTasks, Sessions, TaskOutput, Tasks } from './Sessions'
import { Terminal } from './Terminal'
import { TermSkeleton } from './Skeleton'
import { MIN_UNLOGGED, shown as inHours, TimeLog, TimeSheet } from './TimeLog'
import { Tour } from './Tour'
import { tourSteps } from './tourSteps'
import { billed, compact, usageTitle } from './tokens'

// The pin the Reviews panel drives; Setup can change its prompt and mode.
const REVIEWER = 'reviewer'
// Pin icons are drawn as black symbols, like the toolbar's own icons: a single symbol is asked for in its text
// form (U+FE0E), so the system never swaps in a colour emoji for some pins and not others.
const asGlyph = (icon: string) => {
  const bare = icon.replace(/\uFE0F/g, '')
  return [...bare].length === 1 && /\p{Extended_Pictographic}/u.test(bare) ? `${bare}\uFE0E` : icon
}

// The board and the chats each resist at their narrowest; pulled this much further they fold away to a rail.
const GRIP_W = 10
const SIDE_MIN = 320
const SIDE_FOLD_AT = 220
const BOARD_MIN = 360
const BOARD_FOLD_AT = 240

type View = BoardView
type Theme = 'auto' | 'light' | 'dark'
const NEXT_THEME: Record<Theme, Theme> = { auto: 'light', light: 'dark', dark: 'auto' }
const THEME_ICON: Record<Theme, string> = { auto: '◐', light: '☀', dark: '☾' }
const THEME_NAME: Record<Theme, string> = { auto: 'Auto (follows the system)', light: 'Light', dark: 'Dark' }

// What a chat's dot means: the four states the server reads off its terminal (server/attention.ts).
const DOT_STATES: { state: TerminalState; name: string; meaning: string }[] = [
  { state: 'working', name: 'Working', meaning: 'Claude is busy: the terminal printed something in the last few seconds.' },
  { state: 'asking', name: 'Asking you', meaning: 'Claude is waiting on a choice or a permission. Answer it in the chat.' },
  { state: 'idle', name: 'Idle', meaning: 'Quiet. If Claude answered since you last typed, its turn is over and it is your move.' },
  { state: 'exited', name: 'Ended', meaning: 'The terminal has stopped. Resume or start the session again.' },
]
const DOT_TITLE = Object.fromEntries(DOT_STATES.map(d => [d.state, `${d.name}: ${d.meaning}`])) as Record<TerminalState, string>

// Rows of tabs in a pane: 1 is one row that scrolls sideways, more wrap onto that many rows (scrolling
// down past them), and ALL_ROWS wraps and grows to show every tab.
const ALL_ROWS = 0
// A tab row is 30px with 8px under it, and the strip keeps 6px below its last row (styles.css, .pane-head .tabs).
const TAB_PITCH = 38
const TAB_GAP = 8
const TAB_PAD = 6
const rowsText = (rows: number) => (rows === ALL_ROWS ? 'All tabs, wrapped' : rows === 1 ? 'One row of tabs, scrolling sideways' : `${rows} rows of tabs`)

/** How many rows every open tab needs when wrapped: measured by wrapping them for a moment, unpainted. */
function neededRows(tabs: HTMLElement) {
  const was = tabs.className
  tabs.classList.add('wrapped', 'all-rows')
  const rows = Math.max(1, Math.round((tabs.scrollHeight - TAB_PAD + TAB_GAP) / TAB_PITCH))
  tabs.className = was
  return rows
}
const shownRows = (tabs: HTMLElement, rows: number) => (rows === ALL_ROWS ? neededRows(tabs) : rows)
/** A row count, where reaching the rows every tab needs means all of them. */
const fitRows = (tabs: HTMLElement, rows: number) => (rows > 1 && rows >= neededRows(tabs) ? ALL_ROWS : Math.max(1, rows))

/** A group's label rides with its first tab, so wrapped rows never end on a label whose tabs start the next. */
function withLabel(label: React.ReactNode, key: string, tab: React.ReactNode) {
  if (!label) return tab
  return (
    <span key={key} className="tab-lead">
      {label}
      {tab}
    </span>
  )
}

function DotLegend() {
  return (
    <div className="popover dot-legend">
      <h3>What the dots mean</h3>
      <ul>
        {DOT_STATES.map(d => (
          <li key={d.state}>
            <span className={`dot ${d.state}`} />
            <div>
              <strong>{d.name}</strong>
              <p>{d.meaning}</p>
            </div>
          </li>
        ))}
      </ul>
      <p className="muted">A pink pin or the 🔔 count means a chat needs you.</p>
    </div>
  )
}

function useSystemDark() {
  const query = window.matchMedia('(prefers-color-scheme: dark)')
  const [isDark, setIsDark] = useState(query.matches)
  useEffect(() => {
    const change = () => setIsDark(query.matches)
    query.addEventListener('change', change)
    return () => query.removeEventListener('change', change)
  }, [query])

  return isDark
}
type Lane = { name: string; color: PillColor; stories: Story[]; when?: When }

// Per-browser conveniences: which lanes are tucked away and how wide the side panel is.
function useLocal<T>(key: string, initial: T): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key)
      return raw === null ? initial : (JSON.parse(raw) as T)
    } catch {
      return initial
    }
  })
  const set = useCallback(
    (next: T) => {
      setValue(next)
      try {
        localStorage.setItem(key, JSON.stringify(next))
      } catch {
        // Storage refused (private window): the choice lasts this visit only.
      }
    },
    [key],
  )

  return [value, set]
}

function ProjectApp({ project, onSwitch, onNew }: { project: string; onSwitch: (id: string) => void; onNew: () => void }) {
  const ns = `hq.${project}.`
  const [snap, setSnap] = useState<Snapshot | null>(null)
  const [problem, setProblem] = useState<string>()
  const [view, setView] = useLocal<View>(`${ns}view`, 'board')
  // The sprint details under the title fold away, leaving one line, for more board on a small screen or a projector.
  const [isHeadOpen, setIsHeadOpen] = useLocal(`${ns}headOpen`, true)
  const [hidden, setHidden] = useLocal<string[]>(`${ns}hidden`, ['Done', 'Off-sprint'])
  const [sideWidth, setSideWidth] = useLocal(`${ns}sideWidth`, Math.min(640, Math.max(360, Math.round(window.innerWidth * 0.4))))
  // Which side the grip has folded away to a rail, if either.
  const [folded, setFolded] = useLocal<'none' | 'board' | 'side'>(`${ns}folded`, 'none')
  const [layout, setLayout] = useLocal<LayoutNode | null>(`${ns}layout`, project === 'lcv' ? legacyLayout() : null)
  const layoutRef = useRef(layout)
  layoutRef.current = layout
  const [focusedPane, setFocusedPane] = useState<string | null>(null)
  const [dropAt, setDropAt] = useState<{ paneId: string; zone: Zone } | null>(null)
  // Full screen: 'all' gives every open terminal the window; a pane's id gives that one chat the window.
  // The board waits behind either.
  const [zoomed, setZoomed] = useState<string | null>(null)
  const zoomedPane = zoomed === 'all' ? undefined : panes(layout).find(p => p.id === zoomed)
  const isFullScreen = zoomed === 'all' || zoomedPane !== undefined
  const tabs = allTabs(layout)
  const focused = panes(layout).find(p => p.id === focusedPane) ?? panes(layout)[0]
  const [dropOn, setDropOn] = useState<string>()
  // One toolbar popover open at a time: opening one closes the last.
  const [openPop, setOpenPop] = useState<string | null>(null)
  const popover = (name: string): [boolean, (open: boolean) => void] => [
    openPop === name,
    open => setOpenPop(last => (open ? name : last === name ? null : last)),
  ]
  const [isInboxOpen, setIsInboxOpen] = popover('inbox')
  const [isSetupOpen, setIsSetupOpen] = useState(false)
  const [isAddPinOpen, setIsAddPinOpen] = popover('pin')
  const [isTimeOpen, setIsTimeOpen] = popover('time')
  const [isTourOpen, setIsTourOpen] = useState(false)
  const [isTasksOpen, setIsTasksOpen] = popover('tasks')
  const [isSessionsOpen, setIsSessionsOpen] = popover('sessions')
  const [outputTask, setOutputTask] = useState<BgTask | null>(null)
  // Chats shown as a conversation instead of their terminal; remembered per chat.
  const [chatViews, setChatViews] = useLocal<string[]>('hq.chatViews', [])
  const [tabRows, setTabRows] = useLocal<number>('hq.tabRows', 1)
  const startRowsDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    const grip = event.currentTarget
    const tabs = grip.previousElementSibling as HTMLElement
    const startY = event.clientY
    const start = shownRows(tabs, tabRows)
    const needed = neededRows(tabs)
    grip.classList.add('dragging')
    const move = (e: PointerEvent) => {
      const rows = Math.max(1, start + Math.round((e.clientY - startY) / TAB_PITCH))
      setTabRows(rows > 1 && rows >= needed ? ALL_ROWS : rows)
    }
    const up = () => {
      grip.classList.remove('dragging')
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  // Compact folds every button bar section to its icons; otherwise labels show and the bar wraps onto rows.
  // The tab being renamed in place, and what has been typed so far.
  const [renaming, setRenaming] = useState<{ key: string; draft: string } | null>(null)
  const setupProblems = useSetupProblems()
  const [theme, setTheme] = useLocal<Theme>('hq.theme', 'auto')
  const isSystemDark = useSystemDark()
  const isDark = theme === 'dark' || (theme === 'auto' && isSystemDark)

  useEffect(() => {
    if (theme === 'auto') delete document.documentElement.dataset.theme
    else document.documentElement.dataset.theme = theme
  }, [theme])

  const loadedBuild = useRef<string | undefined>(undefined)
  // The page polls every few seconds; an answer identical to the last must not redraw the board.
  const lastAnswer = useRef('')
  const run = useCallback(async (work: Promise<Snapshot>) => {
    try {
      const next = await work
      // A window left open across a rebuild would keep running the old page: reload it.
      // 'dev' means the built page is missing right now (a rebuild is under way): wait for the new one.
      if (loadedBuild.current && next.buildId !== loadedBuild.current && next.buildId !== 'dev') {
        location.reload()
        return
      }
      loadedBuild.current = next.buildId
      const text = JSON.stringify(next)
      if (text !== lastAnswer.current) {
        lastAnswer.current = text
        setSnap(next)
      }
      setProblem(undefined)
    } catch (caught) {
      setProblem(caught instanceof Error ? caught.message : String(caught))
    }
  }, [])

  useEffect(() => {
    void run(api.snapshot())
    // Often enough that a Claude waiting on you shows up within seconds; the server answers from memory.
    const timer = setInterval(() => void run(api.snapshot()), 4_000)
    return () => clearInterval(timer)
  }, [run])

  const board = snap?.board
  const prefs: Prefs = snap?.prefs ?? { when: {}, pinned: [] }
  const hints = snap?.hints ?? {}
  const live = new Set(snap?.terminals.filter(t => t.isAlive).map(t => t.key))
  const terminalOf = new Map<string, TerminalInfo>(snap?.terminals.map(t => [t.key, t]))
  const byId = useMemo(() => new Map(board?.stories.map(s => [String(s.id), s])), [board])
  const pins = snap?.pins ?? []
  const pinOf = (key: string | null) => pins.find(p => p.key === key)
  const inbox = inboxItems(snap?.terminals ?? [], byId, pins)
  const rules: Rules = useMemo(
    () => makeRules(snap?.workflow ?? 'plain', board?.columns ?? [], snap?.commandTemplate ?? ''),
    [snap?.workflow, board?.columns, snap?.commandTemplate],
  )
  const projectName = snap?.project.name ?? project

  // The tour opens by itself once per browser, the first time a board is on screen.
  const hasBoard = Boolean(board)
  useEffect(() => {
    if (!hasBoard) return
    let seen = true
    try {
      seen = localStorage.getItem('hq.tourSeen') === 'yes'
    } catch {
      seen = true
    }
    if (!seen) setIsTourOpen(true)
  }, [hasBoard])
  const closeTour = useCallback(() => {
    setIsTourOpen(false)
    try {
      localStorage.setItem('hq.tourSeen', 'yes')
    } catch {
      // Storage refused: the tour may open again next visit.
    }
  }, [])
  const reviewsWaiting = (snap?.reviews ?? []).filter(isReviewWaiting).length
  const myPrs = board?.prs ?? []
  const prsOnYou = myPrs.filter(pr => prLane(pr) === 'mine').length
  const refOf = (id: number) => (snap?.project.tracker === 'github' ? `#${id}` : `AB#${id}`)
  const usages = Object.values(snap?.usage ?? {})
  const today = usages.reduce((sum, u) => sum + u.today, 0)
  const total = usages.reduce((sum, u) => sum + billed(u), 0)

  useEffect(() => {
    document.title = `${inbox.length > 0 ? `(${inbox.length}) ` : ''}${projectName} · Sprinter`
  }, [inbox.length, projectName])

  // Ticket chats with time still to log, most owed first.
  const unlogged = Object.entries(snap?.time ?? {})
    .filter(([, time]) => time.unloggedMs >= MIN_UNLOGGED)
    .map(([key, time]) => ({ key, time, story: byId.get(key) }))
    .sort((a, b) => b.time.unloggedMs - a.time.unloggedMs)
  const unloggedMs = unlogged.reduce((sum, entry) => sum + entry.time.unloggedMs, 0)
  const ordered = useMemo(() => (board ? order(board.stories, prefs, hints) : []), [board, prefs, hints])

  const lanes: Lane[] = useMemo(() => {
    if (view === 'plan') {
      return WHENS.map(w => ({
        name: w.label,
        when: w.value,
        color: (w.value === 'today' ? 'red' : w.value === 'later' ? 'gray' : 'blue') as PillColor,
        stories: ordered.filter(s => !rules.isDone(s) && rules.whenOf(s, prefs, hints[s.id]) === w.value),
      }))
    }
    return [
      ...rules.columns.map(column => ({
        name: column,
        color: rules.colorOf(column),
        stories: ordered.filter(s => !s.isOffSprint && s.column === column),
      })),
      {
        name: 'Other',
        color: 'gray' as PillColor,
        stories: ordered.filter(s => !s.isOffSprint && !rules.columns.includes(s.column)),
      },
      { name: 'Off-sprint', color: 'gray' as PillColor, stories: ordered.filter(s => s.isOffSprint) },
    ].filter(lane => lane.stories.length > 0)
  }, [view, ordered, prefs, hints, rules])

  const shown = lanes.filter(l => !hidden.includes(l.name))
  const tucked = lanes.filter(l => hidden.includes(l.name))

  const savePrefs = (next: Prefs) => {
    setSnap(s => (s ? { ...s, prefs: next } : s))
    void run(api.savePrefs(next))
  }
  const star = (id: number) =>
    savePrefs({
      ...prefs,
      pinned: prefs.pinned.includes(id) ? prefs.pinned.filter(n => n !== id) : [...prefs.pinned, id],
    })
  const moveTo = (id: string, when: When) => savePrefs({ ...prefs, when: { ...prefs.when, [id]: when } })

  // A tab opens in the pane you last used; one already open is shown where it is.
  const openTab = (key: string, into?: string) => {
    const opened = openIn(layoutRef.current, key, into ?? focused?.id)
    setLayout(opened.layout)
    setFocusedPane(opened.paneId)
  }
  const closeTab = (key: string) => setLayout(closeIn(layoutRef.current, key))

  // Sessions a chat started through the API get a tab each, behind the one you are looking at. The batch
  // already there when the page loads was handled by whichever page was open then.
  const seenLaunch = useRef<number | null>(null)
  const launch = snap?.launched
  useEffect(() => {
    if (!launch) return
    if (seenLaunch.current !== null && launch.seq > seenLaunch.current) {
      setLayout(addTabs(layoutRef.current, launch.keys, focused?.id))
    }
    seenLaunch.current = launch.seq
  }, [launch?.seq])
  // Terminals this window asked for whose request is still out; the server's own list follows only at the next poll.
  const [asked, setAsked] = useState<string[]>([])
  const open = (key: string, work: Promise<Snapshot>) => {
    setAsked(keys => [...keys, key])
    void run(work).finally(() => setAsked(keys => keys.filter(k => k !== key)))
  }
  const openingPhase = (key: string | null | undefined): OpeningPhase | undefined => {
    if (!key || live.has(key)) return undefined
    if (snap?.opening?.[key]) return snap.opening[key]
    if (!asked.includes(key)) return undefined
    // Until the server says, a ticket with no worktree yet is cutting one: by far the longest wait.
    return /^\d+$/.test(key) && !snap?.worktrees.includes(key) ? 'worktree' : 'starting'
  }
  // A blank Claude chat at the repo root in its own tab; its conversation is kept and resumes like any other.
  const newChat = (into?: string) => {
    const key = `chat-${Date.now().toString(36)}`
    open(key, api.openTerminal(key, {}))
    openTab(key, into)
  }
  const isShown = (key: string) => panes(layout).some(p => p.active === key)
  const rename = (key: string, name: string) => void run(api.rename(key, name))
  const runningTasks = Object.values(snap?.tasks ?? {}).flat().filter(task => task.status === 'running').length
  const resumable = new Set(snap?.resumable ?? [])
  // Reopens a terminal as it was: the same Claude conversation with no new prompt, or a plain shell.
  const resume = (key: string) => open(key, api.openTerminal(key, key.endsWith('-shell') ? { isShellOnly: true } : {}))

  // Drags the grip between the board and the chats. Either side resists at its narrowest, and folds away to a rail
  // when pulled further; dragging the rail (or clicking it) brings that side back.
  const startGrip = (event: React.PointerEvent) => {
    if (event.button !== 0) return
    event.preventDefault()
    const startX = event.clientX
    const total = window.innerWidth - GRIP_W
    const startW = folded === 'side' ? 0 : folded === 'board' ? total : sideWidth
    // The width before this drag: a fold remembers it, so the rail brings the panels back as they were.
    const restoreW = sideWidth
    let hasMoved = false
    const grip = event.currentTarget
    grip.classList.add('dragging')
    const move = (e: PointerEvent) => {
      if (Math.abs(e.clientX - startX) > 4) hasMoved = true
      if (!hasMoved) return
      const want = startW + startX - e.clientX
      if (want < SIDE_FOLD_AT || total - want < BOARD_FOLD_AT) {
        setFolded(want < SIDE_FOLD_AT ? 'side' : 'board')
        setSideWidth(restoreW)
      } else {
        setFolded('none')
        setSideWidth(Math.min(total - BOARD_MIN, Math.max(SIDE_MIN, want)))
      }
    }
    const up = () => {
      grip.classList.remove('dragging')
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      // A click on a rail, with no drag, opens the folded side again at the width it had.
      if (!hasMoved && folded !== 'none') {
        setFolded('none')
        setSideWidth(Math.min(total - BOARD_MIN, Math.max(SIDE_MIN, restoreW)))
      }
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  // Colour mode and settings: icons in the head's corner, the same on every screen.
  const headIcons = (
    <>
      <button
        className="tool head-icon"
        title={`Colour mode: ${THEME_NAME[theme]}. Click for ${THEME_NAME[NEXT_THEME[theme]]}.`}
        aria-label={`Colour mode: ${THEME_NAME[theme]}`}
        onClick={() => setTheme(NEXT_THEME[theme])}
      >
        {THEME_ICON[theme]}
      </button>
      <button
        className={`tool head-icon${setupProblems > 0 ? ' alert' : ''}`}
        onClick={() => setIsSetupOpen(true)}
        title={setupProblems > 0 ? `Settings: ${setupProblems} to fix` : 'Settings'}
        aria-label="Settings"
      >
        ⚙{setupProblems > 0 && <span className="badge">{setupProblems}</span>}
      </button>
    </>
  )

  if (!board) {
    return (
      <div className="main">
        <div className="page-head">
          <div className="title-row">
            <ProjectSwitcher current={project} name={projectName} projects={snap?.projects ?? []} onSwitch={onSwitch} onNew={onNew} />
            <h1 className="page-title">{projectName}</h1>
            <div className="spacer" />
            <div className="head-tools">
              <DebugLog />
              {headIcons}
            </div>
          </div>
          <p className={problem || snap?.error ? 'error' : 'count'}>
            {problem ?? snap?.error ?? `Reading the board from ${snap?.project.tracker === 'github' ? 'GitHub' : 'Azure DevOps'}…`}
          </p>
          {(problem || snap?.error) && (
            <div className="row-tools">
              <button className="tool" onClick={() => void run(api.refresh())}>
                ⟳ Try again
              </button>
              <button className="tool" onClick={() => setIsSetupOpen(true)}>
                ⚙ Open settings
              </button>
            </div>
          )}
        </div>
        {isSetupOpen && <Setup onClose={() => setIsSetupOpen(false)} />}
      </div>
    )
  }

  // A tracker without sprint dates (a plain GitHub repo) has no capacity to measure.
  const hasDates = Boolean(board.sprint.start && board.sprint.finish)
  const daysLeft = hasDates ? workingDaysLeft(new Date().toISOString(), board.sprint.finish) : 0
  const needs = board.stories
    .filter(s => !s.isOffSprint && !rules.isDone(s))
    .reduce((sum, s) => sum + remainingHours(s), 0)
  const avail = daysLeft * (snap?.focusHoursPerDay ?? 6)
  const isOver = needs > avail

  const tabLabel = (key: string) =>
    snap?.names[key]
      ? snap.names[key]!
      : isChatKey(key)
      ? chatLabel(key)
      : pinOf(key) ? `${pinOf(key)!.icon} ${pinOf(key)!.label}` : key === 'refine' ? '? Refinement write-back' : key.endsWith('-shell') ? `${key.replace(/-shell$/, '')} · shell` : key

  const dropOnPane = (event: React.DragEvent<HTMLDivElement>, pane: PaneNode) => {
    const key = event.dataTransfer.getData('text/hq-tab')
    setDropAt(null)
    if (!key) return
    event.preventDefault()
    const moved = moveTab(layoutRef.current, key, pane.id, zoneAt(event.currentTarget.getBoundingClientRect(), event.clientX, event.clientY))
    setLayout(moved.layout)
    if (moved.paneId) setFocusedPane(moved.paneId)
  }

  const renderPane = (pane: PaneNode) => {
    const current = pane.active
    const story = current && !pinOf(current) ? byId.get(current.replace(/-shell$/, '')) : undefined
    // Only a Claude chat has a conversation to show; a plain shell has none.
    const hasChat = !!current && !current.endsWith('-shell') && (snap?.sessions ?? []).some(s => s.key === current)
    const isChatView = hasChat && chatViews.includes(current!)
    const [isLegendOpen, setIsLegendOpen] = popover(`legend:${pane.id}`)

    return (
      <div
        key={pane.id}
        className={`pane${pane.id === focused?.id && panes(layout).length > 1 ? ' focused' : ''}`}
        onMouseDown={() => setFocusedPane(pane.id)}
        onDragOver={event => {
          if (!event.dataTransfer.types.includes('text/hq-tab')) return
          event.preventDefault()
          const zone = zoneAt(event.currentTarget.getBoundingClientRect(), event.clientX, event.clientY)
          if (dropAt?.paneId !== pane.id || dropAt.zone !== zone) setDropAt({ paneId: pane.id, zone })
        }}
        onDragLeave={event => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropAt(null)
        }}
        onDrop={event => dropOnPane(event, pane)}
      >
        <div className="pane-head">
        <div
          className={`tabs${tabRows === 1 ? '' : ' wrapped'}${tabRows === ALL_ROWS ? ' all-rows' : ''}`}
          style={{ '--tab-rows': tabRows } as React.CSSProperties}
          role="tablist"
        >
          {tabGroups(pane.tabs, byId, pins, rules).map(group => (
            <div key={group.name} className="tab-group">
              {group.keys.map((key, i) => withLabel(i === 0 && <span className={`tag ${group.color}`}>{group.name}</span>, key, (
                <div
                  key={key}
                  className={`tab${current === key ? ' on' : ''}`}
                  role="tab"
                  tabIndex={0}
                  aria-selected={current === key}
                  onKeyDown={event => {
                    if (event.target !== event.currentTarget) return
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      setLayout(activate(layoutRef.current, pane.id, key))
                      setFocusedPane(pane.id)
                    }
                    if (event.key === 'Delete') closeTab(key)
                  }}
                  draggable
                  title="Drag onto a pane's edge to split it, or its middle to move the tab there"
                  onDragStart={event => {
                    event.dataTransfer.setData('text/hq-tab', key)
                    event.dataTransfer.effectAllowed = 'move'
                  }}
                  onDragEnd={() => setDropAt(null)}
                  onClick={() => {
                    setLayout(activate(layoutRef.current, pane.id, key))
                    setFocusedPane(pane.id)
                  }}
                >
                  {live.has(key) && (
                    <span className={`dot ${terminalOf.get(key)?.state ?? ''}`} title={DOT_TITLE[terminalOf.get(key)?.state ?? 'idle']} />
                  )}
                  {renaming?.key === key ? (
                    <input
                      autoFocus
                      className="rename"
                      value={renaming.draft}
                      onClick={event => event.stopPropagation()}
                      onChange={event => setRenaming({ key, draft: event.target.value })}
                      onBlur={() => setRenaming(null)}
                      onKeyDown={event => {
                        if (event.key === 'Enter') {
                          rename(key, renaming.draft)
                          setRenaming(null)
                        }
                        if (event.key === 'Escape') setRenaming(null)
                      }}
                    />
                  ) : (
                    <span onDoubleClick={() => setRenaming({ key, draft: tabLabel(key).replace(/^💬 /, '') })} title="Double-click to rename">
                      {tabLabel(key)}
                    </span>
                  )}
                  <button
                    className="x"
                    title="Close tab (the terminal keeps running)"
                    onClick={event => {
                      event.stopPropagation()
                      closeTab(key)
                    }}
                  >
                    ×
                  </button>
                </div>
              )))}
            </div>
          ))}
        </div>
        <div
          className="tabs-grip"
          role="separator"
          aria-orientation="horizontal"
          aria-label="Rows of tabs"
          aria-valuemin={1}
          aria-valuenow={tabRows === ALL_ROWS ? undefined : tabRows}
          aria-valuetext={rowsText(tabRows)}
          tabIndex={0}
          title={`${rowsText(tabRows)}. Drag down for more rows, up for fewer; double-click to switch between one row and all.`}
          onPointerDown={startRowsDrag}
          onDoubleClick={() => setTabRows(tabRows === 1 ? ALL_ROWS : 1)}
          onKeyDown={event => {
            const tabs = event.currentTarget.previousElementSibling as HTMLElement
            if (event.key === 'ArrowDown') setTabRows(fitRows(tabs, shownRows(tabs, tabRows) + 1))
            else if (event.key === 'ArrowUp') setTabRows(Math.max(1, shownRows(tabs, tabRows) - 1))
            else return
            event.preventDefault()
          }}
        >
          <span />
        </div>
        <div className="pane-tools">
          {hasChat && (
            <div className="view-switch" role="group" aria-label="Show this chat as">
              <button className={isChatView ? '' : 'on'} onClick={() => setChatViews(chatViews.filter(k => k !== current))} title="The live terminal: type and approve here">
                Terminal
              </button>
              <button className={isChatView ? 'on' : ''} onClick={() => setChatViews([...chatViews.filter(k => k !== current), current!])} title="The conversation, for reading: no flicker, full scroll">
                Chat
              </button>
            </div>
          )}
          <PopHost
            isOpen={isLegendOpen}
            onClose={() => setIsLegendOpen(false)}
            button={
              <button
                className={`tool pane-icon${isLegendOpen ? ' on' : ''}`}
                onClick={() => setIsLegendOpen(!isLegendOpen)}
                title="What the coloured dots on the tabs mean"
                aria-label="What the dots mean"
                aria-expanded={isLegendOpen}
              >
                ?
              </button>
            }
          >
            <DotLegend />
          </PopHost>
          <button className="tool pane-icon" onClick={() => newChat(pane.id)} title="A new blank Claude chat in this pane" aria-label="New chat in this pane">
            ＋
          </button>
          {zoomed === pane.id ? (
            <button className="tool pane-icon" title="Show every open terminal again, still full screen" aria-label="All terminals" onClick={() => setZoomed('all')}>
              ⧉
            </button>
          ) : (
            <button className="tool pane-icon" title="Maximize: this chat alone fills the window" aria-label="Maximize this chat" onClick={() => setZoomed(pane.id)}>
              ▣
            </button>
          )}
          <button
            className={`tool pane-icon${isFullScreen ? ' on' : ''}`}
            title={isFullScreen ? 'Back to the board' : 'Full screen: every open terminal fills the window'}
            aria-label={isFullScreen ? 'Exit full screen' : 'Full screen'}
            onClick={() => setZoomed(isFullScreen ? null : 'all')}
          >
            {isFullScreen ? '⤡' : '⤢'}
          </button>
        </div>
        </div>
        {story && (
          <TicketHead
            story={story}
            rules={rules}
            syncCommand={snap?.syncTasksCommand ?? ''}
            command={rules.nextCommand(story, hints[story.id])}
            why={hints[story.id]?.why}
            usage={snap?.usage[String(story.id)]}
            time={snap?.time?.[String(story.id)]}
            canLogTime={snap?.project.tracker === 'ado'}
            onLogTime={(taskId, hours) => run(api.logTime(String(story.id), taskId, hours))}
            onClearTime={() => run(api.clearTime(String(story.id)))}
            isLive={live.has(String(story.id))}
            canResume={resumable.has(String(story.id))}
            onResume={() => resume(String(story.id))}
            hasWorktree={snap?.worktrees.includes(String(story.id)) ?? false}
            onStart={prompt => {
              setLayout(activate(layoutRef.current, pane.id, String(story.id)))
              open(String(story.id), api.openTerminal(String(story.id), { prompt }))
            }}
            onShell={() => {
              const key = `${story.id}-shell`
              open(key, api.openTerminal(key, { isShellOnly: true }))
              openTab(key, pane.id)
            }}
            onStop={() => void run(api.closeTerminal(String(story.id)))}
            onRemove={async () => {
              const ok = await ask({
                title: `Remove the worktree for ${itemRef(story)}?`,
                body: 'Its terminals stop. Git refuses if the worktree has uncommitted changes.',
                confirm: 'Remove worktree',
                isDanger: true,
              })
              if (!ok) return
              void run(api.removeWorktree(String(story.id)))
              closeTab(`${story.id}-shell`)
            }}
          />
        )}
        {openingPhase(current) ? (
          <TermSkeleton phase={openingPhase(current)!} />
        ) : isChatView ? (
          <ChatView
            termKey={current!}
            isLive={live.has(current!)}
            state={snap?.terminals.find(t => t.key === current)?.state}
            onSend={text => api.sendLine(current!, text)}
            prompt={snap?.terminals.find(t => t.key === current)?.prompt}
            suggestions={story ? [rules.nextCommand(story, hints[story.id])] : undefined}
            // The answer is a fresh snapshot: shown at once, a highlighted option's preview needn't wait for the poll.
            onChoose={(index, text, isMoveOnly) => api.choose(current!, index, text, isMoveOnly).then(next => run(Promise.resolve(next)))}
            onEscape={() => void run(api.sendEscape(current!))}
            onResume={resumable.has(current!) ? () => resume(current!) : undefined}
            onShowTerminal={() => setChatViews(chatViews.filter(k => k !== current))}
            tools={snap?.tasks[current!]?.length ? <PaneTasks key={current} tasks={snap.tasks[current!]!} onShowOutput={setOutputTask} isInline /> : undefined}
          />
        ) : current && live.has(current) ? (
          <Terminal
            termKey={current}
            isDark={isDark}
            isBooting={snap?.terminals.find(t => t.key === current)?.isBooting}
            onExit={() => void run(api.snapshot())}
          />
        ) : current && snap?.scrollback.includes(current) ? (
          <>
            <div className="ended-bar">
              <span>Not running · its last screen, saved</span>
              {/* A ticket's own header carries Resume; only pins, chats and shells need it here. */}
              {((resumable.has(current) && !/^\d+$/.test(current)) || current.endsWith('-shell')) && (
                <button className="tool primary" onClick={() => resume(current)}>
                  ⟳ {current.endsWith('-shell') ? 'Reopen shell' : 'Resume chat'}
                </button>
              )}
            </div>
            <Terminal key={`saved-${current}`} termKey={current} isDark={isDark} onExit={() => undefined} />
          </>
        ) : (
          <div className="term-empty">
            {current && resumable.has(current) && /^\d+$/.test(current) ? (
              'Not running. Resume it from the ticket above.'
            ) : current && resumable.has(current) ? (
              <button className="tool primary" onClick={() => resume(current)}>
                ⟳ Resume chat
              </button>
            ) : pinOf(current) ? (
              `${pinOf(current)!.label} is not running. Press its pin to start it.`
            ) : (
              'No terminal for this ticket yet. Start its Claude session above.'
            )}
          </div>
        )}
        {!isChatView && current && (live.has(current) || snap?.scrollback.includes(current)) && snap?.tasks[current]?.length ? (
          <PaneTasks key={current} tasks={snap.tasks[current]!} onShowOutput={setOutputTask} />
        ) : null}
        {dropAt?.paneId === pane.id && <div className={`drop-zone ${dropAt.zone}`} />}
      </div>
    )
  }

  const startSplitDrag = (event: React.PointerEvent<HTMLDivElement>, split: SplitNode) => {
    const box = event.currentTarget.parentElement!.getBoundingClientRect()
    const gutter = event.currentTarget
    gutter.classList.add('dragging')
    const move = (e: PointerEvent) => {
      const ratio = split.dir === 'row' ? (e.clientX - box.left) / box.width : (e.clientY - box.top) / box.height
      if (layoutRef.current) setLayout(setRatio(layoutRef.current, split.id, ratio))
    }
    const up = () => {
      gutter.classList.remove('dragging')
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  const renderRoot = (node: LayoutNode): React.ReactNode => (zoomedPane ? renderPane(zoomedPane) : renderNode(node))

  const renderNode = (node: LayoutNode): React.ReactNode =>
    node.kind === 'pane' ? (
      renderPane(node)
    ) : (
      <div key={node.id} className={`split ${node.dir}`}>
        <div className="split-child" style={{ flexGrow: node.ratio }}>
          {renderNode(node.a)}
        </div>
        <div className={`split-gutter ${node.dir}`} onPointerDown={event => startSplitDrag(event, node)} />
        <div className="split-child" style={{ flexGrow: 1 - node.ratio }}>
          {renderNode(node.b)}
        </div>
      </div>
    )

  /** A pin's button: on the pin bar, or floating over the board of the view it belongs to. */
  const pinButton = (pin: Pin, isFloating = false) => {
    const terminal = terminalOf.get(pin.key)
    return (
      <button
        key={pin.key}
        className={`${isFloating ? 'fab' : 'tool'} pin${terminal?.needsYou ? ' alert' : ''}`}
        aria-label={isFloating ? pin.label : undefined}
        title={`${pin.mode === 'fresh' ? 'Fresh run' : 'Keep chat'}: ${pin.prompt || 'no prompt'}`}
        onClick={async () => {
          // A kept chat that is already open is just shown; a fresh run restarts, so ask first.
          const isRestart = pin.mode === 'fresh' && terminal?.isAlive
          if (
            isRestart &&
            !(await ask({
              title: `Restart ${pin.label}?`,
              body: 'It is running now. A fresh run stops it and starts over with its prompt.',
              confirm: 'Restart',
              isDanger: true,
            }))
          ) {
            openTab(pin.key)
            return
          }
          // The tab opens at once and shows the start's progress, rather than after it.
          openTab(pin.key)
          if (pin.mode === 'fresh' || !terminal?.isAlive) open(pin.key, api.openPin(pin.key))
        }}
      >
        {terminal?.isAlive && <span className={`dot ${terminal.state}`} title={DOT_TITLE[terminal.state]} />}
        {isFloating ? (
          <>
            <span className="pin-icon">{asGlyph(pin.icon || '📌')}</span>
            <span className="fab-label">{pin.label}</span>
          </>
        ) : (
          <>
            {pin.icon && <span className="pin-icon">{asGlyph(pin.icon)}</span>}
            <span className={pin.icon ? 'label' : 'pin-name'}>{pin.label}</span>
          </>
        )}
      </button>
    )
  }

  const isReviewerUp = terminalOf.get(REVIEWER)?.isAlive === true
  /** A review tick when the Reviewer runs; otherwise starts it, and its first tick covers every waiting PR. */
  const reviewTick = () => {
    if (isReviewerUp) void run(api.sendLine(REVIEWER, 'Run a review tick now, following your brief.'))
    else open(REVIEWER, api.openPin(REVIEWER))
    openTab(REVIEWER)
  }

  return (
    <div
      className={`app${tabs.length === 0 ? ' no-side' : ''}${isFullScreen ? ' zoomed' : ''}${tabs.length > 0 && folded !== 'none' && !isFullScreen ? ` folded-${folded}` : ''}`}
      style={{ '--side-w': `${sideWidth}px` } as React.CSSProperties}
    >
      <div className="main">
        <div className={`page-head${isHeadOpen ? '' : ' folded'}`}>
          <div className="title-row">
            <ProjectSwitcher current={project} name={projectName} projects={snap?.projects ?? []} onSwitch={onSwitch} onNew={onNew} />
            <h1 className="page-title">{board.sprint.name}</h1>
            {!isHeadOpen && (
              <span className={`head-summary${isOver ? ' over' : ''}`}>
                {hasDates ? `${daysLeft} days left · ${needs} of ${avail} h` : `${compact(today)} tokens today`}
              </span>
            )}
            <div className="spacer" />
            <div className="head-tools">
              <button
                className="tool"
                aria-expanded={isHeadOpen}
                aria-label={isHeadOpen ? 'Fold the sprint details away' : 'Show the sprint details'}
                title={isHeadOpen ? 'Fold the sprint details away' : 'Show the sprint details'}
                onClick={() => setIsHeadOpen(!isHeadOpen)}
              >
                {isHeadOpen ? '▴' : '▾'}
              </button>
              <button className="tool" onClick={() => setIsTourOpen(true)} title="Walk through the page">
                ? Tour
              </button>
              <DebugLog />
              {headIcons}
            </div>
          </div>
          {isHeadOpen && (
          <div className="props">
            <div className="prop-name">📅 Dates</div>
            <div className="prop-value">
              {hasDates ? `${shortDate(board.sprint.start)} → ${shortDate(board.sprint.finish)}` : 'No sprint dates on this board'}
            </div>
            {hasDates && (
              <>
                <div className="prop-name">⏳ Days left</div>
                <div className="prop-value">{daysLeft} working days</div>
                <div className="prop-name">⚖️ Load</div>
                <div className="prop-value">
                  <div className={`bar${isOver ? ' over' : ''}`}>
                    <div style={{ width: `${Math.min(100, avail ? (needs / avail) * 100 : 100)}%` }} />
                  </div>
                  <span className="count">
                    {needs} h of {avail} h{isOver ? ` · over by ${needs - avail} h` : ''}
                  </span>
                </div>
              </>
            )}
            <div className="prop-name">🪙 Tokens</div>
            <div className="prop-value" title="Cache reads not counted.">
              {compact(today)} today · {compact(total)} across all ticket sessions
            </div>
            {/* Heavy runs only while one is queued; the workflow is a setting, shown in ⚙ Setup. */}
            {(snap?.heavy?.queue.length ?? 0) > 0 && (
              <>
                <div className="prop-name">🏋️ Heavy runs</div>
                <HeavyRuns heavy={snap?.heavy} />
              </>
            )}
            {(problem || snap?.error) && (
              <>
                <div className="prop-name">⚠️ Status</div>
                <div className="prop-value error">{problem ?? snap?.error}</div>
              </>
            )}
          </div>
          )}
          {!isHeadOpen && (problem || snap?.error) && <p className="error head-problem">{problem ?? snap?.error}</p>}
        </div>

        <div className="views">
          <div data-group="views" className="bar-group">
          <button className={`view${view === 'board' ? ' on' : ''}`} onClick={() => setView('board')} title="Board: cards by column">
            ▦<span className="label">Board</span>
          </button>
          <button className={`view${view === 'plan' ? ' on' : ''}`} onClick={() => setView('plan')} title="Plan: cards by when">
            ☰<span className="label">Plan</span>
          </button>
          <button
            className={`view${view === 'prs' ? ' on' : ''}`}
            onClick={() => setView('prs')}
            title={`PRs: your pull requests by whose move it is, and other people's waiting on a review${reviewsWaiting ? ` (${reviewsWaiting} waiting)` : ''}`}
          >
            ⇄<span className="label">PRs</span> {prsOnYou > 0 && <span className="badge">{prsOnYou}</span>}
            {reviewsWaiting > 0 && <span className="badge muted">{reviewsWaiting}</span>}
          </button>
          <button
            className={`view${view === 'refine' ? ' on' : ''}`}
            onClick={() => setView('refine')}
            title="Refine: the questions chats are waiting on, and the open ones in specs, answered together and sent back"
          >
            ?<span className="label">Refine</span>
          </button>
          </div>
          <span className="divider" />
          <div data-group="tools" className="bar-group">
          <PopHost
            isOpen={isInboxOpen}
            onClose={() => setIsInboxOpen(false)}
            button={
              <button className={`tool${inbox.length > 0 ? ' alert' : ''}`} onClick={() => setIsInboxOpen(!isInboxOpen)} title="Chats waiting on you">
                🔔<span className="label">Needs you</span> {inbox.length > 0 && <span className="badge">{inbox.length}</span>}
              </button>
            }
          >
            <Inbox items={inbox} onOpen={openTab} onClose={() => setIsInboxOpen(false)} />
          </PopHost>
          <PopHost
            isOpen={isTasksOpen}
            onClose={() => setIsTasksOpen(false)}
            button={
              <button className="tool" onClick={() => setIsTasksOpen(!isTasksOpen)} title="Jobs: background shell commands and agents your chats started (not Azure DevOps tasks)">
                🧵<span className="label">Jobs</span> {runningTasks > 0 && <span className="badge">{runningTasks}</span>}
              </button>
            }
          >
            <Tasks
              tasks={snap?.tasks ?? {}}
              label={tabLabel}
              onOpen={key => {
                setIsTasksOpen(false)
                openTab(key)
              }}
              onShowOutput={setOutputTask}
              onClose={() => setIsTasksOpen(false)}
            />
          </PopHost>
          <PopHost
            isOpen={isSessionsOpen}
            onClose={() => setIsSessionsOpen(false)}
            button={
              <button className="tool" onClick={() => setIsSessionsOpen(!isSessionsOpen)} title="Every saved Claude session in this project">
                📚<span className="label">Sessions</span>
              </button>
            }
          >
            <Sessions
              sessions={snap?.sessions ?? []}
              terminals={snap?.terminals ?? []}
              label={tabLabel}
              onOpen={key => {
                setIsSessionsOpen(false)
                openTab(key)
              }}
              onRename={rename}
              onForget={key => {
                closeTab(key)
                void run(api.forgetSession(key))
              }}
              onClose={() => setIsSessionsOpen(false)}
            />
          </PopHost>
          {tabs.length === 0 && (
            <button className="tool" onClick={() => newChat()} title="A blank Claude chat at the repo root">
              💬<span className="label">New chat</span>
            </button>
          )}
          </div>
          <span className="divider" />
          <div data-group="pins" className="bar-group">
          {pins.filter(pin => !pin.view && pin.key !== REVIEWER).map(pin => pinButton(pin))}
          <PopHost
            isOpen={isAddPinOpen}
            onClose={() => setIsAddPinOpen(false)}
            button={
              <button className="tool" onClick={() => setIsAddPinOpen(!isAddPinOpen)} title="Add a pinned chat">
                ＋<span className="label">Pin</span>
              </button>
            }
          >
            <AddPin onSaved={() => void run(api.snapshot())} onClose={() => setIsAddPinOpen(false)} />
          </PopHost>
          </div>
          <div className="spacer" />
          <span className="count">
            {snap?.isRefreshing ? 'Refreshing…' : `Updated ${new Date(board.fetchedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`}
          </span>
        </div>

        <div className="board">
          {view === 'refine' ? (
            <Refinement refOf={refOf} onOpenTab={key => openTab(key)} />
          ) : view === 'prs' ? (
            <PrBoard
              prs={myPrs}
              stories={byId}
              rules={rules}
              hints={hints}
              isShown={isShown}
              onOpenStory={key => openTab(key)}
              refOf={refOf}
              reviews={snap?.reviews ?? []}
              isReviewerUp={isReviewerUp}
              onDraftReview={id => {
                // A Reviewer that is not running drafts every waiting review on its first tick, this one included.
                if (terminalOf.get(REVIEWER)?.isAlive) void run(api.sendLine(REVIEWER, `Draft a review of PR ${id} now, following your brief.`))
                else open(REVIEWER, api.openPin(REVIEWER))
                openTab(REVIEWER)
              }}
              onPostReview={id => {
                void run(api.sendLine(REVIEWER, id === 'all' ? 'post all' : `post ${id}`))
                openTab(REVIEWER)
              }}
            />
          ) : (
          <>
          {shown.map(lane => (
            <div
              key={lane.name}
              className={`lane ${lane.color}${dropOn === lane.name ? ' drop' : ''}`}
              onDragOver={event => {
                if (!lane.when) return
                event.preventDefault()
                setDropOn(lane.name)
              }}
              onDragLeave={() => setDropOn(undefined)}
              onDrop={event => {
                setDropOn(undefined)
                if (lane.when) moveTo(event.dataTransfer.getData('text/plain'), lane.when)
              }}
            >
              <div className="lane-head">
                <Tag color={lane.color}>{lane.name}</Tag>
                <span className="count">{lane.stories.length}</span>
                <div className="spacer" />
                <button className="tool" title="Hide this group" onClick={() => setHidden([...hidden, lane.name])}>
                  ⋯
                </button>
              </div>
              <div className="cards">
                {lane.stories.map(story => (
                  <Card
                    key={story.id}
                    rules={rules}
                    story={story}
                    hint={hints[story.id]}
                    isSelected={isShown(String(story.id))}
                    isStarred={prefs.pinned.includes(story.id)}
                    terminal={terminalOf.get(String(story.id))}
                    usage={snap?.usage[String(story.id)]}
                    showColumn={view === 'plan'}
                    draggable={view === 'plan'}
                    onOpen={() => openTab(String(story.id))}
                    onStar={() => star(story.id)}
                  />
                ))}
              </div>
            </div>
          ))}
          {tucked.length > 0 && (
            <div className="hidden-lane">
              <h4>Hidden groups</h4>
              {tucked.map(lane => (
                <button
                  key={lane.name}
                  className="hidden-row"
                  onClick={() => setHidden(hidden.filter(h => h !== lane.name))}
                >
                  <Tag color={lane.color}>{lane.name}</Tag>
                  <span className="count">{lane.stories.length}</span>
                </button>
              ))}
            </div>
          )}
          </>
          )}
        </div>
        <div className="fabs">
          {pins.filter(pin => pin.view === view).map(pin => pinButton(pin, true))}
          {view === 'prs' && (
            <button
              className="fab tick"
              onClick={reviewTick}
              aria-label="Review tick"
              title={isReviewerUp ? 'Have the Reviewer run a tick now: it drafts reviews, and posts nothing until you press Post' : 'Start the Reviewer: its first tick drafts every waiting review'}
            >
              ▶<span className="fab-label">Review tick</span>
            </button>
          )}
          {view === 'board' && (
            <PopHost
              isOpen={isTimeOpen}
              onClose={() => setIsTimeOpen(false)}
              button={
                <button
                  className="fab time"
                  onClick={() => setIsTimeOpen(!isTimeOpen)}
                  aria-label={unlogged.length > 0 ? `Log time: ${inHours(unloggedMs)} not logged` : 'Log time'}
                  title={unlogged.length > 0 ? `${inHours(unloggedMs)} of chat time not logged` : 'No chat time waiting to be logged'}
                >
                  ⏱{unlogged.length > 0 ? <span className="badge">{inHours(unloggedMs).replace(' h', 'h')}</span> : <span className="fab-label">Log time</span>}
                </button>
              }
            >
              <TimeSheet
                entries={unlogged}
                canLog={snap?.project.tracker === 'ado'}
                onLog={(key, taskId, hours) => run(api.logTime(key, taskId, hours))}
                onClear={key => run(api.clearTime(key))}
                onLogAll={async items => {
                  // One at a time, so each ticket's log is saved before the next; one that fails shows its error and stays listed.
                  for (const item of items) await run(api.logTime(item.key, item.taskId, item.hours))
                }}
                onOpen={key => {
                  setIsTimeOpen(false)
                  openTab(key)
                }}
              />
            </PopHost>
          )}
          {view !== 'plan' && view !== 'refine' && (
            <button
              className={`fab${snap?.isRefreshing ? ' busy' : ''}`}
              onClick={() => void run(api.refresh())}
              disabled={snap?.isRefreshing}
              aria-label="Refresh"
              title={view === 'prs' ? 'Read the PRs and the board again' : 'Read the board again'}
            >
              <span className="spin">⟳</span>
              <span className="fab-label">Refresh</span>
            </button>
          )}
        </div>
      </div>

      {tabs.length > 0 && (
        <>
          {folded === 'none' ? (
            <div className="grip" onPointerDown={startGrip} />
          ) : (
            <div
              className={`grip rail rail-${folded}`}
              role="button"
              tabIndex={0}
              aria-label={folded === 'side' ? 'Open the chats again' : 'Open the board again'}
              title={folded === 'side' ? 'Pull left, or click, to bring the chats back' : 'Pull right, or click, to bring the board back'}
              onPointerDown={startGrip}
              onKeyDown={event => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  setFolded('none')
                }
              }}
            >
              <span className="rail-tab">{folded === 'side' ? `◂ Chats · ${tabs.length}` : 'Board ▸'}</span>
            </div>
          )}
          <aside className="side">
            <div className="layout-root">{layout && renderRoot(layout)}</div>
          </aside>
        </>
      )}
      {isSetupOpen && <Setup onClose={() => setIsSetupOpen(false)} />}
      {isTourOpen && <Tour steps={tourSteps(rules.workflow)} onClose={closeTour} />}
      {outputTask && <TaskOutput task={outputTask} onClose={() => setOutputTask(null)} />}
      <DialogHost />
    </div>
  )
}

function TicketHead(props: {
  rules: Rules
  /** The project's sync-tasks command; empty hides the button. */
  syncCommand: string
  story: Story
  command: string
  why?: string
  isLive: boolean
  canResume: boolean
  onResume: () => void
  usage?: TokenUsage
  time?: ChatTime
  canLogTime: boolean
  onLogTime: (taskId: number, hours: number) => Promise<unknown>
  onClearTime: () => Promise<unknown>
  hasWorktree: boolean
  onStart: (prompt: string) => void
  onShell: () => void
  onStop: () => void
  onRemove: () => void
}) {
  const { rules, story, command, why, isLive } = props
  const lines = rules.drift(story)
  const threads = reviewThreads(story)
  // A narrow pane gets the one-line header by itself, so the terminal keeps its room; ▾ opens it anyway.
  const box = useRef<HTMLDivElement>(null)
  const isNarrow = useNarrow(box, NARROW_PANE)
  const [isOpened, setIsOpened] = useState(false)
  const [isCompact, setIsCompact] = useLocal('hq.ticketCompact', false)
  const showCompact = isCompact || (isNarrow && !isOpened)
  const sync = props.syncCommand && rules.hasTaskDrift(story) && !isLive ? props.syncCommand.replaceAll('{id}', String(story.id)) : ''

  const main = isLive ? (
    <button className="tool" onClick={props.onStop}>
      ■ Stop{showCompact ? '' : ' terminal'}
    </button>
  ) : props.canResume ? (
    // A ticket with a conversation picks up where it stopped; sending its next command is the second choice, under ⋯.
    <button className="tool primary" onClick={props.onResume} title="Reopen the conversation where it stopped, sending nothing">
      ⟳ Resume{showCompact ? '' : ' chat'}
    </button>
  ) : (
    <button className="tool primary" onClick={() => props.onStart(command)} title={`Start Claude: ${command}`}>
      ▶ {showCompact ? '' : 'Claude: '}
      <code>{command}</code>
    </button>
  )
  const more = (
    <TicketMenu
      items={[
        !isLive &&
          props.canResume && {
            label: `▶ Send ${command}`,
            title: 'Reopen the conversation with this command as its next turn',
            onClick: () => props.onStart(command),
          },
        { label: '⌨ Shell', title: "A plain terminal in this ticket's worktree", onClick: props.onShell },
        sync && { label: '⟲ Sync stage tasks', title: sync, onClick: () => props.onStart(sync) },
        props.hasWorktree && { label: '🧹 Remove worktree', title: 'Its terminals stop', onClick: props.onRemove },
      ]}
    />
  )

  return (
    <div ref={box} className="ticket-box">
      {showCompact ? (
        // One line, so the terminal gets the room: the ticket, its column, anything wrong, and the main action.
        <div className="ticket compact">
          <a href={story.url} target="_blank" rel="noreferrer">
            {itemRef(story)} ↗
          </a>
          <Tag color={rules.colorOf(story.column)}>{story.column}</Tag>
          <span className="ticket-title" title={story.title}>
            {story.title}
          </span>
          {threads > 0 && <Tag color="red">💬 {threads}</Tag>}
          {lines.length > 0 && (
            <span className="drift-flag" title={lines.join(' · ')}>
              ⚠
            </span>
          )}
          {main}
          {more}
          <button
            className="tool"
            aria-label="Show the whole ticket"
            title="Show the whole ticket"
            onClick={() => {
              setIsCompact(false)
              setIsOpened(true)
            }}
          >
            ▾
          </button>
        </div>
      ) : (
        <div className="ticket">
          <button
            className="tool ticket-collapse"
            aria-label="Shrink the ticket to one line"
            title="Shrink the ticket to one line"
            onClick={() => (isNarrow ? setIsOpened(false) : setIsCompact(true))}
          >
            ▴
          </button>
          <h2>{story.title}</h2>
          <div className="meta">
            <a href={story.url} target="_blank" rel="noreferrer">
              {itemRef(story)} ↗
            </a>
            <Tag color={rules.colorOf(story.column)}>{story.column}</Tag>
            {story.tier && <Tag color="gray">{story.tier}</Tag>}
            {threads > 0 && <Tag color="red">💬 {threads} review thread{threads === 1 ? '' : 's'}</Tag>}
          </div>
          {why && <p className="why">{why}</p>}
          {props.usage && (
            <p className="usage" title={usageTitle(props.usage)}>
              🪙 {compact(billed(props.usage))} tokens · {compact(props.usage.cacheRead)} cache reads · {props.usage.turns} requests
              {props.usage.today > 0 && ` · ${compact(props.usage.today)} today`}
            </p>
          )}
          <TimeLog
            key={story.id}
            time={props.time}
            tasks={story.tasks}
            story={story}
            canLog={props.canLogTime}
            onLog={props.onLogTime}
            onClear={props.onClearTime}
          />
          {lines.length > 0 && (
            <div className="drift">
              <span>⚠ {lines.join(' · ')}</span>
              {sync && (
                <button className="tool" onClick={() => props.onStart(sync)} title={sync}>
                  ⟲ Sync
                </button>
              )}
            </div>
          )}
          <div className="actions">
            {main}
            {more}
          </div>
        </div>
      )}
    </div>
  )
}

/** Below this width a ticket header starts as one line. */
const NARROW_PANE = 460

/** True while the element is narrower than `width`, kept up to date as it resizes. */
function useNarrow(ref: React.RefObject<HTMLElement | null>, width: number) {
  const [isNarrow, setIsNarrow] = useState(false)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const check = () => setIsNarrow(el.getBoundingClientRect().width < width)
    check()
    const watch = new ResizeObserver(check)
    watch.observe(el)
    return () => watch.disconnect()
  }, [ref, width])
  return isNarrow
}

/** Closes something on Esc or a press anywhere outside `ref`, while it is open. */
function useDismiss(ref: React.RefObject<HTMLElement | null>, isOpen: boolean, onClose: () => void) {
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    if (!isOpen) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close.current()
    }
    const onPress = (event: PointerEvent) => {
      const target = event.target as Element | null
      // A press inside it, or in a dialog it opened (a confirm), leaves it open.
      if (target && (ref.current?.contains(target) || target.closest('.modal-back'))) return
      close.current()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onPress)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onPress)
    }
  }, [isOpen, ref])
}

type MenuItem = { label: string; title?: string; onClick: () => void }

/** The ⋯ beside a ticket's main action: everything else it can do. */
function TicketMenu({ items }: { items: (MenuItem | false | '' | undefined)[] }) {
  const [isOpen, setIsOpen] = useState(false)
  const host = useRef<HTMLDivElement>(null)
  useDismiss(host, isOpen, () => setIsOpen(false))
  useKeepOnScreen(host, isOpen)
  const shown = items.filter((item): item is MenuItem => Boolean(item))
  if (shown.length === 0) return null

  return (
    <div className="ticket-menu" ref={host}>
      <button className="tool" aria-label="More actions" aria-haspopup="menu" aria-expanded={isOpen} title="More actions" onClick={() => setIsOpen(!isOpen)}>
        ⋯
      </button>
      {isOpen && (
        <div className="menu" role="menu">
          {shown.map(item => (
            <button
              key={item.label}
              role="menuitem"
              title={item.title}
              onClick={() => {
                setIsOpen(false)
                item.onClick()
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/** Open tabs grouped by where each ticket is in the process; the Planner first, a shell beside its ticket. */
function tabGroups(tabs: string[], stories: Map<string, Story>, pins: Pin[], rules: Rules) {
  const groups: { name: string; color: PillColor; keys: string[] }[] = []
  const add = (name: string, color: PillColor, key: string) => {
    const group = groups.find(g => g.name === name)
    if (group) group.keys.push(key)
    else groups.push({ name, color, keys: [key] })
  }
  const isPin = (key: string) => pins.some(p => p.key === key)
  for (const key of tabs.filter(isPin)) add('Pinned', 'yellow', key)
  for (const key of tabs.filter(isChatKey)) add('Chats', 'purple', key)
  for (const stage of rules.stageGroups) {
    for (const key of tabs) {
      const story = stories.get(key.replace(/-shell$/, ''))
      if (story && rules.stageGroup(story) === stage) add(stage, rules.stageColor(stage), key)
    }
  }
  // Tickets that left the board since their tab opened.
  for (const key of tabs) {
    if (!isPin(key) && !isChatKey(key) && !stories.has(key.replace(/-shell$/, ''))) add('Other', 'gray', key)
  }

  return groups
}

/** A toolbar button and its popover, which opens toward whichever side of the button has more room. */
function PopHost({ isOpen, onClose, button, children }: { isOpen: boolean; onClose: () => void; button: React.ReactNode; children: React.ReactNode }) {
  const host = useRef<HTMLDivElement>(null)
  useDismiss(host, isOpen, onClose)
  useKeepOnScreen(host, isOpen)
  const [place, setPlace] = useState<{ side: 'left' | 'right'; room: number }>({ side: 'right', room: 640 })

  useLayoutEffect(() => {
    if (!isOpen || !host.current) return
    const at = host.current.getBoundingClientRect()
    // A popover in a chat pane stays inside the pane: the board beside it would cover the overhang.
    const area = (host.current.closest('.pane, .main') ?? document.body).getBoundingClientRect()
    const toRight = area.right - at.left - 16
    const toLeft = at.right - area.left - 16
    setPlace(toRight >= toLeft ? { side: 'right', room: toRight } : { side: 'left', room: toLeft })
  }, [isOpen])

  return (
    <div
      ref={host}
      className={`pop-host opens-${place.side}`}
      style={{ '--room': `${Math.round(place.room)}px` } as React.CSSProperties}
    >
      {button}
      {isOpen && children}
    </div>
  )
}

/** The layout the single-project version kept: its split layout, or before that its open tabs. */
function legacyLayout(): LayoutNode | null {
  try {
    const split = localStorage.getItem('hq.layout')
    if (split) return JSON.parse(split) as LayoutNode
    const tabs = JSON.parse(localStorage.getItem('hq.tabs') ?? '[]') as string[]
    const active = JSON.parse(localStorage.getItem('hq.active') ?? 'null') as string | null
    return tabs.length > 0 ? emptyPane(tabs, active) : null
  } catch {
    return null
  }
}

/** The ▾ beside the title: every project, and a way to add one. */
function ProjectSwitcher(props: { current: string; name: string; projects: ProjectSummary[]; onSwitch: (id: string) => void; onNew: () => void }) {
  const [isOpen, setIsOpen] = useState(false)
  const host = useRef<HTMLDivElement>(null)
  useDismiss(host, isOpen, () => setIsOpen(false))
  useKeepOnScreen(host, isOpen)

  return (
    <div className="pop-host project-switch" ref={host}>
      <button className="tool" onClick={() => setIsOpen(!isOpen)} title="Switch project">
        📁 {props.name} ▾
      </button>
      {isOpen && (
        <div className="popover projects" onMouseLeave={() => setIsOpen(false)}>
          <h3>Projects</h3>
          {props.projects.map(p => (
            <button
              key={p.id}
              className={`inbox-row${p.id === props.current ? ' on' : ''}`}
              onClick={() => {
                setIsOpen(false)
                if (p.id !== props.current) props.onSwitch(p.id)
              }}
            >
              <span className="inbox-title">
                {p.id === props.current ? '● ' : ''}
                {p.name}
              </span>
              <span className="count">{p.tracker === 'github' ? 'GitHub' : 'Azure DevOps'}</span>
            </button>
          ))}
          <button
            className="tool primary"
            onClick={() => {
              setIsOpen(false)
              props.onNew()
            }}
          >
            ＋ New project
          </button>
        </div>
      )}
    </div>
  )
}

export function App() {
  const [project, setProjectState] = useState<string | null | undefined>(undefined)
  const [isNewOpen, setIsNewOpen] = useState(false)
  const [problem, setProblem] = useState<string>()

  const choose = useCallback((id: string) => {
    setProject(id)
    setProjectState(id)
    try {
      localStorage.setItem('hq.project', id)
    } catch {
      // Storage refused: the server remembers the active project anyway.
    }
    void api.setActiveProject(id).catch(() => undefined)
  }, [])

  useEffect(() => {
    api
      .projects()
      .then(({ active, projects }) => {
        let remembered: string | null = null
        try {
          remembered = localStorage.getItem('hq.project')
        } catch {
          remembered = null
        }
        const id = projects.some(p => p.id === remembered) ? remembered : active ?? projects[0]?.id ?? null
        if (id) {
          setProject(id)
          setProjectState(id)
        } else {
          setProjectState(null)
        }
      })
      .catch(caught => setProblem(caught instanceof Error ? caught.message : String(caught)))
  }, [])

  if (problem) return <div className="main"><div className="page-head"><p className="error">{problem}</p></div></div>
  if (project === undefined) return <div className="main"><div className="page-head"><p className="count">Loading…</p></div></div>
  if (project === null || isNewOpen) {
    return (
      <div className="main">
        <div className="page-head">
          <h1 className="page-title">{project === null ? 'Welcome to Sprinter' : 'New project'}</h1>
          {project === null ? (
            // A first run: the whole guide, with the project form as its third step.
            <SetupGuide>
              <NewProjectForm onCreated={created => choose(created.id)} />
            </SetupGuide>
          ) : (
            <NewProjectForm
              onCreated={created => {
                setIsNewOpen(false)
                choose(created.id)
              }}
              onCancel={() => setIsNewOpen(false)}
            />
          )}
        </div>
      </div>
    )
  }

  return <ProjectApp key={project} project={project} onSwitch={choose} onNew={() => setIsNewOpen(true)} />
}

const isChatKey = (key: string) => key.startsWith('chat-')

/** "💬 Chat 14:32": a blank chat is named by when it was started, which its key holds. */
function chatLabel(key: string) {
  const started = new Date(parseInt(key.slice(5), 36))
  return `💬 Chat ${Number.isNaN(started.getTime()) ? '' : started.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
}

/** Who holds the machine-wide lock for test suites and pushes, who waits for it, and the latest runs on hover. */
function HeavyRuns({ heavy }: { heavy?: HeavyStatus }) {
  const [running, ...waiting] = heavy?.queue ?? []
  const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  const lines = [
    running ? `Running: ${running.lane} · ${running.what}${running.deadline ? ` (killed at ${clock(running.deadline)} if still going)` : ''}` : 'Nothing running',
    ...waiting.map((run, i) => `Waiting #${i + 1}: ${run.lane} · ${run.what}`),
    ...(heavy?.recent.length ? ['', 'Latest:', ...heavy.recent] : []),
  ]
  const minutes = running ? Math.max(0, Math.round((Date.now() - Date.parse(running.since)) / 60_000)) : 0
  return (
    <div className="prop-value" title={lines.join('\n')}>
      {running ? (
        <span>
          ▶ <b>{running.lane}</b> {running.what} · {minutes} min{waiting.length > 0 && ` · ${waiting.length} waiting`}
        </span>
      ) : (
        <span className="count">Idle. Sessions run test suites and pushes one at a time.</span>
      )}
    </div>
  )
}
