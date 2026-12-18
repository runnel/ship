import { join } from 'node:path';
import { addedIn, changedFiles, commitTimeMs, commitsTouching, hasCommit, listTree, mirrorPath, showFile } from './git.mjs';
import { loadConfigSource } from './config.mjs';
import { matchesAny, pendingFile } from './glob.mjs';
import { ownerInfo, tryLock } from './lock.mjs';
import { openTree, prRefs, syncMirror } from './repo.mjs';
import { cloudflareFor } from './cloudflare.mjs';
import { planDeploy } from './plan.mjs';
import { localTime, timeOr } from './report.mjs';
import { readAcks, readHold } from './state.mjs';
import { unclearedMigrations } from './deploy.mjs';
import { clearHint, firstLine, writeJsonAtomic } from './shared.mjs';
import { isInterrupted } from './interrupt.mjs';
import { landDir, lineEmpty, lineState, readJson } from './land-line.mjs';
import { deployRunning, readDeploys } from './land-deploy.mjs';
import { claimMarker, markedAtMs, markedFiles, notifyOwner, releaseMarker } from './notify.mjs';
import { combinedFloors, contains } from './land-floors.mjs';

export { contains, recordFloors } from './land-floors.mjs';

// What a merge brings, read from the merge commit itself: its config, the deployables it touches (a
// pending file in the merge commit's own diff) and the migration files it adds.
export async function landedChanges({ d, r, mergeSha }) {
  const tree = await openTree({ d, r, sha: mergeSha, label: 'l' });
  try {
    const { config } = tree;
    const files = await changedFiles(r.mirror, `${mergeSha}^`, mergeSha);
    const touched = config.deployables.filter((dep) => files.some(pendingFile(dep, config.docsOnly))).map((dep) => dep.name);
    let added = [];
    if (config.migrations) {
      const present = new Set(await listTree(r.mirror, mergeSha));
      added = files.filter((f) => matchesAny(f, config.migrations.paths) && present.has(f));
    }
    return { config, touched, added };
  } finally {
    await tree.close();
  }
}

// What is live in a repository, for every land that waits there: one file, refreshed by whichever
// land holds the small refresh lock, and read by the others. A poll makes no Cloudflare calls of its
// own: reading a repository's deployables costs dozens of paginated API calls.
const cacheFile = (d, repo) => join(landDir(d, repo), 'live.json');

export const readLiveCache = (d, repo) => readJson(cacheFile(d, repo));

// When the oldest commit on main that a deployable has not shipped was made: the deploy deadline
// counts from it. Only a deployable the plan calls pending counts. One a deploy would not run (held,
// blocked, or skipped because it waits for one that is) has a backlog that waits for the owner, and
// counting it would put every deadline in the past while that lasts. One the plan calls live has
// commits but nothing to ship (a change and its revert): the plan judges by the tree, not the commits.
async function oldestUnlive({ r, config, entries }) {
  let oldest = null;
  for (const e of entries) {
    if (e.live.state !== 'known' || e.status !== 'pending' || !(await hasCommit(r.mirror, e.live.sha))) continue;
    const pending = await commitsTouching(r.mirror, e.live.sha, r.mainSha, pendingFile(e.dep, config.docsOnly));
    if (pending.length === 0) continue;
    const at = await commitTimeMs(r.mirror, pending.at(-1).sha);
    oldest = oldest === null ? at : Math.min(oldest, at);
  }
  return oldest;
}

export async function refreshLiveCache({ d, repo }) {
  const release = await tryLock(join(landDir(d, repo), 'refresh'), await ownerInfo({ repo, command: 'land live read' }));
  if (!release) return null;
  try {
    // Stamped before anything is read: a refresh that was under way when a deploy ended may show what
    // was live before it, so it must count as older than that end.
    const readAt = new Date(d.now()).toISOString();
    const r = await syncMirror({ repo, d });
    const tree = await openTree({ d, r, sha: r.mainSha, label: 'v' });
    try {
      const { config } = tree;
      const deployables = {};
      let entries = [];
      if (config.deployables.length > 0) {
        const { cf } = await cloudflareFor(d, config.credentials);
        entries = await planDeploy({ r, config, selected: new Set(config.deployables.map((x) => x.name)), target: r.mainSha, cf, stateRoot: d.stateRoot, wt: tree.wt });
        // `blockedFor`: the reason of a block that does not clear by itself, which a land ends at.
        for (const e of entries) {
          const blockedFor = e.status === 'blocked' && !e.transient ? e.reason : null;
          deployables[e.dep.name] = { state: e.live.state, sha: e.live.sha ?? null, status: e.status, reason: e.live.reason ?? null, blockedFor };
        }
      }
      const cache = { readAt, mainSha: r.mainSha, oldestUnliveAtMs: await oldestUnlive({ r, config, entries }), deployables };
      await writeJsonAtomic(cacheFile(d, repo), cache);
      return cache;
    } finally {
      await tree.close();
    }
  } finally {
    await release();
  }
}

// The cache, read again first when it is older than `liveCacheMs` or than `staleBeforeMs` (a deploy
// that ended after it was read). A refresh another land is making is not waited for: an old file
// will do, unless it was read before `staleBeforeMs`: judging by what was live before a deploy would
// call a deploy that worked a failure. Then the caller's tick waits (`notYet`).
export async function liveFor({ d, repo, staleBeforeMs = 0 }) {
  const cache = await readLiveCache(d, repo);
  const readAt = cache ? Date.parse(cache.readAt) : -Infinity;
  if (readAt >= staleBeforeMs && d.now() - readAt < d.liveCacheMs) return cache;
  const fresh = await refreshLiveCache({ d, repo });
  if (fresh) return fresh;
  const current = await readLiveCache(d, repo);
  if (current && Date.parse(current.readAt) >= staleBeforeMs) return current;
  const why = current ? 'is being read again after a deploy' : 'has not been read yet';
  throw Object.assign(new Error(`what is live in ${repo} ${why}; waiting for it`), { notYet: true });
}

// What a land does at one tick after its merge (spec §7), from what it found out (`facts`), in the
// spec's order. Pure: everything it needs is in its arguments. `facts.deployedOk` is `{ tip }` of the
// newest deploy that ended with code 0, or null. The land waits for the live cache only when that tip
// is `facts.tip`, the current main tip; an ok deploy of any other tip says nothing about this merge,
// so `gather` must pass the tip the deploy record names and must not filter it by time alone.
// `facts.oldestUnliveAtMs` null means no backlog: the deadline then counts from `facts.tipAtMs`.
export function decide({ facts, pr, mergeSha, touched, added, land, nowMs, quietSinceMs }) {
  const m7 = mergeSha.slice(0, 7);
  const isLive = (n) => facts.live[n]?.contains === true && !facts.live[n].blocked && !facts.holds[n];
  if (touched.every(isLive) && facts.uncleared.length === 0) {
    const what = [...touched.map((n) => `${n} at ${facts.live[n].sha.slice(0, 7)}`), ...(added.length ? [`${added.length} migration(s) cleared`] : [])];
    return { done: 0, line: `✓ PR #${pr} is live (merged as ${m7}): ${what.join(', ')}` };
  }
  const notLive = `✗ PR #${pr} merged as ${m7} but not live:`;
  // A deploy that ended, not 0, for a tip with this merge: nobody starts another for that tip.
  if (facts.failed) return { done: 3, line: `${notLive} the deploy of main@${facts.failed.tip.slice(0, 7)} ended with exit ${facts.failed.code} (output: ${facts.failed.log}) — the owner decides; ship status` };
  if (facts.tipUncleared.length > 0) return { wait: 'migration' };
  // A running deploy comes before the hold check: a direct deploy writes its own `in progress` hold for
  // the time it runs and clears it on success. A marker left by a deploy that died is read as a hold
  // once nothing runs any more.
  if (facts.deployRunning) return { wait: 'deploying', line: '… a deploy of this repository is running; waiting for it to end' };
  const held = touched.find((n) => facts.holds[n]);
  if (held) return { done: 3, line: `${notLive} ${held} is held since ${timeOr(facts.holds[held].at)}: ${facts.holds[held].reason} — the owner decides; ship status` };
  // A block that does not clear by itself (it imports files outside its paths, or its live commit is
  // not on main): the deploy would refuse it the same way, so none is started. `live unknown` is not
  // one: the deploy reads live again itself, and a split deployment during a rollout clears.
  const blocked = touched.find((n) => facts.live[n]?.blockedFor);
  if (blocked) return { done: 3, line: `${notLive} ${blocked} is blocked: ${facts.live[blocked].blockedFor} — the owner decides; ship status` };
  const unmet = facts.requires.find((q) => !q.met);
  if (unmet) return { wait: 'requires', line: `… waiting for ${unmet.repo} ${unmet.deployable} to be live at or past ${unmet.floor.slice(0, 7)} (${unmet.now})` };
  if (facts.deployedOk?.tip === facts.tip) return { wait: 'live', line: `… the deploy of main@${facts.deployedOk.tip.slice(0, 7)} ended ok; waiting for it to show as live` };
  const quiet = facts.lineEmpty && nowMs - Math.max(facts.tipAtMs, quietSinceMs) >= land.debounceSec * 1000;
  if (quiet) return { deploy: true, why: `the land line has been quiet for ${land.debounceSec} s` };
  const deadline = (facts.oldestUnliveAtMs ?? facts.tipAtMs) + land.deployAfterMin * 60_000;
  if (nowMs >= deadline) return { deploy: true, why: `a merge has waited ${land.deployAfterMin} min` };
  return { wait: 'debounce', line: `… merged as ${m7}; the deploy starts once the land line has been quiet for ${land.debounceSec} s, or by ${localTime(new Date(deadline).toISOString())}` };
}

// The floor of each requirement, read before the merge while the land holds the slot: the required
// repositories' main now (spec §7.4). The requirements of main and of the head are both read, as the
// merged config is not known yet. A head whose config does not load under this ship (an old branch,
// a function config that needs files only main has) counts main's requirements only: one the PR adds
// itself is held by floorOf's strict rule in waitLive. Throws when main's cannot be read, or a floor:
// then nothing is merged.
export async function requiredFloors({ d, r, head }) {
  const repos = new Set();
  for (const sha of [r.mainSha, head]) {
    let requires;
    try {
      requires = await requiresAt({ d, r, sha });
    } catch (e) {
      if (sha === r.mainSha || e?.aborted || isInterrupted()) throw e;
      continue;
    }
    for (const req of requires) repos.add(req.repo);
  }
  const floors = {};
  for (const repo of [...repos].sort()) floors[repo] = (await syncMirror({ repo, d })).mainSha;
  return floors;
}

// The requirements in the config of `sha`. An object config is read straight from the mirror; only a
// function config, which may read files under its root, is evaluated in a checkout of the commit.
async function requiresAt({ d, r, sha }) {
  const source = await showFile(r.mirror, sha, 'ship.config.mjs');
  if (source === null) throw new Error(`no ship.config.mjs at ${r.mainBranch}@${sha.slice(0, 7)}`);
  let config;
  try {
    config = await loadConfigSource(source, { root: null });
  } catch (e) {
    if (!e?.needsTree) throw e;
    const tree = await openTree({ d, r, sha, label: 'f' });
    try {
      return tree.config.requires;
    } finally {
      await tree.close();
    }
  }
  if (config.mainBranch !== r.mainBranch) throw new Error(`config mainBranch ${config.mainBranch} is not ${r.mainBranch}`);
  return config.requires;
}

// A land with no floor for a required repository (none recorded) holds it to the required
// repository's main now: the strict rule.
const floorOf = async ({ d, req, floors }) => floors[req.repo] ?? (await syncMirror({ repo: req.repo, d })).mainSha;

// Spec §7.4: the required deployable live at or past the floor (the required repository's main when
// this PR merged), read from that repository's own live cache.
async function requirement({ d, req, floor }) {
  const base = { repo: req.repo, deployable: req.deployable, floor };
  const cache = await liveFor({ d, repo: req.repo });
  const e = cache.deployables[req.deployable];
  if (!e) return { ...base, met: false, now: `no deployable ${req.deployable} there` };
  const hold = await readHold(d.stateRoot, req.repo, req.deployable);
  if (hold) return { ...base, met: false, now: `held: ${hold.reason}` };
  if (e.state !== 'known') return { ...base, met: false, now: e.state === 'none' ? 'not deployed yet' : 'live unknown' };
  // Not deployed from main (or otherwise blocked): requiredState says blocked, never met.
  if (e.status === 'blocked') return { ...base, met: false, now: `blocked: ${e.blockedFor ?? 'not deployable from main'}` };
  const mirror = mirrorPath(req.repo, d.mirrorRoot);
  // Deploy's own rule (requiredState): a live commit behind the floor still meets it when the plan
  // calls the deployable live, i.e. nothing of its files changed since (a docs or other-deployable
  // commit moved the floor past live).
  const met = (await contains({ d, repo: req.repo, mirror, ancestor: floor, sha: e.sha }))
    || (e.status === 'live' && await contains({ d, repo: req.repo, mirror, ancestor: floor, sha: cache.mainSha }));
  return { ...base, met, now: `live at ${e.sha.slice(0, 7)}` };
}

// The `migrations` and `requires` of the config at the tip: the deploy judges the tip, so these are
// the ones the tip's config has, not the merge commit's (a later merge may have widened the migration
// paths or added a requirement). Read once per tip. A tip whose config does not load here counts the
// merge commit's.
async function tipConfig({ d, r, seen, fallback }) {
  if (seen.tip?.sha !== r.mainSha) {
    let { migrations, requires } = fallback;
    try {
      const tree = await openTree({ d, r, sha: r.mainSha, label: 'm' });
      try {
        ({ migrations, requires } = tree.config);
      } finally {
        await tree.close();
      }
    } catch (e) {
      if (e?.aborted || isInterrupted()) throw e;
    }
    seen.tip = { sha: r.mainSha, migrations, requires };
  }
  return seen.tip;
}

// Everything one tick decides on (see decide), from the mirror, the state on disk and the live
// caches. No Cloudflare call unless a cache is due for a refresh. `seen` is this land's memory across
// ticks: whether a deploy ran at the last tick, and when it saw one end. A deploy ship land did not
// start (a manual ship deploy) leaves no record; the deploy lock going free is how its end is seen.
async function gather({ d, repo, pr, mergeSha, mergedAtMs, changes, floors, seen }) {
  const { config, touched, added } = changes;
  const r = await syncMirror({ repo, d });
  const has = (ancestor, sha) => contains({ d, repo, mirror: r.mirror, ancestor, sha });
  const deploys = await readDeploys({ d, repo });
  const running = await deployRunning({ d, repo });
  const recordEnd = Math.max(-Infinity, ...deploys.ended.map((x) => Date.parse(x.endedAt)).filter(Number.isFinite));
  // A deploy that ended without a record (a manual ship deploy) is seen as the lock going free. When a
  // record ended since the last tick, its own time is the end, so lands do not all refresh the cache.
  if (seen.running && !running && !(recordEnd > seen.recordEndMs)) seen.endedAtMs = d.now();
  seen.running = running;
  seen.recordEndMs = recordEnd;
  // What is live is judged only by a cache read at or after the latest deploy end this land knows of.
  const lastEnd = Math.max(seen.endedAtMs, recordEnd);
  let cache = await liveFor({ d, repo, staleBeforeMs: lastEnd });
  // A change with no net effect (a change and its revert) leaves the live commit where it was: the
  // plan calls it live, and a cache planned against a main that has the merge says so.
  let cacheSawMerge = await has(mergeSha, cache.mainSha);
  // A block for good ends the land, so it counts only from a plan of a main that has the merge: one
  // read before it may name a block the merge itself cleared. Such a cache is read again at once.
  if (!cacheSawMerge && touched.some((n) => cache.deployables[n]?.blockedFor)) {
    cache = await liveFor({ d, repo, staleBeforeMs: Math.max(lastEnd, mergedAtMs) });
    cacheSawMerge = await has(mergeSha, cache.mainSha);
  }
  const live = {};
  const holds = {};
  for (const name of touched) {
    const e = cache.deployables[name];
    if (e?.state === 'known') {
      const byAncestry = await has(mergeSha, e.sha);
      live[name] = { sha: e.sha, blocked: e.status === 'blocked', contains: byAncestry || (e.status === 'live' && cacheSawMerge) };
    } else {
      live[name] = { sha: null, blocked: false, contains: false };
    }
    live[name].blockedFor = cacheSawMerge ? (e?.blockedFor ?? null) : null;
    const hold = await readHold(d.stateRoot, repo, name);
    if (hold) holds[name] = hold;
  }
  const acked = await readAcks(d.stateRoot, repo);
  let migrations = [];
  const tipUncleared = [];
  const tip = await tipConfig({ d, r, seen, fallback: config });
  const watched = tip.migrations;
  if (watched) {
    const u = await unclearedMigrations({ d, r, config: { migrations: watched }, sha: r.mainSha });
    migrations = u.migrations;
    for (const file of u.unacked) {
      const ours = added.includes(file);
      tipUncleared.push({ file, ours, by: ours ? `#${pr}` : (prRefs([(await addedIn(r.mirror, r.mainSha, file))?.subject ?? '']) || null) });
    }
  }
  const requires = [];
  for (const req of tip.requires) requires.push(await requirement({ d, req, floor: await floorOf({ d, req, floors }) }));
  // Only a deploy that ended after this merge can have been meant to ship it; one that stopped at a
  // migration nobody had cleared is the migration gate's, not a failure.
  let failed = null;
  let deployedOk = null;
  for (const x of deploys.ended) {
    if (x.code === 0) {
      if (x.tip === r.mainSha) deployedOk = { tip: x.tip };
    } else if (!x.migrationsWaiting && !x.requiresWaiting && Date.parse(x.endedAt) >= mergedAtMs && (await has(mergeSha, x.tip))) {
      failed = x;
    }
  }
  return {
    tip: r.mainSha, live, holds, uncleared: added.filter((f) => !acked.has(f)), tipUncleared, migrations, requires,
    acked, liveShas: Object.fromEntries(Object.entries(cache.deployables).filter(([, e]) => e?.state === 'known').map(([n, e]) => [n, e.sha])),
    deployRunning: running,
    failed,
    deployedOk,
    lineEmpty: lineEmpty(await lineState(d, repo)),
    tipAtMs: await commitTimeMs(r.mirror, r.mainSha),
    // The deadline counts from the older of this merge and the oldest pending backlog (never
    // Math.min(x, null), which is 0).
    oldestUnliveAtMs: Math.min(mergedAtMs, cache.oldestUnliveAtMs ?? Infinity),
  };
}

// Starts the deploy, unless another land is deciding right now (it starts one, or has), a deploy runs,
// or one ended for this tip already (ok: it is shipped, failed: the owner decides). The deploy is given
// the newest floor of every merge it carries, and waits when one of them is not met.
async function maybeDeploy({ d, repo, cwd, tip, mergeSha, floors, requires, say, why }) {
  const release = await tryLock(join(landDir(d, repo), 'deciding'), await ownerInfo({ repo, command: 'land deploy decision' }));
  if (!release) return;
  try {
    if (await deployRunning({ d, repo })) return;
    const ended = (await readDeploys({ d, repo })).ended;
    if (ended.some((x) => x.tip === tip && (x.code === 0 || !(x.migrationsWaiting || x.requiresWaiting)))) return;
    // A deploy refused at a floor this land judged met (the views differ: a change and its revert, a
    // cache that is behind): not again for this tip until the live cache would have been read anew.
    if (ended.some((x) => x.tip === tip && x.requiresWaiting && d.now() - Date.parse(x.endedAt) < d.liveCacheMs)) return;
    const carried = await combinedFloors({ d, repo, tip, mirror: mirrorPath(repo, d.mirrorRoot), own: { mergeSha, floors } });
    for (const req of requires) {
      const q = await requirement({ d, req, floor: await floorOf({ d, req, floors: carried }) });
      if (!q.met) {
        say(`… waiting for ${q.repo} ${q.deployable} to be live at or past ${q.floor.slice(0, 7)} (${q.now}) before deploying main@${tip.slice(0, 7)}, which carries a merge that needs it`);
        return;
      }
    }
    d.out(`▸ deploying ${repo} main@${tip.slice(0, 7)} (${why}), detached`);
    const started = await d.startDeploy({ d, repo, cwd, tip, floors: { ...floors, ...carried } });
    d.out(`  its output: ${started.log}`);
  } finally {
    await release();
  }
}

// The PR that added a migration says how to clear it; every other land says what it waits for.
function sayMigrations({ say, facts, pr, apply }) {
  const ours = facts.tipUncleared.filter((x) => x.ours).map((x) => x.file);
  if (ours.length > 0) {
    say(`! PR #${pr} added migration(s) not cleared for deploy: ${ours.join(', ')}; ship land waits until they are`);
    for (const line of clearHint(ours, facts.migrations, apply)) say(line);
  }
  for (const x of facts.tipUncleared.filter((y) => !y.ours)) say(`… waiting for migration ${x.file} (${x.by ?? 'no PR number'})`);
}

// The merged pull requests that wait for the next deploy: for every deployable, the commits on main
// since its live commit that change it, plus `also` (the pull requests that added the migrations).
// `unknown`: the deployables whose live commit is not known here, so what waits for them is not.
async function waitingBehind({ d, repo, config, facts, also = [] }) {
  const mirror = mirrorPath(repo, d.mirrorRoot);
  const subjects = [];
  const unknown = [];
  for (const dep of config.deployables) {
    const sha = facts.liveShas?.[dep.name];
    if (!sha || !(await hasCommit(mirror, sha))) {
      unknown.push(dep.name);
      continue;
    }
    for (const c of await commitsTouching(mirror, sha, facts.tip, pendingFile(dep, config.docsOnly))) subjects.push(c.subject);
  }
  const refs = new Set([...also.filter(Boolean), ...prRefs(subjects).split(' ').filter(Boolean)]);
  return { prs: [...refs].sort((x, y) => Number(x.slice(1)) - Number(y.slice(1))), unknown };
}

// A marker is kept no longer than a day, as long as the deploy records a land judges by: past that
// (every land gave up, the owner deployed by hand) it is dropped without a message.
const MARKER_MAX_AGE_MS = 24 * 3_600_000;

// Markers that no longer stand for a hold, dropped without a message: a file that is no longer a
// migration at the tip (its PR was reverted; a re-land of it is a new hold), or one older than a day.
async function pruneMarkers({ d, repo, facts }) {
  const atTip = new Set(facts.migrations);
  for (const f of await markedFiles(d.stateRoot, repo)) {
    const at = await markedAtMs(d.stateRoot, repo, f);
    if (!atTip.has(f) || !(d.now() - at < MARKER_MAX_AGE_MS)) await releaseMarker(d.stateRoot, repo, f);
  }
}

// One message to the owner the first time any land sees a migration file holding the deploy back:
// which file, how to clear it, and which merged pull requests wait behind it (lib/notify.mjs).
async function tellHeld({ d, repo, cwd, config, facts, pr }) {
  if (!config.notify) return;
  await pruneMarkers({ d, repo, facts });
  const claimed = [];
  for (const x of facts.tipUncleared) {
    if (await claimMarker(d.stateRoot, repo, x.file, { at: new Date(d.now()).toISOString(), by: x.by, pr, tip: facts.tip })) claimed.push(x);
  }
  if (claimed.length === 0) return;
  const files = claimed.map((x) => x.file);
  const { prs, unknown } = await waitingBehind({ d, repo, config, facts, also: [...claimed.map((x) => x.by), `#${pr}`] });
  const text = [
    `⏸ ${repo}: the deploy waits for migration(s) not cleared for deploy`,
    ...claimed.map((x) => `  ${x.file} (${x.by ?? 'no PR number'})`),
    `In a checkout of ${repo}:`,
    ...clearHint(files, facts.migrations, config.migrations?.apply ?? null),
    `Merged and waiting behind it: ${prs.length > 0 ? prs.join(' ') : 'nothing else'}${unknown.length > 0 ? ` (live not known for ${unknown.join(', ')})` : ''}`,
  ].join('\n');
  if (await notifyOwner({ d, notify: config.notify, title: `ship: ${repo} waits for a migration`, text, cwd })) d.out(`· told the owner that ${files.join(', ')} holds the deploy back`);
}

// The short second message, once a file that was told about is cleared and nothing waits for a
// deploy any more: every deployable is live at its last change on main. The land that ends live and
// sees that sends it; a land whose own PR was live before main moved on leaves it to a later one.
async function tellCleared({ d, repo, cwd, config, facts }) {
  if (!config.notify) return;
  await pruneMarkers({ d, repo, facts });
  const pendingNow = new Set(facts.tipUncleared.map((x) => x.file));
  const cleared = (await markedFiles(d.stateRoot, repo)).filter((f) => facts.acked.has(f) && !pendingNow.has(f));
  if (cleared.length === 0) return;
  const { prs, unknown } = await waitingBehind({ d, repo, config, facts });
  if (prs.length > 0 || unknown.length > 0) return;
  const released = [];
  for (const f of cleared) if (await releaseMarker(d.stateRoot, repo, f)) released.push(f);
  if (released.length === 0) return;
  const text = `✓ ${repo}: ${released.join(', ')} cleared; nothing waits for a deploy any more (main@${facts.tip.slice(0, 7)} is live)`;
  await notifyOwner({ d, notify: config.notify, title: `ship: ${repo} migration cleared`, text, cwd });
}

// Spec §7: after the merge, every `liveTickMs` until the PR is live (0) or cannot be (3).
export async function waitLive({ d, repo, cwd, pr, mergeSha, mergedAtMs, changes, floors = {} }) {
  const { config } = changes;
  const said = new Set();
  const say = (line) => {
    if (said.has(line)) return;
    said.add(line);
    d.out(line);
  };
  let busySeenMs = 0;
  const seen = { running: false, endedAtMs: 0 };
  let last = null; // the newest facts read, for the line liveWaitHours ends with
  // Every tick is a new try: a fetch that fails is not retried inside it as well.
  const polling = { ...d, fetchRetryMs: [] };
  for (;;) {
    let stage = 'could not read what is live';
    try {
      const facts = await gather({ d: polling, repo, pr, mergeSha, mergedAtMs, changes, floors, seen });
      last = facts;
      stage = 'could not decide or start the deploy';
      if (!facts.lineEmpty) busySeenMs = d.now();
      const next = decide({ facts, pr, mergeSha, touched: changes.touched, added: changes.added, land: config.land, nowMs: d.now(), quietSinceMs: busySeenMs });
      if (next.done !== undefined) {
        if (next.done === 0) await tellCleared({ d, repo, cwd, config, facts }).catch((e) => d.out(`! could not tell the owner (${firstLine(e.message)})`));
        d.out(next.line);
        return next.done;
      }
      if (next.wait === 'migration') {
        sayMigrations({ say, facts, pr, apply: config.migrations?.apply ?? null });
        await tellHeld({ d, repo, cwd, config, facts, pr }).catch((e) => say(`! could not tell the owner (${firstLine(e.message)})`));
      }
      else if (next.deploy) await maybeDeploy({ d: polling, repo, cwd, tip: facts.tip, mergeSha, floors, requires: facts.requires, say, why: next.why });
      else say(next.line);
    } catch (e) {
      if (e?.aborted || isInterrupted()) throw e;
      say(`! ${stage} (${firstLine(e.message)}); trying again every ${d.liveTickMs / 1000} s`);
    }
    if (d.now() - mergedAtMs >= config.land.liveWaitHours * 3_600_000) {
      // A deploy that never reads as ended keeps the land waiting past a hold; the line names it.
      const held = changes.touched.filter((n) => last?.holds[n]).map((n) => `; ${n} is held since ${timeOr(last.holds[n].at)}: ${last.holds[n].reason}`);
      d.out(`✗ PR #${pr} merged as ${mergeSha.slice(0, 7)} but not live after ${config.land.liveWaitHours} h${held.join('')} — ship status`);
      return 3;
    }
    await d.sleep(d.liveTickMs);
  }
}
