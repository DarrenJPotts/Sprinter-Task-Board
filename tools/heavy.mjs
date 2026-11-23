#!/usr/bin/env node
// Machine-wide lock for heavy check runs (dotnet test, pnpm verify/turbo, e2e, git push with
// its pre-push suite). Every lane on this PC wraps heavy commands in it so only one suite
// runs at a time and nothing times out from CPU contention.
//
//   node heavy.mjs run --lane lane-3 --what "13.3 pre-push" -- git push origin HEAD:dev
//   node heavy.mjs run --lane C --what "20.252 e2e" --timeout 60 -- <cmd>
//   node heavy.mjs status
//
// Fair FIFO: each caller drops a ticket; the oldest live ticket runs. Dead PIDs are reaped.
//
// HARD TIMEOUT (added 2026-10-15, retro recommendation 6): a run that holds the lock longer than
// --timeout minutes (default HEAVY_TIMEOUT_MIN, else 45) has its whole process tree killed, the
// lock released and `exit=124` logged. One overnight hang held the lock for 15.9 h and froze
// every lane. The check is against the wall clock every 15 s, so it also fires on wake after the
// PC slept through a run. A waiter that finds the RUNNING ticket's holder past its deadline by
// more than 5 minutes (its own timer could not fire: the holder itself is frozen) removes that
// ticket and logs `REAPED`.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// fileURLToPath, not the URL's pathname: that keeps %20 and %7E, so a path with a space or ~ broke.
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'queue');
const log = path.join(dir, '..', 'heavy.log');
fs.mkdirSync(dir, { recursive: true });

const DEFAULT_TIMEOUT_MIN = Number(process.env.HEAVY_TIMEOUT_MIN) || 45;
const REAP_GRACE_MS = 5 * 60_000;

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const tickets = () => fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
  .map((f) => { try { return { f, ...JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) }; } catch { return null; } })
  .filter(Boolean)
  .filter((t) => { if (alive(t.pid)) return true; fs.rmSync(path.join(dir, t.f), { force: true }); return false; });
const note = (s) => fs.appendFileSync(log, `${new Date().toISOString()} ${s}\n`);

const killTree = (pid) => {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
  else { try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } }
};

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'status') {
  const t = tickets();
  if (!t.length) console.log('idle — no heavy run queued');
  t.forEach((x, i) => console.log(`${i === 0 ? 'RUNNING' : `queued#${i}`}  ${x.lane}  ${x.what}  since ${x.startedAt ?? x.at}${x.deadline ? `  (deadline ${x.deadline})` : ''}`));
  process.exit(0);
}
if (cmd !== 'run') { console.error('usage: heavy.mjs run [--lane L] [--what W] [--timeout MIN] -- <command...> | status'); process.exit(2); }

const sep = rest.indexOf('--');
if (sep < 0 || sep === rest.length - 1) { console.error('missing -- <command>'); process.exit(2); }
const opts = Object.fromEntries(rest.slice(0, sep).join(' ').split(/\s*--/).filter(Boolean).map((p) => { const [k, ...v] = p.split(' '); return [k, v.join(' ')]; }));
const argv = rest.slice(sep + 1);
const timeoutMin = Number(opts.timeout) > 0 ? Number(opts.timeout) : DEFAULT_TIMEOUT_MIN;
const me = { pid: process.pid, lane: opts.lane || path.basename(process.cwd()), what: opts.what || argv.join(' ').slice(0, 80), at: new Date().toISOString() };
const file = path.join(dir, `${Date.now().toString().padStart(15, '0')}-${process.pid}.json`);
fs.writeFileSync(file, JSON.stringify(me));
const release = () => fs.rmSync(file, { force: true });
let child = null;
process.on('exit', release);
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => { if (child?.pid) killTree(child.pid); release(); process.exit(130); });

let announced = false;
for (;;) {
  const t = tickets();
  if (t[0]?.pid === process.pid) break;
  const head = t[0];
  if (head?.deadline && Date.now() > Date.parse(head.deadline) + REAP_GRACE_MS) {
    // The holder is past its own deadline and its timer has not fired: it is frozen. Free the lock.
    note(`REAPED ${head.lane} ${head.what} pid=${head.pid} (past its ${head.timeoutMin ?? '?'} min deadline ${head.deadline})`);
    killTree(head.pid);
    fs.rmSync(path.join(dir, head.f), { force: true });
    continue;
  }
  if (!announced) { console.log(`[heavy] waiting — ${head?.lane} is running "${head?.what}" (${t.findIndex((x) => x.pid === process.pid)} ahead)`); announced = true; }
  await new Promise((r) => setTimeout(r, 5000));
}
const started = Date.now();
const deadline = new Date(started + timeoutMin * 60_000).toISOString();
fs.writeFileSync(file, JSON.stringify({ ...me, startedAt: new Date(started).toISOString(), timeoutMin, deadline }));
note(`START ${me.lane} ${me.what}`);
console.log(`[heavy] lock held by ${me.lane}: ${me.what} (hard timeout ${timeoutMin} min)`);
const q = (a) => (/[\s"&|<>^()=;]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
child = spawn(argv.map(q).join(' '), { stdio: 'inherit', shell: true, detached: process.platform !== 'win32' });
let timedOut = false;
const watchdog = setInterval(() => {
  if (Date.now() - started < timeoutMin * 60_000) return;
  timedOut = true;
  clearInterval(watchdog);
  console.error(`\n[heavy] TIMEOUT — "${me.what}" held the lock for ${timeoutMin} min; killing it and releasing the lock (exit 124)`);
  killTree(child.pid);
  // If the tree does not die promptly, still release: the lock matters more than a tidy exit.
  setTimeout(() => {
    note(`END   ${me.lane} ${me.what} exit=124 ${Math.round((Date.now() - started) / 1000)}s TIMEOUT after ${timeoutMin}min`);
    release();
    process.exit(124);
  }, 10_000).unref();
}, 15_000);
child.on('exit', (code) => {
  clearInterval(watchdog);
  const exit = timedOut ? 124 : code ?? 1;
  note(`END   ${me.lane} ${me.what} exit=${exit} ${Math.round((Date.now() - started) / 1000)}s${timedOut ? ` TIMEOUT after ${timeoutMin}min` : ''}`);
  release();
  process.exit(exit);
});
