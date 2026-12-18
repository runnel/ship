import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addAcks, addProof, writeHold } from '../lib/state.mjs';
import { runStatus } from '../lib/status.mjs';
import { PLAIN_SCREEN, banner } from '../lib/screen.mjs';
import { at, setupDeploy } from './deploy-fixture.mjs';

test('status shows live, pending, holds, an undeployed newest version and migrations', async () => {
  const s = await setupDeploy({ seed: ({ first, head }) => ({ 'example-app': at(first), 'example-tick': at(head) }), change: { 'app/src/a.ts': '2' } });
  await writeHold(s.deps.stateRoot, 't/r', 'tick', { reason: 'checking something' });
  s.cloud.addVersion('example-app', { message: 'Updated secret "K"' });
  assert.equal(await runStatus({ cwd: s.work, deps: s.deps }), 0);
  const text = s.lines.join('\n');
  assert.match(text, new RegExp(`· app: live ${s.first.slice(0, 7)} "initial" · pending: 1 commit\\(s\\) #9 · newest version [0-9a-f]{8} \\(.*\\) is not deployed`));
  assert.match(text, /! tick: live [0-9a-f]{7} #9 · held since .*checking something/);
  assert.match(text, /! migrations not cleared for deploy: db\/001.sql/);
});

test('status reports a held deployable whose live commit is not in the repository instead of failing', async () => {
  const gone = 'a'.repeat(40);
  const s = await setupDeploy({ seed: ({ head }) => ({ 'example-app': at(gone), 'example-tick': at(head) }), change: { 'app/src/a.ts': '2' } });
  await writeHold(s.deps.stateRoot, 't/r', 'app', { reason: 'looking into it' });
  assert.equal(await runStatus({ cwd: s.work, deps: s.deps }), 0);
  assert.match(s.lines.join('\n'), /! app: live aaaaaaa · held since .*looking into it/);
});

// Cloudflare's versions without their `metadata`: a record that is missing or damaged must not stop the report.
const withoutVersionMetadata = (cloud) => async (url, init) => {
  const res = await cloud.fetch(url, init);
  if (!url.includes('/versions')) return res;
  const body = await res.json();
  for (const v of body.result.items) delete v.metadata;
  return new Response(JSON.stringify(body), { status: 200 });
};

test('status reads only, tells the owner how to adopt a live-unknown Worker, and names the migration ack', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': { versions: [{ message: 'by hand' }], deployments: [{ versionId: null }] }, 'example-tick': at(first) }) });
  assert.equal(await runStatus({ cwd: s.work, deps: s.deps }), 0);
  const text = s.lines.join('\n');
  assert.match(text, /✗ app: live unknown \(version [0-9a-f]{8} was made outside ship \("by hand"\)\) · to adopt: ship adopt --plan, then ship adopt --at <sha> app$/m);
  assert.match(text, /! migrations not cleared for deploy: db\/001\.sql\n {2}the owner applies them .* and runs: ship migrations ack 001\.sql$/m);
  assert.ok(s.cloud.apiCalls.length > 0);
  assert.ok(s.cloud.apiCalls.every((c) => c.method === 'GET'), 'status must not change anything on Cloudflare');
  assert.deepEqual(await s.cloud.wranglerCalls(), []);
});

test('status: when every migration is cleared it says so and asks for nothing', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }) });
  await addAcks(s.deps.stateRoot, 't/r', ['db/001.sql']);
  assert.equal(await runStatus({ cwd: s.work, deps: s.deps }), 0);
  const text = s.lines.join('\n');
  assert.match(text, /^✓ migrations: all cleared$/m);
  assert.doesNotMatch(text, /ship migrations ack|ship adopt/);
});

test('status: an ambiguous migration name is given as a path', async () => {
  const s = await setupDeploy({ options: { migrationPaths: "['db/*.sql', 'db/old/*.sql']" }, change: { 'db/old/001.sql': '' }, seed: ({ first, head }) => ({ 'example-app': at(head), 'example-tick': at(head) }) });
  assert.equal(await runStatus({ cwd: s.work, deps: s.deps }), 0);
  assert.match(s.lines.join('\n'), /ship migrations ack db\/001\.sql db\/old\/001\.sql$/m);
});

test('status survives a newest version without a time', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }) });
  s.cloud.addVersion('example-app', { message: 'Updated secret "K"' });
  assert.equal(await runStatus({ cwd: s.work, deps: { ...s.deps, fetch: withoutVersionMetadata(s.cloud) } }), 0, s.lines.join('\n'));
  assert.match(s.lines.join('\n'), /newest version [0-9a-f]{8} \(\?\) is not deployed/);
});

const APPLY = ", apply: { adapter: 'supabase', project: 'abcdefghijklmnopqrst' }";

test('status tells an applied-and-proven migration from a bare ack, and says how to clear what is left', async () => {
  const s = await setupDeploy({ options: { migrationApply: APPLY }, change: { 'db/002.sql': '', 'db/003.sql': '' }, seed: ({ head }) => ({ 'example-app': at(head), 'example-tick': at(head) }) });
  await addAcks(s.deps.stateRoot, 't/r', ['db/001.sql']);
  await addProof(s.deps.stateRoot, 't/r', { kind: 'applied', file: 'db/002.sql', by: 'owner@laptop', sha256: 'a'.repeat(64), mainSha: s.head, checks: 3 });
  assert.equal(await runStatus({ cwd: s.work, deps: s.deps }), 0);
  const text = s.lines.join('\n');
  assert.match(text, /^! migrations not cleared for deploy: db\/003\.sql\n {2}the owner applies each in their own terminal, one command per file \(applies, proves and clears\), in number order:\n {4}ship migrations apply 003\.sql\n {2}one that goes after the deploy instead: ship migrations ack 003\.sql$/m);
  assert.match(text, /^ {2}proof: 1 applied and proven by ship, 0 found in place and recorded, 1 acked only \(never checked against the database\)$/m);
  assert.match(text, /^ {2}newest applied: 002\.sql \(3 post-conditions, owner@laptop, /m);
  assert.match(text, /^ {2}newest acked only: 001\.sql \(acked /m);

  await addAcks(s.deps.stateRoot, 't/r', ['db/003.sql']);
  s.lines.length = 0;
  assert.equal(await runStatus({ cwd: s.work, deps: s.deps }), 0);
  assert.match(s.lines.join('\n'), /^✓ migrations: all cleared\n {2}proof: 1 applied and proven by ship, 0 found in place and recorded, 2 acked only/m);
});

test('a repository without migrations.apply keeps the old hint and prints no proof lines', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }) });
  await addAcks(s.deps.stateRoot, 't/r', ['db/001.sql']);
  assert.equal(await runStatus({ cwd: s.work, deps: s.deps }), 0);
  assert.doesNotMatch(s.lines.join('\n'), /proof:|migrations apply/);
});

test('with several files left, the hint gives one apply command per file, in number order', async () => {
  const s = await setupDeploy({ options: { migrationApply: APPLY }, change: { 'db/010.sql': '', 'db/002.sql': '' }, seed: ({ head }) => ({ 'example-app': at(head), 'example-tick': at(head) }) });
  assert.equal(await runStatus({ cwd: s.work, deps: s.deps }), 0);
  assert.match(s.lines.join('\n'), /in number order:\n {4}ship migrations apply 001\.sql\n {4}ship migrations apply 002\.sql\n {4}ship migrations apply 010\.sql\n {2}one that goes after the deploy instead: ship migrations ack 001\.sql 002\.sql 010\.sql$/m);
});

// `wrangler secret bulk` after a ship deploy of A and a merge of B that is not deployed yet.
const bulkAfterMerge = async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }), change: { 'app/src/a.ts': '2' } });
  s.cloud.bulkCopy('example-app');
  return s;
};
const isDetail = (url) => /\/versions\/[^/?]+$/.test(url);

test('a secret bulk copy keeps the live commit known: B is pending, nothing to adopt', async () => {
  const s = await bulkAfterMerge();
  assert.equal(await runStatus({ cwd: s.work, deps: s.deps }), 0);
  const text = s.lines.join('\n');
  assert.match(text, new RegExp(`^· app: live ${s.first.slice(0, 7)} "initial" · pending: 1 commit\\(s\\) #9$`, 'm'));
  assert.doesNotMatch(text, /live unknown|ship adopt|is not deployed/);
});

test('a copy is not taken on trust: a detail without an etag, or one that cannot be read, leaves live unknown', async () => {
  const s = await bulkAfterMerge();
  const noEtag = async (url, init) => {
    const res = await s.cloud.fetch(url, init);
    if (!isDetail(url)) return res;
    const body = await res.json();
    delete body.result.resources.script.etag;
    return new Response(JSON.stringify(body), { status: 200 });
  };
  assert.equal(await runStatus({ cwd: s.work, deps: { ...s.deps, fetch: noEtag } }), 0);
  assert.match(s.lines.join('\n'), /^✗ app: live unknown \(version [0-9a-f]{8} was made outside ship \(no message\)\) · to adopt: ship adopt --plan/m);
  s.lines.length = 0;
  const down = async (url, init) => (isDetail(url) ? new Response('bad gateway', { status: 502 }) : s.cloud.fetch(url, init));
  assert.equal(await runStatus({ cwd: s.work, deps: { ...s.deps, fetch: down } }), 0);
  assert.match(s.lines.join('\n'), /^✗ app: live unknown \(version [0-9a-f]{8} was made outside ship \(no message\); reading it in full failed: Cloudflare GET workers\/scripts\/example-app\/versions\/[0-9a-f-]+: HTTP 502\) · to adopt/m);
});

test('on a terminal: one row per deployable in columns, what there is to know under it, the title of the config', async () => {
  const s = await setupDeploy({ options: { migrationApply: APPLY }, change: { 'db/002_b.sql': '', 'app/src/a.ts': '2' }, seed: ({ first, head }) => ({ 'example-app': at(first), 'example-tick': at(head) }) });
  await addAcks(s.deps.stateRoot, 't/r', ['db/001.sql']);
  await writeHold(s.deps.stateRoot, 't/r', 'app', { reason: 'looking into it' });
  const out = Object.assign((l) => s.lines.push(l), { screen: PLAIN_SCREEN });
  const status = async () => {
    s.lines.length = 0;
    assert.equal(await runStatus({ cwd: s.work, deps: { ...s.deps, out } }), 0);
    return s.lines.join('\n');
  };
  const waiting = await status();
  assert.ok(waiting.startsWith(['', ...banner('SHIP', PLAIN_SCREEN), '', `  main   ${s.head.slice(0, 7)}`, '', '  '].join('\n')), waiting);
  assert.match(waiting, /^ {2}! app {10}[0-9a-f]{7} .*\n {6}pending: 1 commit\(s\).*\n {6}held since .*: looking into it$/m);
  assert.match(waiting, new RegExp(`^  ✓ tick {9}${s.head.slice(0, 7)}  `, 'm'));
  assert.match(waiting, /^ {2}! migrations {3}1 waiting\n(?: {6}.*\n)* {8}ship migrations apply 002_b\.sql$/m);
  assert.doesNotMatch(waiting, /proof:/);

  await addProof(s.deps.stateRoot, 't/r', { kind: 'applied', file: 'db/002_b.sql', by: 'owner@laptop', sha256: 'a'.repeat(64), mainSha: s.head, checks: 3 });
  assert.match(await status(), /^ {2}✓ migrations {3}all cleared\n {6}newest 002, \d\d\/\d\d, \d\d:\d\d\n$/m);
});
