import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { capture } from './proc.mjs';
import { ensureMirror, revParse, addWorktree, removeWorktree, showFile, MIRROR_ROOT } from './git.mjs';
import { parseRepoFromUrl, defaultBranch } from './github.mjs';
import { loadConfigSource } from './config.mjs';
import { ownerInfo } from './lock.mjs';
import { onInterrupt, isInterrupted } from './interrupt.mjs';
import { lockWithin, sharedCleanup, repoKeyOf, sweepWorktrees, abortedError } from './shared.mjs';
import { readCredentials } from './cloudflare.mjs';
import { SHIP_TMP, SHIP_HOME } from './paths.mjs';
import { lineOut } from './screen.mjs';

export function deployDeps() {
  return {
    gh: 'gh',
    remoteUrl: (repo) => `https://github.com/${repo}.git`,
    mirrorRoot: MIRROR_ROOT,
    tmpRoot: SHIP_TMP,
    logRoot: join(SHIP_HOME, 'logs'),
    stateRoot: SHIP_HOME, // holds/ and acks/
    out: lineOut(),
    pollMs: 5000,
    fetch: globalThis.fetch,
    readCredentials,
    probeWindowMs: 60_000,
    probeIntervalMs: 3000,
    settleWindowMs: 30_000,
    uploadListWindowMs: 90_000, // how long a deploy waits for Cloudflare to list the version it just uploaded
    settleMs: 90_000, // a deploy's re-read of main, and the judging of what it found, while it holds the heavy lane
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

export async function repoFromCwd(cwd) {
  return parseRepoFromUrl(await capture('git', ['-C', cwd, 'remote', 'get-url', 'origin']));
}

// Fetches the mirror under its lock and returns main's tip. The default branch comes from GitHub
// before the lock is taken: a hung `gh` must not hold every other run of this repo. A caller that
// already knows the default branch passes it, and `gh` is not asked. A fetch that a passing fault
// ended is tried again (`d.fetchRetryMs`, the waits); a caller that looks again by itself passes none,
// so that waits do not stack and the lock is not held through them.
export async function syncMirror({ repo, d, mainBranch: known }) {
  const key = repoKeyOf(repo);
  const mainBranch = known ?? await defaultBranch({ repo, gh: d.gh, timeoutMs: d.ghTimeoutMs ?? 0 });
  const release = await lockWithin(join(d.tmpRoot, 'locks', `mirror-${key}`), await ownerInfo({ repo }), {
    pollMs: d.pollMs, waitMs: d.lockWaitMs ?? 0, what: `the mirror lock of ${repo}`,
  });
  try {
    const mirror = await ensureMirror(repo, { root: d.mirrorRoot, url: d.remoteUrl(repo), fetchTimeoutMs: d.fetchTimeoutMs ?? 0, fetchRetryMs: d.fetchRetryMs, onRetry: d.out });
    const mainSha = await revParse(mirror, `refs/heads/${mainBranch}`);
    return { repo, key, mirror, mainBranch, mainSha };
  } finally {
    await release();
  }
}

// A fresh worktree at `sha`, with the config of that commit evaluated against it. `close` removes
// it (also run by an interrupt) and may be called more than once. Once the process is interrupted no
// worktree is created: the unwind only runs the handlers registered before it began.
export async function openTree({ d, r, sha, label }) {
  if (isInterrupted()) throw abortedError();
  await sweepWorktrees(join(d.tmpRoot, 'w'));
  const wt = join(d.tmpRoot, 'w', `${label}-${sha.slice(0, 7)}-${randomBytes(2).toString('hex')}`);
  const remove = sharedCleanup(() => removeWorktree(r.mirror, wt));
  const off = onInterrupt(remove);
  const close = async () => {
    await remove();
    await removeWorktree(r.mirror, wt).catch(() => {}); // also catches a worktree created after the shared removal ran
    if (!isInterrupted()) off();
  };
  try {
    if (isInterrupted()) throw abortedError(); // an interrupt may have landed during the sweep
    await addWorktree(r.mirror, wt, sha);
    const source = await showFile(r.mirror, sha, 'ship.config.mjs');
    if (source === null) throw new Error(`no ship.config.mjs at ${r.mainBranch}@${sha.slice(0, 7)}`);
    const config = await loadConfigSource(source, { root: wt });
    if (config.mainBranch !== r.mainBranch) throw new Error(`config mainBranch ${config.mainBranch} is not ${r.mainBranch}`);
    return { wt, config, close };
  } catch (e) {
    await close().catch(() => {}); // the original error is the one to report
    throw e;
  }
}

export const prRefs = (subjects) =>
  subjects.map((s) => s.match(/\(#(\d+)\)\s*$/)?.[1]).filter(Boolean).map((n) => `#${n}`).join(' ');

// What a deploy of these commits ships: "ships 3 commit(s): #9 #12 + 1 without a PR number".
export function shipsText(subjects) {
  const refs = prRefs(subjects);
  const bare = subjects.filter((s) => !/\(#\d+\)\s*$/.test(s)).length;
  return `ships ${subjects.length} commit(s)${refs ? `: ${refs}` : ''}${refs && bare ? ` + ${bare} without a PR number` : ''}`;
}
