import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SPLIT, codeSha, currentOf, describeCurrent, newestVersion, parseSha, previousCode, readLive, resolveLive, sameCode, secretChangesBetween } from '../lib/live.mjs';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const at = (s) => `2026-01-01T00:00:${String(s).padStart(2, '0')}Z`;
const ann = (message, triggered) => ({ ...(message ? { 'workers/message': message } : {}), 'workers/triggered_by': triggered });
const dep = (s, versionId, message, triggered = 'deployment', percentage = 100) =>
  ({ id: `d${s}`, created_on: at(s), versions: [{ version_id: versionId, percentage }], annotations: ann(message, triggered) });
const ver = (number, message, triggered = 'version_upload') => ({ id: `v${number}`, number, metadata: { created_on: at(number) }, annotations: ann(message, triggered) });

test('parseSha reads the leading sha only, and tolerates a truncated tail', () => {
  assert.equal(parseSha(`sha:${A} app run:abc123`), A);
  assert.equal(parseSha(`sha:${A} mi...`), A);
  assert.equal(parseSha(`sha:${A}0 too long`), null);
  assert.equal(parseSha(`deploy sha:${A}`), null);
  assert.equal(parseSha(undefined), null);
});

test('no deployment: none; a split: unknown', () => {
  assert.deepEqual(resolveLive({ deployments: [], versions: [] }), { state: 'none' });
  const split = { ...dep(1, 'v1', `sha:${A}`), versions: [{ version_id: 'v1', percentage: 50 }, { version_id: 'v2', percentage: 50 }] };
  assert.equal(resolveLive({ deployments: [split], versions: [] }).state, 'unknown');
});

test('currentOf: the newest deployment, whatever order the API used; a split is never a version', () => {
  assert.equal(currentOf([]), null);
  assert.equal(currentOf([dep(1, 'v1'), dep(3, 'v3'), dep(2, 'v2')]), 'v3');
  // Even with the version a caller waits for first, a split is not that version.
  const split = { ...dep(4, 'v3'), versions: [{ version_id: 'v3', percentage: 50 }, { version_id: 'v1', percentage: 50 }] };
  assert.equal(currentOf([dep(3, 'v3'), split, dep(1, 'v1')]), SPLIT);
  assert.equal(currentOf([{ ...dep(5, 'v1'), versions: [{ version_id: 'v1', percentage: 99 }] }, split]), SPLIT);
  assert.equal(describeCurrent(SPLIT), 'the current deployment splits traffic between versions');
  assert.equal(describeCurrent('0123456789abcdef'), 'version 01234567 is live');
  assert.equal(describeCurrent(null), 'no version is live');
});

test("the newest deployment's own sha wins, whatever order the API used", () => {
  const deployments = [dep(1, 'v1', `sha:${A} app`), dep(3, 'v2', `sha:${B} app`), dep(2, 'v1', 'manual')];
  assert.deepEqual(resolveLive({ deployments, versions: [ver(1), ver(2)] }), { state: 'known', sha: B, versionId: 'v2' });
});

test('a secret change on top of an adopted version resolves through the adopt', () => {
  const versions = [ver(1, 'main-1234567 free text'), ver(2, null, 'secret')];
  const deployments = [dep(1, 'v1', `sha:${A} adopt`), dep(2, 'v2', null, 'secret')];
  assert.deepEqual(resolveLive({ deployments, versions }), { state: 'known', sha: A, versionId: 'v2' });
});

test('chained secret changes on a ship upload resolve to its message', () => {
  const versions = [ver(5, `sha:${C} app run:x`), ver(6, null, 'secret'), ver(7, null, 'secret')];
  const deployments = [dep(1, 'v5', `sha:${C} app run:x`), dep(2, 'v6', null, 'secret'), dep(3, 'v7', null, 'secret')];
  assert.equal(resolveLive({ deployments, versions }).sha, C);
});

test('an unannotated or versions-secret-put version is unknown', () => {
  const outside = resolveLive({ deployments: [dep(1, 'v1', null)], versions: [ver(1, 'hand deploy')] });
  assert.equal(outside.state, 'unknown');
  assert.match(outside.reason, /made outside ship/);
  const vsp = resolveLive({ deployments: [dep(1, 'v1', `sha:${A}`), dep(2, 'v2', null)], versions: [ver(1, `sha:${A}`), ver(2, 'Updated secret "K"')] });
  assert.equal(vsp.state, 'unknown');
  const beyond = resolveLive({ deployments: [dep(2, 'v9', null, 'secret')], versions: [ver(9, null, 'secret')] });
  assert.match(beyond.reason, /older than the history ship reads/);
});

test('codeSha prefers a deployment stamp of the same version over the version message', () => {
  const versions = [ver(1, `sha:${A} app`)];
  assert.equal(codeSha('v1', { deployments: [dep(1, 'v1', `sha:${B} adopt`)], versions }).sha, B);
});

test('newestVersion, previousCode and secretChangesBetween', () => {
  const versions = [ver(1, `sha:${A}`), ver(2, `sha:${B}`), ver(3, null, 'secret'), ver(4, `sha:${C}`)];
  const deployments = [dep(1, 'v1', `sha:${A}`), dep(2, 'v2', `sha:${B}`), dep(3, 'v3', null, 'secret'), dep(4, 'v4', `sha:${C}`)];
  assert.equal(newestVersion(versions).id, 'v4');
  const live = resolveLive({ deployments, versions });
  assert.deepEqual(previousCode({ deployments, versions }, live), { versionId: 'v3', sha: B, created_on: at(3), deployed: true });
  assert.deepEqual(secretChangesBetween({ versions }, 'v4', 'v2').map((v) => v.id), ['v3']);
  assert.deepEqual(secretChangesBetween({ versions }, 'v4', 'v3').map((v) => v.id), []);
});

test('previousCode falls back to older versions outside the deployment history, marked as never deployed', () => {
  const versions = [ver(1, `sha:${A}`), ver(2, `sha:${B}`), ver(3, null, 'secret'), ver(4, `sha:${C}`)];
  const deployments = [dep(4, 'v4', `sha:${C}`)];
  const live = resolveLive({ deployments, versions });
  assert.deepEqual(previousCode({ deployments, versions }, live), { versionId: 'v2', sha: B, created_on: at(2), deployed: false });
});

test('the fallback of previousCode ignores newer versions, versions with the live code, and versions of unknown code', () => {
  const newer = [ver(1, `sha:${A}`), ver(2, `sha:${B}`), ver(3, `sha:${C}`)];
  const live = resolveLive({ deployments: [dep(2, 'v2', `sha:${B}`)], versions: newer });
  assert.deepEqual(previousCode({ deployments: [dep(2, 'v2', `sha:${B}`)], versions: newer }, live), { versionId: 'v1', sha: A, created_on: at(1), deployed: false });
  const same = [ver(1, `sha:${B}`), ver(2, `sha:${B}`)];
  assert.equal(previousCode({ deployments: [dep(2, 'v2', `sha:${B}`)], versions: same }, { state: 'known', sha: B, versionId: 'v2' }), null);
  const unknown = [ver(1, 'made by hand'), ver(2, `sha:${B}`)];
  assert.equal(previousCode({ deployments: [dep(2, 'v2', `sha:${B}`)], versions: unknown }, { state: 'known', sha: B, versionId: 'v2' }), null);
});

test('secret changes cannot be counted when either version is outside the history that was read', () => {
  const versions = [ver(3, `sha:${A}`), ver(4, null, 'secret')];
  assert.equal(secretChangesBetween({ versions }, 'v4', 'v1'), null);
  assert.equal(secretChangesBetween({ versions }, 'v1', 'v3'), null);
  assert.deepEqual(secretChangesBetween({ versions }, 'v4', 'v3').map((v) => v.id), ['v4']);
});

// A version's own read (cf.version), in the shape Cloudflare answers.
const detail = ({ etag = 'e1', date = '2026-01-01', mode = 'live', secrets = ['K'] } = {}) => ({
  resources: {
    script: { etag, handlers: ['fetch'] },
    script_runtime: { compatibility_date: date, compatibility_flags: ['nodejs_compat'], usage_model: 'standard' },
    bindings: [{ name: 'MODE', type: 'plain_text', text: mode }, ...secrets.map((name) => ({ name, type: 'secret_text' })), { name: 'KV', type: 'kv_namespace', namespace_id: 'n1' }],
  },
});

test('sameCode: the same etag, runtime and bindings other than secrets, whatever the order', () => {
  assert.equal(sameCode(detail(), detail()), true);
  assert.equal(sameCode(detail(), detail({ secrets: ['K', 'NEW'] })), true, 'a secret added');
  const reordered = detail();
  reordered.resources.bindings.reverse();
  reordered.resources.script_runtime = Object.fromEntries(Object.entries(reordered.resources.script_runtime).reverse());
  assert.equal(sameCode(detail(), reordered), true);
});

test('sameCode: other code, a changed var, compatibility date, placement or cache options, or a detail without an etag is not the same', () => {
  assert.equal(sameCode(detail(), detail({ etag: 'e2' })), false);
  const placed = detail();
  placed.resources.script.placement_mode = 'smart';
  assert.equal(sameCode(detail(), placed), false, 'placement');
  assert.equal(sameCode(detail(), { ...detail(), cache_options: { enabled: true } }), false, 'cache options');
  assert.equal(sameCode(detail(), detail({ mode: 'test' })), false);
  assert.equal(sameCode(detail(), detail({ date: '2026-02-01' })), false);
  assert.equal(sameCode(detail({ etag: null }), detail({ etag: null })), false);
  const noBindings = detail();
  delete noBindings.resources.bindings;
  assert.equal(sameCode(noBindings, noBindings), false);
  assert.equal(sameCode(undefined, undefined), false);
});

test('a proven copy is followed like a secret change, also under a marked one; without the proof it is made outside ship', () => {
  const versions = [ver(1, `sha:${A}`), ver(2, `sha:${B} app`), ver(3), ver(4, null, 'secret')];
  const deployments = [dep(1, 'v2', `sha:${B} app`), dep(2, 'v3', 'Automatic deployment on upload', 'upload'), dep(3, 'v4', null, 'secret')];
  const unproven = resolveLive({ deployments, versions });
  assert.equal(unproven.state, 'unknown');
  assert.equal(unproven.outside, 'v3');
  assert.match(unproven.reason, /version v3 was made outside ship/);
  const history = { deployments, versions, copies: new Set(['v3']) };
  assert.deepEqual(resolveLive(history), { state: 'known', sha: B, versionId: 'v4' });
  assert.equal(codeSha('v3', history).sha, B);
  // a rollback skips the copies and counts them as secret changes it would undo
  assert.deepEqual(previousCode(history, resolveLive(history)), { versionId: 'v1', sha: A, created_on: at(1), deployed: false });
  assert.deepEqual(secretChangesBetween(history, 'v4', 'v1').map((v) => v.id), ['v3', 'v4']);
  assert.deepEqual(secretChangesBetween({ versions }, 'v4', 'v1').map((v) => v.id), ['v4']);
});

// A Cloudflare client over fixed lists and details; `details` maps a version id to its detail or
// to an Error its read throws. Records which details were read.
const fakeCf = ({ deployments, versions, details }) => {
  const reads = [];
  return {
    reads,
    deployments: async () => deployments,
    versions: async () => versions,
    version: async (_, id) => {
      reads.push(id);
      if (details[id] instanceof Error) throw details[id];
      return details[id];
    },
  };
};

test('readLive proves copies one below the other and resolves through them', async () => {
  const versions = [ver(1, `sha:${A} app`), ver(2), ver(3)];
  const deployments = [dep(1, 'v1', `sha:${A} app`), dep(2, 'v2', null, 'upload'), dep(3, 'v3', null, 'upload')];
  const cf = fakeCf({ deployments, versions, details: { v1: detail(), v2: detail({ secrets: ['K', 'L'] }), v3: detail({ secrets: ['K', 'L'] }) } });
  const { history, live } = await readLive(cf, 'example-app');
  assert.deepEqual(live, { state: 'known', sha: A, versionId: 'v3' });
  assert.deepEqual([...history.copies], ['v3', 'v2']);
});

test('readLive leaves live unknown when the copy is not proven', async () => {
  const versions = [ver(1, `sha:${A} app`), ver(2)];
  const deployments = [dep(1, 'v1', `sha:${A} app`), dep(2, 'v2', null, 'upload')];
  const hand = await readLive(fakeCf({ deployments, versions, details: { v1: detail(), v2: detail({ etag: 'e2' }) } }), 'w');
  assert.equal(hand.live.state, 'unknown');
  assert.match(hand.live.reason, /^version v2 was made outside ship \(no message\)$/);
  assert.deepEqual([...hand.history.copies], []);
  const failed = await readLive(fakeCf({ deployments, versions, details: { v1: detail(), v2: new Error('Cloudflare GET workers/scripts/w/versions/v2: HTTP 503') } }), 'w');
  assert.equal(failed.live.state, 'unknown');
  assert.match(failed.live.reason, /made outside ship \(no message\); reading it in full failed: Cloudflare GET .*HTTP 503$/);
  // nothing below the version: nothing to compare it with, and nothing is read
  const first = fakeCf({ deployments: [dep(1, 'v1', null, 'upload')], versions: [ver(1)], details: {} });
  assert.equal((await readLive(first, 'w')).live.state, 'unknown');
  assert.deepEqual(first.reads, []);
});

test('readLive follows at most five copies in a row', async () => {
  const versions = [ver(1, `sha:${A} app`), ...[2, 3, 4, 5, 6, 7].map((n) => ver(n))];
  const deployments = [dep(1, 'v1', `sha:${A} app`), dep(7, 'v7', null, 'upload')];
  const details = Object.fromEntries(versions.map((v) => [v.id, detail()]));
  const { live } = await readLive(fakeCf({ deployments, versions, details }), 'w');
  assert.equal(live.state, 'unknown');
  assert.match(live.reason, /version v2 was made outside ship/);
  const shorter = versions.slice(0, 6);
  assert.equal((await readLive(fakeCf({ deployments: [deployments[0], dep(6, 'v6', null, 'upload')], versions: shorter, details }), 'w')).live.sha, A);
});
