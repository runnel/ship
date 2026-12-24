import { spawn, execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);
const ENV_KEYS = ['HOME', 'PATH', 'SHELL', 'USER', 'TMPDIR', 'LANG', 'NODE_COMPILE_CACHE'];
const TERM_GRACE_MS = 2000; // between SIGTERM and SIGKILL of a stopped process tree
const STREAM_GRACE_MS = 2000; // after a command exits: how long a descendant may still hold its output
const active = new Set(); // pids of running `run` commands
const captures = new Set(); // pids of running `capture` children: ship's own helpers, never part of a step
let aborted = false; // set by killActiveChildren: from then on run() starts nothing and reports 130

// ship's own bin/, which holds `ship`: first on a step's PATH, so a step that calls ship gets the one
// running it, here and on an overflow runner (where nothing else puts ship on PATH).
const SHIP_BIN = fileURLToPath(new URL('../bin', import.meta.url));

// Children never inherit the caller's environment: a session's shell can carry secrets and
// build-time variables that would leak into a bundle. TMPDIR is kept (tools write there),
// NODE_COMPILE_CACHE too (without it Node tools fill TMPDIR with their compile cache), and
// LC_ALL must be a real locale or PostgreSQL refuses to start on macOS.
export function buildEnv(extra = {}, base = process.env) {
  const env = {};
  for (const k of ENV_KEYS) if (base[k] !== undefined) env[k] = base[k];
  env.PATH = base.PATH ? `${SHIP_BIN}:${base.PATH}` : SHIP_BIN;
  env.LC_ALL = base.LC_ALL && base.LC_ALL !== 'C' ? base.LC_ALL : 'en_US.UTF-8';
  env.CI = 'true';
  return { ...env, ...extra };
}

export function capture(file, args, opts = {}) {
  const p = execFileP(file, args, { maxBuffer: 256 * 1024 * 1024, ...opts });
  const pid = p.child?.pid;
  if (pid) captures.add(pid);
  return p.then(({ stdout }) => stdout).finally(() => { if (pid) captures.delete(pid); });
}

// Like `capture`, but past `timeoutMs` the whole process tree is killed and the rejection carries
// `timedOut: true`. execFile's own `timeout` signals only the direct child, and git runs its transport
// in a child of its own that would outlive it. Each process is stopped (SIGSTOP: a stopped process
// cannot fork) before its children are listed, then all are killed. The tree stays in ship's process
// group, so an interrupt still reaches it. Pipes are destroyed so that a process the walk missed
// (a double fork) cannot hold the rejection back until it exits.
export function captureWithin(file, args, timeoutMs, opts = {}) {
  const p = execFileP(file, args, { maxBuffer: 256 * 1024 * 1024, ...opts });
  const pid = p.child?.pid;
  if (pid) captures.add(pid);
  let timedOut = false;
  const freeze = async (target) => {
    try { process.kill(target, 'SIGSTOP'); } catch { return []; }
    const all = [target];
    for (const kid of await children(target)) all.push(...(await freeze(kid)));
    return all;
  };
  const timer = setTimeout(async () => {
    timedOut = true;
    const targets = isPid(pid) ? await freeze(pid) : [];
    for (const t of targets) { try { process.kill(t, 'SIGKILL'); } catch { /* gone */ } }
    p.child.stdout?.destroy();
    p.child.stderr?.destroy();
  }, timeoutMs);
  return p.then(({ stdout }) => stdout, (e) => { throw timedOut ? Object.assign(e, { timedOut: true }) : e; })
    .finally(() => { clearTimeout(timer); if (pid) captures.delete(pid); });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Only real pids are ever signalled: process.kill(0, ...) is "my whole process group" and a
// negative pid another group, which no parse of pgrep's output may turn into by accident.
export const isPid = (pid) => Number.isInteger(pid) && pid > 0;

function alive(pid) {
  if (!isPid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

async function children(pid) {
  try {
    return (await capture('pgrep', ['-P', String(pid)])).split('\n').filter(Boolean).map(Number).filter(isPid);
  } catch {
    return []; // pgrep exits 1 when there are none
  }
}

async function descendants(pid) {
  let out = '';
  try {
    out = await capture('pgrep', ['-P', String(pid)]);
  } catch {
    return []; // pgrep exits 1 when there are none
  }
  const kids = out.split('\n').filter(Boolean).map(Number).filter(isPid);
  const all = [...kids];
  for (const k of kids) all.push(...(await descendants(k)));
  return all;
}

// bin/ship.mjs runs ship in a session of its own (detached: setsid), which makes ship the leader of
// its process group and leaves it without a controlling terminal, so every process a step started
// (npm, a build, a daemon) is a member of that group, including orphans re-parented to init that a
// walk down from the step's pid can no longer reach. Anything else shares its group with processes
// that are not ship's and never signals it: a test runner or a ship started by hand (not the
// leader), and a ship that leads a group but owns a terminal (a shell job such as `ship check |
// tee log`, whose `tee` is the user's). A `ps` that prints `-` for "no terminal" (FreeBSD) reads as
// "has one": no group signals there, which is the safe way to be wrong.
export function ownsItsGroup({ pid, pgid, tty }) {
  return Number(pgid) === pid && /^\?{1,2}$/.test(String(tty ?? '').trim());
}

let leader;
async function ownsGroup() {
  if (leader === undefined) {
    try {
      const [pgid, tty] = (await capture('ps', ['-o', 'pgid=,tty=', '-p', String(process.pid)])).trim().split(/\s+/);
      leader = ownsItsGroup({ pid: process.pid, pgid, tty });
    } catch {
      leader = false;
    }
  }
  return leader;
}

// The group's members that are not ship's own: its helpers (`capture`) are not, and neither are the
// processes those started (git runs git-remote-https and index-pack, gh its own helpers).
async function groupMembers() {
  let members;
  try {
    members = (await capture('pgrep', ['-g', String(process.pid)])).split('\n').filter(Boolean).map(Number)
      .filter((p) => isPid(p) && p !== process.pid && !captures.has(p));
  } catch {
    return []; // pgrep exits 1 when nothing matches
  }
  if (members.length === 0) return members;
  const helpers = new Set();
  for (const pid of [...captures]) for (const d of await descendants(pid)) helpers.add(d);
  return members.filter((p) => !helpers.has(p));
}

// SIGTERM, then SIGKILL for whatever survived the grace period. Awaited, so that ship never exits
// with a pending kill timer and leaves descendants running in a deleted worktree.
async function stop(pids) {
  const hit = (sig) => pids.filter(isPid).forEach((p) => { try { process.kill(p, sig); } catch { /* gone */ } });
  hit('SIGTERM');
  const until = Date.now() + TERM_GRACE_MS;
  while (Date.now() < until && pids.some(alive)) await sleep(50);
  hit('SIGKILL');
}

async function killTree(pid, { wholeGroup }) {
  const targets = new Set([pid, ...(await descendants(pid))]);
  if (wholeGroup && (await ownsGroup())) for (const p of await groupMembers()) targets.add(p);
  await stop([...targets]);
}

// Interrupt: stop every running command with its descendants and, as group leader, everything
// else ship started that is still alive.
export async function killActiveChildren() {
  aborted = true;
  const targets = new Set();
  for (const pid of active) {
    targets.add(pid);
    for (const d of await descendants(pid)) targets.add(d);
  }
  if (await ownsGroup()) for (const p of await groupMembers()) targets.add(p);
  await stop([...targets]);
}

// A check whose result can no longer be used: stop the commands running now with everything they
// started, but leave `run` usable (unlike an interrupt, the process goes on). The caller starts no
// further command; stopStrays sweeps what is left once none is running.
export async function stopActiveCommands() {
  const targets = new Set();
  for (const pid of active) {
    targets.add(pid);
    for (const d of await descendants(pid)) targets.add(d);
  }
  if (targets.size > 0) await stop([...targets]);
}

// Stops everything still running in ship's process group except ship and its own helpers, and says
// how many. Only as group leader (see ownsItsGroup).
export async function sweepGroup() {
  if (!(await ownsGroup())) return 0;
  const members = await groupMembers();
  if (members.length > 0) await stop(members);
  return members.length;
}

// A check is over: whatever its commands left running in ship's process group (a build worker, a
// dev server started without detaching) would outlive ship and stack with the next heavy check,
// which is what lanes exist to prevent. Between commands it is left alone (a later step may use
// it), and never while a command runs.
export async function stopStrays() {
  return active.size > 0 ? 0 : sweepGroup();
}

export function run(command, { cwd, env, logFile, tailLines = 40, timeoutMs = 0 }) {
  if (aborted) return Promise.resolve({ code: 130, signal: null, durationMs: 0, tail: ['✗ not started: ship was interrupted'] });
  return new Promise((resolve) => {
    const started = Date.now();
    const log = createWriteStream(logFile, { flags: 'a' });
    log.write(`\n$ ${command}\n`);
    const child = spawn('/bin/bash', ['-c', command], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    active.add(child.pid);
    const tail = [];
    const pending = { out: '', err: '' };
    const push = (line) => {
      tail.push(line);
      if (tail.length > tailLines) tail.shift();
    };
    const onData = (key) => (buf) => {
      log.write(buf);
      const lines = (pending[key] + buf.toString('utf8')).split('\n');
      pending[key] = lines.pop();
      lines.forEach(push);
    };
    child.stdout.on('data', onData('out'));
    child.stderr.on('data', onData('err'));

    let timedOut = false;
    let done = false;
    let exit = null;
    let timer = null;
    let streamGrace = null;
    // Resolve once, from whichever comes first: the streams closing, the command having exited for
    // STREAM_GRACE_MS while a descendant still holds them, or the kill after a timeout.
    const settle = (code, signal) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(streamGrace);
      active.delete(child.pid);
      child.stdout.destroy();
      child.stderr.destroy();
      if (pending.out) push(pending.out);
      if (pending.err) push(pending.err);
      if (timedOut) push(`✗ timed out after ${Math.round(timeoutMs / 1000)}s`);
      log.end();
      // A command that was stopped by an interrupt may exit 0 (a trap, a graceful shutdown): that
      // is not a result to build on.
      resolve({ code: aborted ? 130 : timedOut ? 124 : (code ?? 1), signal, durationMs: Date.now() - started, tail });
    };
    child.on('error', (e) => {
      push(`spawn error: ${e.message}`);
      settle(1, null);
    });
    child.on('exit', (code, signal) => {
      exit = { code, signal };
      if (done) return; // settled by the kill after a timeout; nothing left to wait for
      streamGrace = setTimeout(() => settle(code, signal), STREAM_GRACE_MS);
    });
    child.on('close', (code, signal) => settle(code, signal));
    if (timeoutMs > 0) {
      timer = setTimeout(async () => {
        timedOut = true;
        try {
          await killTree(child.pid, { wholeGroup: active.size === 1 });
        } finally {
          settle(exit?.code ?? null, exit?.signal ?? null);
        }
      }, timeoutMs);
    }
  });
}
