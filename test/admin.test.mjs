import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAcks, readHold, writeHold } from '../lib/state.mjs';
import { runAck, runAdopt, runRollback, runUnhold } from '../lib/admin.mjs';
import { runDeploy } from '../lib/deploy.mjs';
import { UsageError } from '../lib/shared.mjs';
import { at, setupDeploy } from './deploy-fixture.mjs';
import { commitFiles, git, tempDir } from './helpers.mjs';

const posts = (cloud) => cloud.apiCalls.filter((c) => c.method === 'POST').map((c) => c.body.annotations['workers/message']);
// The message of the usage error a command refuses with (the CLI prints it and exits 2).
const usageOf = (promise) => promise.then(() => null, (e) => { if (e instanceof UsageError) return e.message; throw e; });

test('adopt records the current versions and seeds the ack ledger', async () => {
  const s = await setupDeploy({ seed: () => ({ 'example-app': { versions: [{ message: 'by hand' }], deployments: [{ versionId: null }] }, 'example-tick': { versions: [{}], deployments: [{ versionId: null }] } }) });
  assert.equal(await runAdopt({ cwd: s.work, at: s.first.slice(0, 9), all: true, deps: s.deps }), 0, s.lines.join('\n'));
  assert.deepEqual(posts(s.cloud), [`sha:${s.first} adopt`, `sha:${s.first} adopt`]);
  assert.deepEqual([...(await readAcks(s.deps.stateRoot, 't/r'))], ['db/001.sql']);
  s.lines.length = 0;
  assert.equal(await runDeploy({ cwd: s.work, deps: s.deps }), 0);
  assert.match(s.lines.join('\n'), /✓ app: already live/);
});

test('adopt refuses a commit that is not on main, and needs --all or names', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }) });
  assert.equal(await runAdopt({ cwd: s.work, at: 'f'.repeat(40), all: true, deps: s.deps }), 2);
  assert.match(await usageOf(runAdopt({ cwd: s.work, at: s.first, deps: s.deps })), /^missing deployable names \(or --all\)$/);
});

test('adopt --plan suggests the main commit at upload time', async () => {
  const s = await setupDeploy({ clockStart: Date.now() + 60_000, seed: () => ({ 'example-app': { versions: [{ message: 'by hand' }, { triggered: 'secret' }], deployments: [{ versionId: null }] } }), change: { 'app/src/a.ts': '2' } });
  assert.equal(await runAdopt({ cwd: s.work, plan: true, deps: s.deps }), 0);
  const text = s.lines.join('\n');
  assert.match(text, new RegExp(`· app: code uploaded .*; main then: ${s.head.slice(0, 7)}; 0 later commit`));
  assert.match(text, new RegExp(`ship adopt --at ${s.head.slice(0, 12)} app`));
  assert.deepEqual(posts(s.cloud), []);
});

test('rollback: without --to it only shows the plan; --to needs --revert-secrets across a secret change', async () => {
  const s = await setupDeploy({ change: { 'app/src/a.ts': '2' }, seed: ({ first, head }) => ({
    'example-app': { versions: [{ message: `sha:${first} a` }, { message: `sha:${head} b` }, { triggered: 'secret' }],
      deployments: [{ versionId: null }] },
    'example-tick': at(first) }) });
  // the seed deployed only the last version (the secret change on top of `head`)
  assert.equal(await runRollback({ cwd: s.work, name: 'app', deps: s.deps }), 0, s.lines.join('\n'));
  const text = s.lines.join('\n');
  assert.match(text, new RegExp(`back to: ${s.first.slice(0, 7)} initial`));
  assert.match(text, /never the live version as far as the history shows/);
  assert.match(text, /undoes 1 secret change/);
  assert.match(text, /database migrations are not rolled back/);
  const cmd = text.match(/run: ship rollback app --to ([0-9a-f]{8}) --revert-secrets/);
  assert.ok(cmd, text);
  assert.deepEqual(posts(s.cloud), []);
  assert.equal(await runRollback({ cwd: s.work, name: 'app', to: cmd[1], deps: s.deps }), 1);
  assert.match(s.lines.join('\n'), /Cloudflare refuses: .*secret has changed/);
  assert.equal(await readHold(s.deps.stateRoot, 't/r', 'app'), null);
  assert.equal(await runRollback({ cwd: s.work, name: 'app', to: cmd[1], revertSecrets: true, deps: s.deps }), 0, s.lines.join('\n'));
  assert.equal(posts(s.cloud).at(-1), `sha:${s.first} rollback`);
  assert.equal(s.cloud.live('example-app'), (await s.cloud.state('example-app')).versions[0].id);
  assert.match((await readHold(s.deps.stateRoot, 't/r', 'app')).reason, /rolled back to/);
});

test('rollback refuses across a Durable Object migration', async () => {
  const s = await setupDeploy({ change: { 'app/wrangler.json': '{"name":"example-app","migrations":[{"tag":"v1","new_sqlite_classes":["Box"]}]}' },
    seed: ({ first, head }) => ({ 'example-app': { versions: [{ message: `sha:${first} a` }, { message: `sha:${head} b` }], deployments: [{ versionId: null }] }, 'example-tick': at(first) }) });
  assert.equal(await runRollback({ cwd: s.work, name: 'app', deps: s.deps }), 1);
  assert.match(s.lines.join('\n'), /Durable Object migration changed/);
  assert.deepEqual(posts(s.cloud), []);
});

test('unhold and migrations ack', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }) });
  await writeHold(s.deps.stateRoot, 't/r', 'app', { reason: 'x' });
  assert.equal(await runUnhold({ cwd: s.work, name: 'app', deps: s.deps }), 0);
  assert.equal(await readHold(s.deps.stateRoot, 't/r', 'app'), null);
  assert.equal(await runAck({ cwd: s.work, files: ['nope.sql'], deps: s.deps }), 2);
  assert.match(await usageOf(runAck({ cwd: s.work, files: [], deps: s.deps })), /^missing migration file names$/);
  assert.equal(await runAck({ cwd: s.work, files: ['001.sql'], deps: s.deps }), 0);
  assert.deepEqual([...(await readAcks(s.deps.stateRoot, 't/r'))], ['db/001.sql']);
});

// A fetch that rewrites what the fake cloud answers, or fails a request outright.
const asSplit = (cloud, worker) => async (url, init) => {
  const res = await cloud.fetch(url, init);
  if ((init?.method ?? 'GET') !== 'GET' || !url.includes(`/${worker}/deployments`)) return res;
  const body = await res.json();
  body.result.deployments[0].versions = [{ version_id: 'a', percentage: 50 }, { version_id: 'b', percentage: 50 }];
  return new Response(JSON.stringify(body), { status: 200 });
};
const promoteFails = (cloud, failure) => async (url, init) => {
  if (init?.method === 'POST' && url.includes('/deployments')) return failure();
  return cloud.fetch(url, init);
};
const versionPrefix = async (cloud, worker, index) => (await cloud.state(worker)).versions[index].id.slice(0, 8);
const twoVersions = ({ first, head }) => ({
  'example-app': { versions: [{ message: `sha:${first} a` }, { message: `sha:${head} b` }], deployments: [{ versionId: null }] },
  'example-tick': at(first),
});

test('adopt refuses a split deployment and skips a Worker without a deployment, but adopts the rest', async () => {
  const s = await setupDeploy({ options: { third: true }, seed: () => ({
    'example-app': { versions: [{}, {}], deployments: [{ versionId: null }] },
    'example-tick': { versions: [{}], deployments: [] },
    'example-job': { versions: [{}], deployments: [{ versionId: null }] } }) });
  assert.equal(await runAdopt({ cwd: s.work, at: s.first, all: true, deps: { ...s.deps, fetch: asSplit(s.cloud, 'example-app') } }), 1);
  const text = s.lines.join('\n');
  assert.match(text, /✗ app: the current deployment splits traffic/);
  assert.match(text, /! tick: example-tick has no deployment/);
  assert.match(text, /✓ job: version [0-9a-f]{8} recorded as/);
  assert.deepEqual(posts(s.cloud), [`sha:${s.first} adopt`]);
});

test('adopt reports a failing Worker by name and still adopts the others', async () => {
  const s = await setupDeploy({ seed: () => ({ 'example-app': { versions: [{}], deployments: [{ versionId: null }] }, 'example-tick': { versions: [{}], deployments: [{ versionId: null }] } }) });
  const broken = async (url, init) => (url.includes('/example-app/deployments') && init?.method === 'POST'
    ? new Response('bad gateway', { status: 502 })
    : s.cloud.fetch(url, init));
  assert.equal(await runAdopt({ cwd: s.work, at: s.first, all: true, deps: { ...s.deps, fetch: broken } }), 1);
  assert.match(s.lines.join('\n'), /✗ app: adopt failed \(Cloudflare POST .*HTTP 502/);
  assert.deepEqual(posts(s.cloud), [`sha:${s.first} adopt`]);
});

test('adopt checks its arguments before touching anything', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }) });
  assert.match(await usageOf(runAdopt({ cwd: s.work, at: 'main', all: true, deps: s.deps })), /^--at main: give a commit sha/);
  assert.match(await usageOf(runAdopt({ cwd: s.work, at: s.first, names: ['nope', 'nah', 'app'], deps: s.deps })), /^unknown deployable: nope, nah \(known: app, tick\)$/);
  assert.match(await usageOf(runAdopt({ cwd: s.work, all: true, deps: s.deps })), /^missing --at <sha>$/);
  assert.match(await usageOf(runAdopt({ cwd: s.work, at: s.first, names: ['app'], all: true, deps: s.deps })), /^give deployable names or --all, not both$/);
  assert.match(await usageOf(runAdopt({ cwd: s.work, plan: true, names: ['app'], deps: s.deps })), /^--plan takes no other argument$/);
  assert.deepEqual(posts(s.cloud), []);
  assert.deepEqual([...(await readAcks(s.deps.stateRoot, 't/r'))], []);
});

test('adopt --plan leaves a deployable whose live commit is known alone and flags a split', async () => {
  const s = await setupDeploy({ clockStart: Date.now() + 60_000, seed: ({ first }) => ({
    'example-app': at(first),
    'example-tick': { versions: [{ message: 'by hand' }], deployments: [{ versionId: null }] } }) });
  assert.equal(await runAdopt({ cwd: s.work, plan: true, deps: { ...s.deps, fetch: asSplit(s.cloud, 'example-tick') } }), 0);
  const text = s.lines.join('\n');
  assert.match(text, new RegExp(`· app: live commit already known \\(${s.first.slice(0, 7)}\\)`));
  assert.match(text, /\? tick: the current deployment splits traffic/);
  assert.doesNotMatch(text, /ship adopt --at/);
});

test('rollback with no earlier version with a known commit says so and changes nothing', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }) });
  assert.equal(await runRollback({ cwd: s.work, name: 'app', deps: s.deps }), 1);
  assert.match(s.lines.join('\n'), /✗ app: no earlier version with a known commit/);
  assert.deepEqual(posts(s.cloud), []);
});

test('rollback --to checks the version before it holds anything', async () => {
  const s = await setupDeploy({ change: { 'app/src/a.ts': '2' }, seed: twoVersions });
  assert.match(await usageOf(runRollback({ cwd: s.work, name: 'app', to: 'zzzzzz', deps: s.deps })), /^--to zzzzzz: give a version id/);
  assert.match(await usageOf(runRollback({ cwd: s.work, name: 'app', revertSecrets: true, deps: s.deps })), /^--revert-secrets needs --to <version>$/);
  assert.match(await usageOf(runRollback({ cwd: s.work, deps: s.deps })), /^missing deployable name$/);
  assert.equal(await runRollback({ cwd: s.work, name: 'app', to: '000000', deps: s.deps }), 2);
  assert.match(s.lines.join('\n'), /--to 000000: no such version/);
  assert.equal(await runRollback({ cwd: s.work, name: 'app', to: await versionPrefix(s.cloud, 'example-app', 1), deps: s.deps }), 1);
  assert.match(s.lines.join('\n'), /is already live/);
  assert.match(await usageOf(runRollback({ cwd: s.work, name: 'nope', deps: s.deps })), /^unknown deployable: nope \(known: app, tick\)$/);
  assert.equal(await readHold(s.deps.stateRoot, 't/r', 'app'), null);
  assert.deepEqual(posts(s.cloud), []);
});

test('rollback keeps the hold when the promote may or may not have happened', async () => {
  const s = await setupDeploy({ change: { 'app/src/a.ts': '2' }, seed: twoVersions });
  const to = await versionPrefix(s.cloud, 'example-app', 0);
  const down = promoteFails(s.cloud, () => { throw new TypeError('fetch failed'); });
  assert.equal(await runRollback({ cwd: s.work, name: 'app', to, deps: { ...s.deps, fetch: down } }), 1);
  assert.match(s.lines.join('\n'), /rollback outcome unknown \(fetch failed\); version [0-9a-f]{8} is live; the hold stays/);
  assert.match((await readHold(s.deps.stateRoot, 't/r', 'app')).reason, /rolled back to/);
  // an answer that is not Cloudflare's own refusal counts as unknown as well
  await runUnhold({ cwd: s.work, name: 'app', deps: s.deps });
  const gateway = promoteFails(s.cloud, () => new Response('bad gateway', { status: 502 }));
  assert.equal(await runRollback({ cwd: s.work, name: 'app', to, deps: { ...s.deps, fetch: gateway } }), 1);
  assert.match(s.lines.join('\n'), /outcome unknown \(Cloudflare POST .*HTTP 502/);
  assert.ok(await readHold(s.deps.stateRoot, 't/r', 'app'));
  // when Cloudflare cannot be read afterwards either, the report says it cannot tell
  await runUnhold({ cwd: s.work, name: 'app', deps: s.deps });
  let promoted = false;
  const blind = async (url, init) => {
    if (promoted || init?.method === 'POST') {
      promoted = true;
      throw new TypeError('fetch failed');
    }
    return s.cloud.fetch(url, init);
  };
  s.lines.length = 0;
  assert.equal(await runRollback({ cwd: s.work, name: 'app', to, deps: { ...s.deps, fetch: blind } }), 1);
  assert.match(s.lines.join('\n'), /rollback outcome unknown \(fetch failed\); could not read which version is live; the hold stays/);
  assert.ok(await readHold(s.deps.stateRoot, 't/r', 'app'));
});

test('a manual rollback whose answer was lost but which took effect is reported as done', async () => {
  const s = await setupDeploy({ change: { 'app/src/a.ts': '2' }, seed: twoVersions });
  const to = await versionPrefix(s.cloud, 'example-app', 0);
  const inner = s.deps.fetch;
  const loseAnswer = async (url, init = {}) => {
    const res = await inner(url, init);
    if (init.method === 'POST' && String(init.body ?? '').includes(' rollback')) throw new Error('socket hang up');
    return res;
  };
  assert.equal(await runRollback({ cwd: s.work, name: 'app', to, deps: { ...s.deps, fetch: loseAnswer } }), 0, s.lines.join('\n'));
  assert.match(s.lines.join('\n'), /✓ app: .* is live; hold set/);
  assert.ok(await readHold(s.deps.stateRoot, 't/r', 'app'));
});

// The rollback request is applied but its answer is lost; for the next `reads` reads after it the
// deployments list answers as it did before the request. `then` runs once the request is applied.
const lostAndStale = (inner, reads, then = () => {}) => {
  let before = null;
  let sent = false;
  let left = reads;
  return async (url, init = {}) => {
    const isList = (init.method ?? 'GET') === 'GET' && url.includes('/deployments');
    if (sent && isList && left > 0) {
      left -= 1;
      return new Response(before, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const res = await inner(url, init);
    if (isList && !sent) before = await res.clone().text();
    if (init.method === 'POST' && String(init.body ?? '').includes(' rollback')) {
      sent = true;
      then();
      throw new Error('socket hang up');
    }
    return res;
  };
};

test('a manual rollback whose lost answer is followed by a lagging list is waited out and reported as done', async () => {
  const s = await setupDeploy({ change: { 'app/src/a.ts': '2' }, seed: twoVersions });
  const to = await versionPrefix(s.cloud, 'example-app', 0);
  const t0 = s.deps.now();
  // A zero probe interval still moves on: the re-reads have a floor.
  const deps = { ...s.deps, fetch: lostAndStale(s.deps.fetch, 2), settleWindowMs: 30_000, probeIntervalMs: 0 };
  assert.equal(await runRollback({ cwd: s.work, name: 'app', to, deps }), 0, s.lines.join('\n'));
  assert.match(s.lines.join('\n'), new RegExp(`✓ app: ${to} is live; hold set`));
  assert.ok(s.cloud.live('example-app').startsWith(to));
  const waited = s.deps.now() - t0;
  assert.ok(waited >= 2000 && waited < 30_000, `waited ${waited} ms`);
});

test('a manual rollback from a split deployment waits out a list that still shows the split', async () => {
  const s = await setupDeploy({ change: { 'app/src/a.ts': '2' }, seed: twoVersions });
  const to = await versionPrefix(s.cloud, 'example-app', 0);
  const liveId = (await s.cloud.state('example-app')).versions[1].id;
  let sent = false;
  const splitUntilRollback = async (url, init = {}) => {
    if (init.method === 'POST' && String(init.body ?? '').includes(' rollback')) sent = true;
    const res = await s.cloud.fetch(url, init);
    if (sent || (init.method ?? 'GET') !== 'GET' || !url.includes('/example-app/deployments')) return res;
    const body = await res.json();
    body.result.deployments[0].versions = [{ version_id: liveId, percentage: 50 }, { version_id: 'f'.repeat(36), percentage: 50 }];
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const t0 = s.deps.now();
  const deps = { ...s.deps, fetch: lostAndStale(splitUntilRollback, 2), settleWindowMs: 30_000, probeIntervalMs: 1000 };
  assert.equal(await runRollback({ cwd: s.work, name: 'app', to, deps }), 0, s.lines.join('\n'));
  const text = s.lines.join('\n');
  assert.match(text, /now: live unknown \(the current deployment splits traffic/);
  assert.match(text, /! app: no answer to the rollback \(socket hang up\); reading which version is live \(up to 30 s\)/);
  assert.match(text, new RegExp(`✓ app: ${to} is live; hold set`));
  assert.ok(s.deps.now() - t0 >= 2000);
});

test('a manual rollback whose re-read shows the old version through the window is reported unknown', async () => {
  const s = await setupDeploy({ change: { 'app/src/a.ts': '2' }, seed: twoVersions });
  const to = await versionPrefix(s.cloud, 'example-app', 0);
  const was = await versionPrefix(s.cloud, 'example-app', 1);
  const t0 = s.deps.now();
  const deps = { ...s.deps, fetch: lostAndStale(s.deps.fetch, 1000), settleWindowMs: 30_000, probeIntervalMs: 1000 };
  assert.equal(await runRollback({ cwd: s.work, name: 'app', to, deps }), 1);
  assert.match(s.lines.join('\n'), new RegExp(`rollback outcome unknown \\(socket hang up\\); version ${was} is live; the hold stays`));
  assert.ok(await readHold(s.deps.stateRoot, 't/r', 'app'));
  assert.ok(s.deps.now() - t0 >= 30_000);
});

test('a manual rollback whose re-read shows a third version reports it at once', async () => {
  const s = await setupDeploy({ change: { 'app/src/a.ts': '2' }, seed: twoVersions });
  const to = await versionPrefix(s.cloud, 'example-app', 0);
  let other;
  const third = () => {
    other = s.cloud.addVersion('example-app', { message: 'by hand' });
    s.cloud.addDeployment('example-app', other.id, { message: 'by hand' });
  };
  const t0 = s.deps.now();
  const deps = { ...s.deps, fetch: lostAndStale(s.deps.fetch, 0, third), settleWindowMs: 30_000, probeIntervalMs: 1000 };
  assert.equal(await runRollback({ cwd: s.work, name: 'app', to, deps }), 1);
  assert.match(s.lines.join('\n'), new RegExp(`rollback outcome unknown \\(socket hang up\\); version ${other.id.slice(0, 8)} is live; the hold stays`));
  assert.ok(await readHold(s.deps.stateRoot, 't/r', 'app'));
  assert.equal(s.deps.now() - t0, 0, 'another version is somebody else\'s: reported at once, not waited on');
});

test('a manual rollback whose unanswered request is followed by a split is reported unknown, even with the target first', async () => {
  const s = await setupDeploy({ change: { 'app/src/a.ts': '2' }, seed: twoVersions });
  const to = await versionPrefix(s.cloud, 'example-app', 0);
  const targetId = (await s.cloud.state('example-app')).versions[0].id;
  let sent = false;
  const splitAfterRollback = async (url, init = {}) => {
    if (init.method === 'POST' && String(init.body ?? '').includes(' rollback')) {
      sent = true;
      throw new Error('socket hang up'); // the request never reached Cloudflare
    }
    const res = await s.deps.fetch(url, init);
    if (!sent || (init.method ?? 'GET') !== 'GET' || !url.includes('/example-app/deployments')) return res;
    const body = await res.json();
    body.result.deployments[0].versions = [{ version_id: targetId, percentage: 50 }, { version_id: 'f'.repeat(36), percentage: 50 }];
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const t0 = s.deps.now();
  const deps = { ...s.deps, fetch: splitAfterRollback, settleWindowMs: 30_000, probeIntervalMs: 1000 };
  assert.equal(await runRollback({ cwd: s.work, name: 'app', to, deps }), 1, s.lines.join('\n'));
  assert.match(s.lines.join('\n'), /rollback outcome unknown \(socket hang up\); the current deployment splits traffic between versions; the hold stays/);
  assert.ok(await readHold(s.deps.stateRoot, 't/r', 'app'));
  assert.equal(s.deps.now() - t0, 0, 'the list did not show a split before the request: reported at once, not waited on');
});

test('rollback refused by Cloudflare puts an earlier hold back exactly as it was', async () => {
  const s = await setupDeploy({ change: { 'app/src/a.ts': '2' }, seed: ({ first, head }) => ({
    'example-app': { versions: [{ message: `sha:${first} a` }, { message: `sha:${head} b` }, { triggered: 'secret' }], deployments: [{ versionId: null }] },
    'example-tick': at(first) }) });
  const earlier = { reason: 'an earlier problem', versionId: 'v-1', sha: s.head, at: '2026-01-02T03:04:05.000Z' };
  await writeHold(s.deps.stateRoot, 't/r', 'app', earlier);
  assert.equal(await runRollback({ cwd: s.work, name: 'app', to: await versionPrefix(s.cloud, 'example-app', 0), deps: s.deps }), 1);
  assert.match(s.lines.join('\n'), /✗ Cloudflare refuses: A secret has changed .*\[10220\]\. If reverting those secrets is intended: ship rollback app --to [0-9a-f]{8} --revert-secrets/);
  assert.deepEqual(await readHold(s.deps.stateRoot, 't/r', 'app'), earlier);
});

test('rollback says when it cannot compare the Worker config, and still shows the plan', async () => {
  const gone = 'a'.repeat(40);
  const s = await setupDeploy({ seed: ({ first }) => ({
    'example-app': { versions: [{ message: `sha:${first} a` }, { message: `sha:${gone} b` }], deployments: [{ versionId: null }] },
    'example-tick': at(first) }) });
  assert.equal(await runRollback({ cwd: s.work, name: 'app', deps: s.deps }), 0, s.lines.join('\n'));
  const text = s.lines.join('\n');
  assert.match(text, /now: aaaaaaa \(commit not in the repo\)/);
  assert.match(text, /! could not compare the Worker config between the two commits \(app\/wrangler.json: commit aaaaaaa is not in t\/r\)/);
  assert.match(text, /run: ship rollback app --to [0-9a-f]{8}$/);
});

test('unhold names what is held when the name is not, and survives a damaged time', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }) });
  await writeHold(s.deps.stateRoot, 't/r', 'tick', { reason: 'odd', at: 'not a time' });
  assert.equal(await runUnhold({ cwd: s.work, name: 'app', deps: s.deps }), 0);
  assert.match(s.lines.join('\n'), /· app: no hold \(held: tick\)/);
  assert.match(await usageOf(runUnhold({ cwd: s.work, name: '../x', deps: s.deps })), /^"\.\.\/x" is not a deployable name$/);
  assert.match(await usageOf(runUnhold({ cwd: s.work, deps: s.deps })), /^missing deployable name$/);
  assert.equal(await runUnhold({ cwd: s.work, name: 'tick', deps: s.deps }), 0);
  assert.match(s.lines.join('\n'), /✓ tick: hold cleared \(was: odd\)/);
  assert.equal(await readHold(s.deps.stateRoot, 't/r', 'tick'), null);
});

test('migrations ack is all or nothing, prefers an exact path to a bare name, and needs no credentials', async () => {
  const s = await setupDeploy({ options: { migrationPaths: "['db/*.sql', 'db/old/*.sql']" }, change: { 'db/old/001.sql': '' },
    seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }) });
  const deps = { ...s.deps, readCredentials: async () => { throw new Error('the credentials file must not be read'); } };
  assert.equal(await runAck({ cwd: s.work, files: ['001.sql'], deps }), 2);
  assert.match(s.lines.join('\n'), /✗ 001.sql: ambiguous/);
  assert.equal(await runAck({ cwd: s.work, files: ['db/001.sql', 'nope.sql'], deps }), 2);
  assert.deepEqual([...(await readAcks(s.deps.stateRoot, 't/r'))], []);
  assert.equal(await runAck({ cwd: s.work, files: ['./db/001.sql'], deps }), 0);
  assert.equal(await runAck({ cwd: s.work, files: ['db/001.sql'], deps }), 0);
  assert.match(s.lines.join('\n'), /✓ cleared for deploy: \(already cleared\)/);
  assert.deepEqual([...(await readAcks(s.deps.stateRoot, 't/r'))], ['db/001.sql']);
});

test('migrations ack takes absolute, subdirectory and other-checkout paths, and says where it looked', async () => {
  const s = await setupDeploy({ options: { migrationPaths: "['db/*.sql', 'db/old/*.sql']" }, change: { 'db/old/001.sql': '' },
    seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }) });
  const deps = s.deps;
  assert.equal(await runAck({ cwd: s.work, files: [join(s.work, 'db', '001.sql')], deps }), 0, s.lines.join('\n'));
  assert.equal(await runAck({ cwd: join(s.work, 'db', 'old'), files: ['./001.sql'], deps }), 0, s.lines.join('\n'));
  assert.equal(await runAck({ cwd: s.work, files: [join(tmpdir(), 'another-checkout', 'db', 'old', '001.sql')], deps }), 0, s.lines.join('\n'));
  assert.deepEqual([...(await readAcks(s.deps.stateRoot, 't/r'))].sort(), ['db/001.sql', 'db/old/001.sql']);
  assert.equal(await runAck({ cwd: s.work, files: ['db/999_not_merged.sql'], deps }), 2);
  assert.match(s.lines.join('\n'), /✗ db\/999_not_merged\.sql: not a migration on t\/r main@[0-9a-f]{7} \(looked in db\/\*\.sql, db\/old\/\*\.sql\); a migration that is not merged yet cannot be cleared — nothing recorded/);
  assert.equal(await runAck({ cwd: s.work, files: ['001.sql'], deps }), 2);
  assert.match(s.lines.join('\n'), /✗ 001\.sql: ambiguous \(db\/001\.sql, db\/old\/001\.sql\) — give the path; nothing recorded/);
});

test('adopt refuses a real commit that is only on a side branch', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }) });
  await git(['checkout', '--quiet', '-b', 'side'], s.work);
  const side = await commitFiles(s.work, { 'app/src/side.ts': 's\n' }, 'only on a side branch');
  await git(['push', '--quiet', s.deps.remoteUrl(), 'side'], s.work);
  await git(['checkout', '--quiet', 'main'], s.work);
  assert.equal(await runAdopt({ cwd: s.work, at: side, all: true, deps: s.deps }), 2);
  assert.match(s.lines.join('\n'), new RegExp(`✗ ${side.slice(0, 7)} is not on main`));
  assert.deepEqual(posts(s.cloud), []);
  assert.deepEqual([...(await readAcks(s.deps.stateRoot, 't/r'))], []);
});

test('adopt --plan reads through proven copies, names a safe lower bound for other code, and guesses only without one', async () => {
  const s = await setupDeploy({ options: { third: true }, clockStart: Date.now() + 60_000, change: { 'app/src/a.ts': '2' }, seed: ({ first, head }) => ({
    // `wrangler versions secret put` copied ship's undeployed upload of head, and the copy was deployed
    'example-app': { versions: [{ id: 'app-a', message: `sha:${first} app` }, { message: `sha:${head} app`, etag: 'e-head' }, { message: 'Updated secret "K"', etag: 'e-head' }],
      deployments: [{ versionId: 'app-a', message: `sha:${first} app` }, { versionId: null }] },
    // a copy of a version ship never knew: the guess, from when that code was uploaded
    'example-tick': { versions: [{ message: 'by hand', etag: 'e-hand' }, { message: 'Updated secret "K"', etag: 'e-hand' }], deployments: [{ versionId: null }] },
    // other code deployed by hand over ship's deployment
    'example-job': { versions: [{ id: 'job-a', message: `sha:${first} job` }, { triggered: 'upload' }],
      deployments: [{ versionId: 'job-a', message: `sha:${first} job` }, { versionId: null, message: 'Automatic deployment on upload', triggered: 'upload' }] } }) });
  assert.equal(await runAdopt({ cwd: s.work, plan: true, deps: s.deps }), 0);
  const text = s.lines.join('\n');
  assert.match(text, new RegExp(`· app: live commit already known \\(${s.head.slice(0, 7)}\\); nothing to adopt`));
  assert.match(text, new RegExp(`· tick: code uploaded .*; main then: ${s.head.slice(0, 7)}`));
  assert.match(text, new RegExp(`\\? job: live unknown \\(version [0-9a-f]{8} was made outside ship \\(no message\\)\\) — name the commit yourself; last commit ship knew live: ${s.first.slice(0, 7)} \\(adopting it makes every later commit that touches it pending\\)`));
  assert.match(text, new RegExp(`^ {2}ship adopt --at ${s.head.slice(0, 12)} tick$`, 'm'));
  assert.doesNotMatch(text, /--at .* (app|job)/);
  assert.deepEqual(posts(s.cloud), []);
});

test('adopt --plan names nothing for an unproven copy: its upload time is when a secret changed', async () => {
  const s = await setupDeploy({ options: { third: true }, change: { 'app/src/a.ts': '2' }, seed: ({ first }) => ({
    'example-app': at(first),
    // a `secret bulk` copy (no message) of a hand upload whose full read fails
    'example-tick': { versions: [{ message: 'by hand', etag: 'e-hand' }, { triggered: 'upload', etag: 'e-hand' }], deployments: [{ versionId: null }] },
    // a copy whose code version is not in the history that was read
    'example-job': { versions: [{ message: 'Updated secret "K"' }], deployments: [{ versionId: null }] } }) });
  const fetch = s.deps.fetch;
  s.deps.fetch = (url, init) => (/\/versions\/[^/?]+$/.test(new URL(url).pathname) ? Promise.resolve(new Response('bad gateway', { status: 502 })) : fetch(url, init));
  assert.equal(await runAdopt({ cwd: s.work, plan: true, deps: s.deps }), 0);
  const text = s.lines.join('\n');
  assert.match(text, /\? tick: live unknown \(.*reading it in full failed.*\) — name the commit yourself/);
  assert.match(text, /\? job: live unknown \(its live code version is a copy wrangler made for a secret change\) — name the commit yourself/);
  assert.doesNotMatch(text, /ship adopt --at/);
});

test('after a secret bulk copy adopt --plan has nothing to adopt, and adopting the undeployed merge is refused', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }), change: { 'app/src/a.ts': '2' } });
  s.cloud.bulkCopy('example-app');
  assert.equal(await runAdopt({ cwd: s.work, plan: true, deps: s.deps }), 0);
  assert.match(s.lines.join('\n'), new RegExp(`· app: live commit already known \\(${s.first.slice(0, 7)}\\); nothing to adopt`));
  assert.doesNotMatch(s.lines.join('\n'), /ship adopt --at/);
  s.lines.length = 0;
  assert.equal(await runAdopt({ cwd: s.work, at: s.head, names: ['app'], deps: s.deps }), 1);
  assert.match(s.lines.join('\n'), new RegExp(`✗ app: ${s.first.slice(0, 7)} is live and known; adopting ${s.head.slice(0, 7)} would hide 1 commit\\(s\\) that touch it`));
  assert.deepEqual(posts(s.cloud), []);
});

test('a manual rollback past a secret bulk copy counts it as a secret change it undoes', async () => {
  const s = await setupDeploy({ change: { 'app/src/a.ts': '2' }, seed: twoVersions });
  s.cloud.bulkCopy('example-app');
  assert.equal(await runRollback({ cwd: s.work, name: 'app', deps: s.deps }), 0, s.lines.join('\n'));
  const text = s.lines.join('\n');
  assert.match(text, new RegExp(`now: ${s.head.slice(0, 7)} `));
  assert.match(text, new RegExp(`back to: ${s.first.slice(0, 7)} initial`));
  assert.match(text, /undoes 1 secret change/);
  assert.match(text, /run: ship rollback app --to [0-9a-f]{8} --revert-secrets/);
});

test('rollback says when the secret changes between the two versions cannot be counted', async () => {
  // 201 versions: the read history (200) ends above the live version, which is the oldest.
  const s = await setupDeploy({ seed: ({ first }) => ({
    'example-app': {
      versions: Array.from({ length: 201 }, (_, i) => (i === 0 ? { id: 'live-outside-history', message: 'by hand' } : i === 100 ? { message: `sha:${first} old` } : {})),
      deployments: [{ versionId: 'live-outside-history' }] },
    'example-tick': at(first) }) });
  const to = await versionPrefix(s.cloud, 'example-app', 100);
  assert.equal(await runRollback({ cwd: s.work, name: 'app', to, deps: s.deps }), 0, s.lines.join('\n'));
  assert.match(s.lines.join('\n'), /! secret changes between the two could not be counted; if Cloudflare refuses with 10220, add --revert-secrets/);
  assert.equal(posts(s.cloud).at(-1), `sha:${s.first} rollback`);
});

test('adopt --at refuses a Worker whose known live commit it would advance past pending changes', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }), change: { 'app/src/a.ts': '2' } });
  assert.equal(await runAdopt({ cwd: s.work, at: s.head, all: true, deps: s.deps }), 1);
  const text = s.lines.join('\n');
  assert.match(text, new RegExp(`✗ app: ${s.first.slice(0, 7)} is live and known; adopting ${s.head.slice(0, 7)} would hide 1 commit\\(s\\) that touch it \\(change \\(#9\\)\\)`));
  // the other Worker has nothing pending, so it is adopted; the migrations are not recorded at a commit that was refused for one
  assert.deepEqual(posts(s.cloud), [`sha:${s.head} adopt`]);
  assert.match(text, /! migrations: not recorded/);
  assert.deepEqual([...(await readAcks(s.deps.stateRoot, 't/r'))], []);
  // what was refused is still pending: the deploy ships it (once the owner clears the migration)
  assert.equal(await runAck({ cwd: s.work, files: ['001.sql'], deps: s.deps }), 0);
  s.lines.length = 0;
  assert.equal(await runDeploy({ cwd: s.work, deps: s.deps }), 0, s.lines.join('\n'));
  assert.match(s.lines.join('\n'), /✓ app: [0-9a-f]{8} live at/);
});

test('adopt --at over a known live commit is fine for the same commit, an older one, and changes the deploy would not ship', async () => {
  const ignored = await setupDeploy({ options: { appIgnore: "['app/docs/**']", docsOnly: "['*.md']" }, change: { 'app/docs/x.txt': '1', 'NOTES.md': '1' },
    seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }) });
  assert.equal(await runAdopt({ cwd: ignored.work, at: ignored.head, all: true, deps: ignored.deps }), 0, ignored.lines.join('\n'));
  assert.equal(posts(ignored.cloud).length, 2);
  const older = await setupDeploy({ change: { 'app/src/a.ts': '2' }, seed: ({ head }) => ({ 'example-app': at(head), 'example-tick': at(head) }) });
  assert.equal(await runAdopt({ cwd: older.work, at: older.first, all: true, deps: older.deps }), 0, older.lines.join('\n'));
  assert.equal(await runAdopt({ cwd: older.work, at: older.first, all: true, deps: older.deps }), 0, older.lines.join('\n'));
  assert.deepEqual(posts(older.cloud), Array(4).fill(`sha:${older.first} adopt`));
});

test('adopt says whose first deploy it is when a Worker has no deployment', async () => {
  const s = await setupDeploy({ seed: () => ({ 'example-app': { versions: [{}], deployments: [] }, 'example-tick': { versions: [{}], deployments: [] } }) });
  assert.equal(await runAdopt({ cwd: s.work, at: s.first, all: true, deps: s.deps }), 0);
  const text = s.lines.join('\n');
  assert.match(text, /! app: example-app has no deployment — nothing to adopt \(the first deploy of a versioned deployable is the owner's\)/);
  assert.match(text, /! tick: example-tick has no deployment — nothing to adopt \(ship deploy creates it\)/);
});

// runAdopt or runRollback in a child that gets SIGTERM once it has read Cloudflare's state for the
// first time. Resolves to what the child reported: the exit code of the command, whether it still
// asked Cloudflare for a deployment, and the hold it left.
async function afterInterrupt(command) {
  const dir = await tempDir('interrupted-');
  const href = (p) => JSON.stringify(new URL(p, import.meta.url).href);
  const script = join(dir, 'child.mjs');
  const result = join(dir, 'result.json');
  await writeFile(script, `
import { writeFileSync } from 'node:fs';
import { setupDeploy } from ${href('./deploy-fixture.mjs')};
import { runAdopt, runRollback } from ${href('../lib/admin.mjs')};
import { isInterrupted, onInterrupt } from ${href('../lib/interrupt.mjs')};
import { readHold } from ${href('../lib/state.mjs')};

const s = await setupDeploy({ change: { 'app/src/a.ts': '2' }, seed: ({ first, head }) => ({
  'example-app': { versions: [{ message: 'sha:' + first + ' a' }, { message: 'sha:' + head + ' b' }], deployments: [{ versionId: null }] },
  'example-tick': { versions: [{ message: 'sha:' + first + ' a' }], deployments: [{ versionId: null }] } }) });
let posted = false;
let armed = true;
const fetch = async (url, init = {}) => {
  if (init.method === 'POST') posted = true;
  const res = await s.deps.fetch(url, init);
  if (armed && (init.method ?? 'GET') === 'GET' && url.includes('/example-app/versions')) {
    armed = false;
    process.kill(process.pid, 'SIGTERM');
    while (!isInterrupted()) await new Promise((r) => setTimeout(r, 5)); // the command goes on from here, interrupted
  }
  return res;
};
// Registered first, so it runs last in the unwind: the command below finishes before the process goes.
onInterrupt(() => new Promise((r) => setTimeout(r, 2500)));
const deps = { ...s.deps, fetch };
const to = (await s.cloud.state('example-app')).versions[0].id.slice(0, 8);
const code = ${command === 'adopt'
    ? "await runAdopt({ cwd: s.work, at: s.head, names: ['app'], deps })"
    : "await runRollback({ cwd: s.work, name: 'app', to, deps })"};
writeFileSync(${JSON.stringify(result)}, JSON.stringify({ code, posted, lines: s.lines, hold: await readHold(s.deps.stateRoot, 't/r', 'app') }));
`);
  const child = spawn(process.execPath, [script], { stdio: ['ignore', 'inherit', 'inherit'] });
  const [code] = await Promise.race([once(child, 'exit'), new Promise((_, reject) => setTimeout(() => reject(new Error('the child did not exit')), 30_000).unref())]);
  child.kill('SIGKILL');
  const report = JSON.parse(await readFile(result, 'utf8').catch(() => 'null') ?? 'null');
  assert.ok(report, 'the command did not finish before the process went');
  return { exit: code, ...report };
}

test('adopt and rollback --to promote nothing once ship is interrupted', { timeout: 60_000 }, async () => {
  const adopt = await afterInterrupt('adopt');
  assert.equal(adopt.exit, 130);
  assert.equal(adopt.posted, false, adopt.lines.join('\n'));
  assert.notEqual(adopt.code, 0);
  assert.match(adopt.lines.join('\n'), /✗ app: interrupted before promoting; nothing changed/);
  const rollback = await afterInterrupt('rollback');
  assert.equal(rollback.exit, 130);
  assert.equal(rollback.posted, false, rollback.lines.join('\n'));
  assert.notEqual(rollback.code, 0);
  assert.match(rollback.lines.join('\n'), /✗ app: interrupted before promoting; nothing changed/);
  assert.equal(rollback.hold, null, 'the hold ship wrote for the rollback is taken back');
});
