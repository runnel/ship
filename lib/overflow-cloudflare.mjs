import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { checkRuns } from './github.mjs';
import { fetchBranchTip, forcePush, overlayCommit, setRef, showFile } from './git.mjs';
import { ownerInfo } from './lock.mjs';
import { isInterrupted } from './interrupt.mjs';
import { capture } from './proc.mjs';
import { firstLine } from './shared.mjs';
import { tryPlace } from './overflow.mjs';

// A check that would wait long for the heavy lane can run on Cloudflare Workers Builds instead. ship
// pushes a commit to a private runner repository that a Worker is connected to; Cloudflare builds it,
// and the build command runs the check groups (lib/cloudflare-run.sh). The result is read off the check
// run the build leaves on that commit. ship has no Cloudflare credential and needs none: it only pushes
// with git and reads with gh. See docs/overflow.md, "Overflow to Cloudflare Workers Builds".

// The GitHub App that runs Workers Builds. A check run counts only if this app made it.
export const BUILD_APP = 'cloudflare-workers-and-pages';
export const OVERLAY_DIR = '.ship-run';
// The ref in the mirror that keeps the runner branch's chain of commits: the last one pushed.
export const tipRef = (branch) => `refs/ship/cloudflare/tip/${branch}`;

// The lock of a place: its runner repository and branch, which is what one build at a time is about, so two
// repositories with runners of their own never take each other's places.
export const placeLock = (repo, branch) => `cloudflare-${`${repo}/${branch}`.replace(/[^A-Za-z0-9._-]/g, '_')}`;

// How long after its start a build that is still going counts as holding its place: as long as a check may wait
// for one (`timeoutMin`), and this much more. Cloudflare documents a 20-minute build limit that builds have been
// seen to outlast; one that still says it is going after this has lost its end, and must not keep the place shut
// for ever.
export const BUILD_HOLDS_EXTRA_MS = 10 * 60_000;

// Whether the Worker of `place` is still building a commit of its branch: a build that a check gave up on
// (or one ship did not push) runs on, and a commit pushed now would wait behind it. Read off the check runs
// of the branch's tip; a branch that does not exist yet has built nothing. Throws when GitHub cannot say.
export async function placeBuilding({ d, repo, place, timeoutMin }) {
  let runs;
  try {
    runs = await checkRuns({ repo, sha: place.branch, gh: d.gh });
  } catch (e) {
    // No such branch (422), or no commit at all in the repository yet (409).
    if (/HTTP (404|409|422)/.test(`${e.stderr ?? ''} ${e.message ?? ''}`)) return false;
    throw e;
  }
  const since = (d.now ?? Date.now)() - timeoutMin * 60_000 - BUILD_HOLDS_EXTRA_MS;
  return runs.some((r) => r?.app?.slug === BUILD_APP && r.name === place.checkName && r.status !== 'completed'
    && !(Date.parse(r.started_at) < since));
}

// Decides whether this check goes to Cloudflare, with the interface of overflowGate (overflow.mjs):
// `ask(line)` is what the wait for the lane polls, `claim()` skips the look at the line. When either is
// true the check holds a place until `release()`. There are no minutes to count: ship has nothing to
// read Cloudflare's usage with, so the only limits are the places and the line. A place is a branch whose
// Worker builds one commit at a time; one that another check holds, or whose Worker is still building an
// earlier commit, is not free.
export function cloudflareGate({ d, owner, cloudflare }) {
  let askedAt = 0;
  let said = null;
  let place = null;
  const stay = (kind, why) => {
    if (kind !== said) d.out(`· Cloudflare: ${why}`);
    said = kind;
    return false;
  };
  const claim = async () => {
    let held = 0; // by another check
    let building = 0; // free of checks, but the Worker is still building
    let unread = null; // why a place's builds could not be read
    try {
      const me = await ownerInfo(owner);
      for (let i = 0; i < cloudflare.maxRunning; i++) {
        const at = cloudflare.places[i];
        const free = await tryPlace(d, placeLock(cloudflare.repo, at.branch), me);
        if (!free) { held++; continue; }
        let busy = true;
        try {
          if (await placeBuilding({ d, repo: cloudflare.repo, place: at, timeoutMin: cloudflare.timeoutMin })) building++;
          else busy = false;
        } catch (e) {
          unread = firstLine(e.stderr) || firstLine(e.message);
        }
        if (busy) {
          await free.release().catch(() => {});
          continue;
        }
        place = { ...free, ...at };
        d.out(`▸ running on Cloudflare Workers Builds instead${cloudflare.places.length > 1 ? ` (${at.branch})` : ''}`);
        return true;
      }
    } catch (e) {
      return stay('no place', `no place could be taken (${firstLine(e.message)})`);
    }
    if (unread) return stay('unread', `the runner's builds could not be read (${unread})`);
    if (building === 0) return stay('places', `${cloudflare.maxRunning} run(s) going already`);
    return stay(`building ${held}/${building}`, `${held} run(s) going, ${building} place(s) still building a commit no check waits for`);
  };
  return {
    claim,
    ask: async (line) => {
      if (!line || line.ahead.length < cloudflare.minAhead) return false;
      if (Date.now() - askedAt < d.overflowAskMs) return false;
      askedAt = Date.now();
      return claim();
    },
    get place() { return place; },
    release: async () => {
      const held = place;
      place = null;
      if (held) await held.release().catch(() => {});
    },
  };
}

// What the build may see of this check, as { file name: content }. All of it comes from this machine
// and from main, never from the pull request's tree: the config and the setup script are main's. The
// nonce is read by nobody: it makes every commit change a file, so that checking the same tree again is
// not a commit Workers Builds may skip for changing nothing it watches.
export function overlayFiles({ run, config, groups, files, shipSha, env, setup, nonce }) {
  return {
    'run.sh': run,
    'config.mjs': config,
    groups: `${groups.join(',')}\n`,
    'changed-files': files.map((f) => `${f}\n`).join(''),
    'ship-sha': `${shipSha}\n`,
    nonce: `${nonce}\n`,
    // Only the groups that run, so that the file says what this build uses.
    'env.json': `${JSON.stringify(Object.fromEntries(groups.filter((g) => Object.hasOwn(env, g)).map((g) => [g, env[g]])))}\n`,
    ...(setup === null ? {} : { 'setup.sh': setup }),
  };
}

// The check runs this build left on its commit, in any state: this app, this commit, this name.
export const ourRuns = (runs, { sha, checkName }) => runs.filter((r) => r?.head_sha === sha && r.app?.slug === BUILD_APP && r.name === checkName);

// The answer of the build in the check runs of its commit: { done: false } while there is none,
// { done: true, ok: true, url } for green, { done: true, ok: false, conclusion, url } for any other end.
// Only a run that this app made, on this commit, under this name counts: another app's run, a run on
// another commit and a run of another name are all somebody else's say, and can neither pass nor fail
// the check. Only a completed run is read. Green is a completed run that succeeded, with no completed run
// of ours on that commit that did not: a failure beside a success (a build run again) is not green.
export function buildVerdict(runs, { sha, checkName }) {
  const over = ourRuns(runs, { sha, checkName }).filter((r) => r.status === 'completed');
  const bad = over.find((r) => r.conclusion !== 'success');
  if (bad) return { done: true, ok: false, conclusion: bad.conclusion, url: bad.html_url ?? null };
  if (over.length > 0) return { done: true, ok: true, url: over[0].html_url ?? null };
  return { done: false };
}

// The check as a build on Cloudflare. Green is the only answer taken from it: { ok: true, url } (the
// check run's page), or { ok: false, why, url } for everything else, which the caller answers by checking
// here. Once `isStopped()` is true, or ship is interrupted, the wait ends; the build itself runs on, as it
// cannot be cancelled without a Cloudflare credential, and its result is ignored. `onStarted({ url })` is
// told the commit as soon as it is pushed.
export async function runOnCloudflare({ d, mirror, mainSha, tree, groups, files, config, cloudflare, label, place, isStopped = () => false, onStarted }) {
  const ref = `refs/ship/cloudflare/${randomBytes(6).toString('hex')}`; // the branch's tip, for this call alone
  let sha;
  try {
    const treeSha = (await capture('git', ['-C', tree, 'rev-parse', 'HEAD^{tree}'])).trim();
    // main's copy of the script, like main's config: a pull request cannot change what runs first.
    const setup = cloudflare.setup === null ? null : await showFile(mirror, mainSha, cloudflare.setup);
    if (cloudflare.setup !== null && setup === null) return { ok: false, why: `the setup script ${cloudflare.setup} is not on main` };
    const remote = d.remoteUrl(cloudflare.repo);
    // The branch's tip is the parent, so that the push sends only what is new.
    const parent = await fetchBranchTip(mirror, remote, place.branch, ref);
    const overlay = overlayFiles({
      run: await readFile(new URL('./cloudflare-run.sh', import.meta.url)),
      config, groups, files, shipSha: await d.shipSha(), env: cloudflare.env, setup, nonce: randomBytes(12).toString('hex'),
    });
    const made = await overlayCommit(mirror, { tree: treeSha, dir: OVERLAY_DIR, files: overlay, parent, message: `ship check ${label}` });
    if (isInterrupted()) return { ok: false, why: 'interrupted' };
    if (isStopped()) return { ok: false, why: 'stopped', stopped: true };
    await forcePush(mirror, remote, made.commit, place.branch);
    sha = made.commit;
    // The chain stays reachable, so that git does not prune it and the next fetch does not bring it
    // again. Best effort: checks at once each set it to their own commit, and the last one stays.
    await setRef(mirror, tipRef(place.branch), sha).catch(() => {});
  } catch (e) {
    return { ok: false, why: `the Cloudflare run could not be started (${firstLine(e.stderr) || firstLine(e.message)})` };
  } finally {
    await capture('git', ['--git-dir', mirror, 'update-ref', '-d', ref], { cwd: dirname(mirror) }).catch(() => {});
  }
  const commitUrl = `https://github.com/${cloudflare.repo}/commit/${sha}`;
  d.out(`· Cloudflare run: ${commitUrl}`);
  await writeFile(join(place.dir, 'run.json'), JSON.stringify({ url: commitUrl, startedAt: new Date().toISOString() })).catch(() => {});
  await onStarted({ url: commitUrl });

  const begun = Date.now();
  const startMs = d.cloudflareQueueMs ?? cloudflare.startMin * 60_000;
  const give = (why, url = commitUrl) => ({ ok: false, why, url });
  let answered = Date.now();
  let started = false;
  for (;;) {
    if (isInterrupted()) return give('interrupted');
    if (isStopped()) return { ...give('stopped'), stopped: true };
    await d.sleep(d.cloudflarePollMs);
    const now = Date.now();
    let runs;
    try {
      runs = await checkRuns({ repo: cloudflare.repo, sha, gh: d.gh });
      answered = Date.now();
    } catch (e) {
      if (now - answered >= d.cloudflareBlindMs) return give(`GitHub has not answered for ${Math.round(d.cloudflareBlindMs / 60_000)} min (${firstLine(e.stderr) || firstLine(e.message)})`);
      continue;
    }
    const v = buildVerdict(runs, { sha, checkName: place.checkName });
    if (v.done) {
      if (v.ok) return { ok: true, url: v.url ?? commitUrl };
      return give(v.conclusion === 'failure' ? 'the Cloudflare build was red' : `the Cloudflare build ended as ${v.conclusion}`, v.url ?? commitUrl);
    }
    // Only a completed run is read: while the build is running there is a check run that is not over, and
    // ship waits. A build with no check run has not started, and it may never: Workers Builds can skip a
    // build that is still waiting for a machine when a newer commit reaches the branch, and a skipped build
    // leaves nothing to read. So the wait for a first check run is short, and the wait for a result is not.
    started ||= ourRuns(runs, { sha, checkName: place.checkName }).length > 0;
    if (!started && now - begun >= startMs) return give(`the Cloudflare build had not started after ${Math.round(startMs / 60_000)} min`);
    if (now - begun >= cloudflare.timeoutMin * 60_000) return give(`the Cloudflare build had no result after ${cloudflare.timeoutMin} min`);
  }
}
