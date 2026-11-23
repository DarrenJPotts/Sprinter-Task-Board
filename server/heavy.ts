import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { HeavyStatus } from '../shared/types.js'
import { HQ_DIR } from './config.js'
import { logError } from './log.js'

// One copy per machine, outside any repo, so every session's runs queue on the same lock.
const DIR = join(HQ_DIR, 'heavy')
// Forward slashes: the same path works in PowerShell, cmd and Git Bash.
export const HEAVY_SCRIPT = join(DIR, 'heavy.mjs').replace(/\\/g, '/')
const QUEUE = join(DIR, 'queue')
const LOG = join(DIR, 'heavy.log')
const RECENT = 8

/** Puts the lock script where the sessions' rules point, refreshing it when the app ships a newer one. */
export function installHeavy() {
  try {
    // tools/ sits beside server/ in a checkout and beside build/ in the packaged app.
    const source = readFileSync(fileURLToPath(new URL('../tools/heavy.mjs', import.meta.url)), 'utf8')
    mkdirSync(QUEUE, { recursive: true })
    if (!existsSync(HEAVY_SCRIPT) || readFileSync(HEAVY_SCRIPT, 'utf8') !== source) writeFileSync(HEAVY_SCRIPT, source)
  } catch (caught) {
    logError('heavy lock', caught)
  }
}

/** The heavy-run rules every session gets, on one line: a line break would end the command typed into its terminal. */
export const heavyRules = (lane: string) => {
  const run = `node ${HEAVY_SCRIPT}`
  return [
    'Several Claude sessions run on this PC, and heavy check runs share one lock so they take turns instead of starving the CPU and timing out.',
    `Wrap each heavy command in it: dotnet test, any solution-wide dotnet build, pnpm verify, any turbo run, any whole-package vitest or jest run, Playwright or e2e, and git push when a pre-push hook runs the full suite. The form is: ${run} run --lane ${lane} --what "<ticket> <step>" -- <command>.`,
    'A single test file (vitest run path/x.test.ts, dotnet test --filter ...) is cheap and needs no lock.',
    'Only one heavy run holds the lock; the others wait in FIFO order. Never kill or skip a waiting run. Sub-agents follow the same rule: never fan out two agents that both run suites.',
    `${run} status shows who holds the lock and who is queued; heavy.log beside it has the history.`,
    'Each run has a hard timeout of 45 minutes; --timeout <min> overrides it. exit=124 ... TIMEOUT means the run was killed, not that the code failed: re-run that step once on its own, and if it times out again, split it.',
    "A test that times out in a package you didn't touch isn't a failure until it has been re-run alone under the lock.",
    'Never use --no-verify to skip a hook to save time.',
  ].join(' ')
}

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (caught) {
    return (caught as NodeJS.ErrnoException).code === 'EPERM'
  }
}

type Ticket = { pid: number; lane: string; what: string; at: string; startedAt?: string; deadline?: string }

/** Who holds the lock, who waits, and the last runs. Read-only: reaping dead tickets is the script's job. */
export function heavyStatus(): HeavyStatus {
  const queue: HeavyStatus['queue'] = []
  try {
    for (const file of readdirSync(QUEUE).filter(f => f.endsWith('.json')).sort()) {
      try {
        const ticket = JSON.parse(readFileSync(join(QUEUE, file), 'utf8')) as Ticket
        if (isAlive(ticket.pid)) queue.push({ lane: ticket.lane, what: ticket.what, since: ticket.startedAt ?? ticket.at, deadline: ticket.deadline })
      } catch {
        // A ticket being written right now; the next poll reads it.
      }
    }
  } catch {
    // No queue yet: nothing has run.
  }
  let recent: string[] = []
  try {
    recent = readFileSync(LOG, 'utf8').trim().split('\n').slice(-RECENT).reverse()
  } catch {
    // No runs yet.
  }
  return { queue, recent }
}
