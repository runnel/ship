import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { commitFiles, git, makeOrigin } from './helpers.mjs';
import { addAcks, writeHold } from '../lib/state.mjs';
import { UsageError } from '../lib/shared.mjs';
import { at, healthy, requiresSetup, setupDeploy } from './deploy-fixture.mjs';
import { requiredState, runDeploy } from '../lib/deploy.mjs';
import { deployDeps } from '../lib/repo.mjs';

test('nothing pending: already live, no build, exit 0', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }) });
  assert.equal(await s.deploy(), 0, s.lines.join('\n'));
  assert.match(s.lines.join('\n'), /✓ app: already live/);
  assert.deepEqual(await s.cloud.wranglerCalls(), []);
});

test('app, then tick after it; a second run finds nothing to do', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }), change: { 'app/src/a.ts': '2', 'workers/tick/src/index.ts': '2' } });
  await addAcks(s.deps.stateRoot, 't/r', ['db/001.sql']);
  assert.equal(await s.deploy(), 0, s.lines.join('\n'));
  assert.deepEqual((await s.cloud.wranglerCalls()).map((c) => c.cmd), ['versions upload', 'deploy']);
  assert.match((await s.cloud.state('example-app')).deployments.at(-1).annotations['workers/message'], new RegExp(`^sha:${s.head} app run:[0-9a-f]{6} #9$`));
  assert.match(s.lines.join('\n'), /✓ setup: mkdir -p tools/);
  assert.match(s.lines.join('\n'), /✓ guard: test -x tools\/wrangler/);
  s.lines.length = 0;
  assert.equal(await s.deploy(), 0);
  assert.match(s.lines.join('\n'), /✓ tick: already live/);
});

test('an unacked migration stops everything before any work', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }), change: { 'app/src/a.ts': '2', 'db/002.sql': '' } });
  await addAcks(s.deps.stateRoot, 't/r', ['db/001.sql']);
  assert.equal(await s.deploy(), 1);
  assert.match(s.lines.join('\n'), /migrations not cleared for deploy: db\/002.sql/);
  assert.match(s.lines.join('\n'), /ship migrations ack 002.sql/);
  assert.deepEqual(await s.cloud.wranglerCalls(), []);
  await addAcks(s.deps.stateRoot, 't/r', ['db/002.sql']);
  assert.equal(await s.deploy(), 0, s.lines.join('\n'));
});

test('with migrations.apply the refusal names apply first and ack for a file that goes after the deploy', async () => {
  const apply = ", apply: { adapter: 'supabase', project: 'abcdefghijklmnopqrst' }";
  const s = await setupDeploy({ options: { migrationApply: apply }, seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }), change: { 'app/src/a.ts': '2', 'db/002.sql': '' } });
  await addAcks(s.deps.stateRoot, 't/r', ['db/001.sql']);
  assert.equal(await s.deploy(), 1);
  assert.match(s.lines.join('\n'), /migrations not cleared for deploy: db\/002\.sql\n {2}the owner applies each in their own terminal, one command per file \(applies, proves and clears\), in number order:\n {4}ship migrations apply 002\.sql\n {2}one that goes after the deploy instead: ship migrations ack 002\.sql$/);
  assert.deepEqual(await s.cloud.wranglerCalls(), []);
});

test('the ack hint names the path of a migration whose file name is not unique', async () => {
  const s = await setupDeploy({
    options: { migrationPaths: "['db/**']" },
    seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }),
    change: { 'app/src/a.ts': '2', 'db/a/001.sql': '', 'db/002.sql': '' },
  });
  await addAcks(s.deps.stateRoot, 't/r', ['db/001.sql']);
  assert.equal(await s.deploy(), 1);
  assert.match(s.lines.join('\n'), /migrations not cleared for deploy: db\/002.sql, db\/a\/001.sql\n/);
  assert.match(s.lines.join('\n'), /ship migrations ack 002.sql db\/a\/001.sql$/m);
});

test('an unknown live blocks it and its dependents', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': { versions: [{ message: 'by hand' }], deployments: [{ versionId: null }] }, 'example-tick': at(first) }), change: { 'workers/tick/src/index.ts': '2' } });
  assert.equal(await s.deploy(), 1);
  assert.match(s.lines.join('\n'), /✗ app: live unknown/);
  assert.match(s.lines.join('\n'), /! tick: waits for app \(blocked\)/);
  assert.deepEqual(await s.cloud.wranglerCalls(), []);
});

test('a hand deploy of other code over ship\'s version stays live unknown and blocks its dependents', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }), change: { 'workers/tick/src/index.ts': '2' } });
  const hand = s.cloud.addVersion('example-app', { triggered: 'upload' }); // another etag: other code
  s.cloud.addDeployment('example-app', hand.id, { message: 'Automatic deployment on upload', triggered: 'upload' });
  assert.equal(await s.deploy(), 1);
  assert.match(s.lines.join('\n'), new RegExp(`✗ app: live unknown \\(version ${hand.id.slice(0, 8)} was made outside ship \\(no message\\)\\)`));
  assert.match(s.lines.join('\n'), /! tick: waits for app \(blocked\)/);
  assert.ok(s.cloud.apiCalls.some((c) => c.path === `workers/scripts/example-app/versions/${hand.id}`), 'the copy was looked for, not assumed away');
  assert.deepEqual(await s.cloud.wranglerCalls(), []);
});

test('a deploy over a secret bulk copy promotes, and its automatic rollback goes back to the copy, secrets and all', async () => {
  let copy = null;
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }), change: { 'app/src/a.ts': '2' },
    probe: (p) => (p.worker === 'example-app' && !p.preview && p.versionId !== copy.id ? 500 : healthy(p)) });
  copy = s.cloud.bulkCopy('example-app');
  await addAcks(s.deps.stateRoot, 't/r', ['db/001.sql']);
  assert.equal(await s.deploy(), 1);
  const text = s.lines.join('\n');
  const [promote, rollback] = (await s.cloud.state('example-app')).deployments.slice(-2);
  assert.match(promote.annotations['workers/message'], new RegExp(`^sha:${s.head} app run:`), text);
  assert.equal(rollback.versions[0].version_id, copy.id);
  assert.equal(rollback.annotations['workers/message'], `sha:${s.first} rollback`);
  assert.equal(s.cloud.live('example-app'), copy.id);
  assert.match(text, new RegExp(`Rolled back to ${s.first.slice(0, 7)} \\(${copy.id.slice(0, 8)}\\); live probes after rollback: ok`));
  // the plan and the reread before the promote resolved the copy through one client: each version read once
  const reads = s.cloud.apiCalls.filter((c) => /^workers\/scripts\/example-app\/versions\/[^/?]+$/.test(c.path)).map((c) => c.path.split('/').pop());
  assert.deepEqual(reads.sort(), [(await s.cloud.state('example-app')).versions[0].id, copy.id].sort());
});

test('a hold skips the deployable and its dependents', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }), change: { 'app/src/a.ts': '2', 'workers/tick/src/index.ts': '2' } });
  await writeHold(s.deps.stateRoot, 't/r', 'app', { reason: 'rolled back by the owner' });
  assert.equal(await s.deploy(), 1);
  assert.match(s.lines.join('\n'), /! app: held since .*rolled back by the owner/);
  assert.deepEqual(await s.cloud.wranglerCalls(), []);
});

test('a red deploy-time check deploys nothing', async () => {
  const s = await setupDeploy({ options: { guard: 'false' }, seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }), change: { 'workers/tick/src/index.ts': '2' } });
  await addAcks(s.deps.stateRoot, 't/r', ['db/001.sql']);
  assert.equal(await s.deploy(), 1);
  assert.match(s.lines.join('\n'), /deploy-time check guard is red/);
  assert.deepEqual(await s.cloud.wranglerCalls(), []);
});

test('a dry run builds but uploads nothing', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }), change: { 'app/src/a.ts': '2' } });
  await addAcks(s.deps.stateRoot, 't/r', ['db/001.sql']);
  assert.equal(await s.deploy([], true), 0, s.lines.join('\n'));
  assert.match(s.lines.join('\n'), /would deploy/);
  assert.deepEqual(await s.cloud.wranglerCalls(), []);
});

test('an import outside paths blocks that deployable only', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }), change: { 'workers/tick/src/index.ts': "import '../../../app/src/a';\n" } });
  assert.equal(await s.deploy(), 1);
  assert.match(s.lines.join('\n'), /✗ tick: imports files outside its paths: workers\/tick\/src\/index.ts → app\/src\/a.ts/);
  assert.deepEqual(await s.cloud.wranglerCalls(), []);
});

test('an import of a file the deployable ignores, or that is docs-only, blocks it: such a change would never make it pending', async () => {
  const ignored = await setupDeploy({ options: { appIgnore: "['app/gen/**']" }, seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }),
    change: { 'app/src/a.ts': "import '../gen/g';\n", 'app/gen/g.ts': '1' } });
  assert.equal(await ignored.deploy(), 1);
  assert.match(ignored.lines.join('\n'), /✗ app: imports files outside its paths: app\/src\/a.ts → app\/gen\/g.ts/);
  assert.deepEqual(await ignored.cloud.wranglerCalls(), []);
  const docs = await setupDeploy({ options: { docsOnly: "['app/notes/**']" }, seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }),
    change: { 'app/src/a.ts': "import '../notes/n';\n", 'app/notes/n.ts': '1' } });
  assert.equal(await docs.deploy(), 1);
  assert.match(docs.lines.join('\n'), /✗ app: imports files outside its paths: app\/src\/a.ts → app\/notes\/n.ts/);
});

test('files the deployable ignores may import each other: only watched code reaching into them blocks', async () => {
  const s = await setupDeploy({ options: { appIgnore: "['app/test/**']" }, seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }),
    change: { 'app/test/a.test.ts': "import './helpers';\n", 'app/test/helpers.ts': '1' } });
  assert.equal(await s.deploy(), 0, s.lines.join('\n'));
  assert.match(s.lines.join('\n'), /✓ app: already live/);
});

test('--redeploy deploys a live deployable again; it needs names', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }) });
  await addAcks(s.deps.stateRoot, 't/r', ['db/001.sql']);
  await assert.rejects(s.deploy([], false, true), (e) => e instanceof UsageError && e.message === '--redeploy needs deployable names');
  assert.equal(await s.deploy(['tick'], false, true), 0, s.lines.join('\n'));
  assert.deepEqual((await s.cloud.wranglerCalls()).map((c) => c.cmd), ['deploy']);
});

test('an unknown deployable name is a usage error', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }) });
  await assert.rejects(s.deploy(['nope']), (e) => e instanceof UsageError && e.message === 'unknown deployable: nope (known: app, tick)');
  assert.deepEqual(await s.cloud.wranglerCalls(), []);
});

test('requires: a pending deployable of another repo stops the deploy', async () => {
  const other = await makeOrigin({ 'ship.config.mjs': `export default { repo: 't/api', checks: [{ name: 'u', paths: ['**'], steps: ['true'] }],
    deployables: [{ name: 'app', worker: 'example-api', cwd: '.', paths: ['src/**'], mode: 'direct' }],
    credentials: { file: '/unused', map: { CLOUDFLARE_API_TOKEN: 'T', CLOUDFLARE_ACCOUNT_ID: 'A' } } };\n`, 'src/x.ts': '1', 'wrangler.json': '{"name":"example-api"}' });
  const otherFirst = (await git(['rev-parse', 'HEAD'], other.work)).trim();
  await commitFiles(other.work, { 'src/x.ts': '2' }, 'api change');
  await git(['push', '--quiet', 'origin', 'main'], other.work);
  const s = await setupDeploy({
    options: { requires: "[{ repo: 't/api', deployable: 'app' }]" },
    seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first), 'example-api': at(otherFirst) }),
    change: { 'app/src/a.ts': '2' },
  });
  await addAcks(s.deps.stateRoot, 't/r', ['db/001.sql']);
  const origin = s.deps.remoteUrl();
  s.deps.remoteUrl = (repo) => (repo === 't/api' ? other.origin : origin);
  assert.equal(await s.deploy(), 1);
  assert.match(s.lines.join('\n'), /requires t\/api app: pending/);
  assert.deepEqual(await s.cloud.wranglerCalls(), []);
});

test('requires with a floor: live at or past the floor is enough, before it the deploy stops; without one, today\'s rule', async () => {
  const { s, otherFirst, otherSecond } = await requiresSetup();
  const req = { repo: 't/api', deployable: 'app' };
  const d = { ...deployDeps(), ...s.deps };
  assert.match(await requiredState({ d, req }), /^pending /, 'no floor: it must be live at its main');
  assert.equal(await requiredState({ d, req, floor: otherFirst }), 'live');
  assert.equal(await requiredState({ d, req, floor: otherSecond }), `live at ${otherFirst.slice(0, 7)}, before ${otherSecond.slice(0, 7)}`);

  assert.equal(await runDeploy({ cwd: s.work, floors: { 't/api': otherSecond }, deps: s.deps }), 1);
  assert.match(s.lines.join('\n'), /✗ requires t\/api app: live at [0-9a-f]{7}, before [0-9a-f]{7} — deploy that first/);
  assert.equal(await runDeploy({ cwd: s.work, floors: { 't/api': otherFirst }, deps: s.deps }), 0, s.lines.join('\n'));
  assert.ok(s.lines.includes(`✓ requires t/api app: live at or past ${otherFirst.slice(0, 7)}`), s.lines.join('\n'));
});

test('a floor past the live commit is met when nothing of the deployable changed in between', async () => {
  const { s, other, otherSecond } = await requiresSetup({ apiLive: (_, second) => at(second) });
  const docs = await commitFiles(other.work, { 'README.md': 'docs only' }, 'docs');
  await git(['push', '--quiet', 'origin', 'main'], other.work);
  const d = { ...deployDeps(), ...s.deps };
  const req = { repo: 't/api', deployable: 'app' };
  assert.equal(await requiredState({ d, req, floor: docs }), 'live');
  const code = await commitFiles(other.work, { 'src/x.ts': '3' }, 'api change again');
  await git(['push', '--quiet', 'origin', 'main'], other.work);
  assert.equal(await requiredState({ d, req, floor: code }), `live at ${otherSecond.slice(0, 7)}, before ${code.slice(0, 7)}`);
});

test('a floor is refused when the required deployable is held, blocked or never deployed, or the floor is not on its main', async () => {
  const req = { repo: 't/api', deployable: 'app' };
  const stateFor = async (s, floor) => requiredState({ d: { ...deployDeps(), ...s.deps }, req, floor });

  const held = await requiresSetup();
  await writeHold(held.s.deps.stateRoot, 't/api', 'app', { reason: 'rolled back by the owner' });
  assert.match(await stateFor(held.s, held.otherFirst), /^held \(.*rolled back by the owner/);

  const blocked = await requiresSetup({ apiLive: () => at('f'.repeat(40)) });
  assert.match(await stateFor(blocked.s, blocked.otherFirst), /^blocked \(live commit fffffff is not in t\/api\)/);

  const none = await requiresSetup({ apiLive: () => null });
  assert.equal(await stateFor(none.s, none.otherFirst), 'not deployed yet');

  const { s, other, otherFirst } = await requiresSetup();
  assert.equal(await stateFor(s, 'e'.repeat(40)), 'eeeeeee is not in t/api');
  await git(['checkout', '--quiet', '-b', 'side', otherFirst], other.work);
  const side = await commitFiles(other.work, { 'src/x.ts': 'side' }, 'not on main');
  await git(['push', '--quiet', 'origin', 'side:refs/heads/side'], other.work);
  assert.equal(await stateFor(s, side), `${side.slice(0, 7)} is not on the main of t/api`);
});

// The nth read of a Worker's deployments fails. For a versioned deployable the 1st is the plan and
// the 2nd the re-read just before the promote, so nothing of ours is live when it fails.
function failDeploymentsRead(s, worker, nth, error) {
  const inner = s.deps.fetch;
  let seen = 0;
  s.deps.fetch = async (url, init = {}) => {
    if ((init.method ?? 'GET') === 'GET' && url.includes(`/scripts/${worker}/deployments`) && ++seen === nth) throw error;
    return await inner(url, init);
  };
}
const bothChanged = { 'app/src/a.ts': '2', 'workers/tick/src/index.ts': '2' };

test('an exception in one deployable fails it and skips its dependents', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }), change: bothChanged });
  await addAcks(s.deps.stateRoot, 't/r', ['db/001.sql']);
  failDeploymentsRead(s, 'example-app', 2, new Error('socket hang up'));
  assert.equal(await s.deploy(), 1);
  assert.match(s.lines.join('\n'), /✗ app: ship error: socket hang up/);
  assert.match(s.lines.join('\n'), /! tick: waits for app \(failed\)/);
  assert.match(s.lines.join('\n'), /✗ ship deploy: app failed, tick skipped/);
  assert.deepEqual((await s.cloud.wranglerCalls()).map((c) => c.cmd), ['versions upload']);
});

test('a failed deployable does not stop an independent one', async () => {
  const s = await setupDeploy({
    options: { third: true },
    seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first), 'example-job': at(first) }),
    change: { ...bothChanged, 'workers/job/src/index.ts': '2' },
  });
  await addAcks(s.deps.stateRoot, 't/r', ['db/001.sql']);
  failDeploymentsRead(s, 'example-app', 2, new Error('socket hang up'));
  assert.equal(await s.deploy(), 1);
  assert.match(s.lines.join('\n'), /! tick: waits for app \(failed\)/);
  assert.match(s.lines.join('\n'), /✓ job: [0-9a-f]{8} live at /);
  assert.deepEqual((await s.cloud.wranglerCalls()).map((c) => [c.cmd, c.worker]), [['versions upload', 'example-app'], ['deploy', 'example-job']]);
});

test('an interrupt inside a deployable ends the run: not a deploy failure, nothing left behind', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }), change: bothChanged });
  await addAcks(s.deps.stateRoot, 't/r', ['db/001.sql']);
  failDeploymentsRead(s, 'example-app', 2, Object.assign(new Error('interrupted'), { aborted: true }));
  await assert.rejects(s.deploy(), (e) => e.aborted === true);
  assert.doesNotMatch(s.lines.join('\n'), /ship error|! tick/);
  assert.deepEqual((await s.cloud.wranglerCalls()).map((c) => c.cmd), ['versions upload']);
  for (const dir of ['w', 'locks', 'lanes']) assert.deepEqual(await readdir(join(s.deps.tmpRoot, dir)), [], dir);
});

test('the plan names the PRs each deployable will ship before anything is built', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }), change: { 'app/src/a.ts': '2' } });
  await addAcks(s.deps.stateRoot, 't/r', ['db/001.sql']);
  assert.equal(await s.deploy([], true), 0, s.lines.join('\n'));
  const plan = s.lines.findIndex((l) => /app: .* · ships 1 commit\(s\): #9$/.test(l));
  const firstBuildOrSetup = s.lines.findIndex((l) => /^▸ app:|setup:/.test(l));
  assert.ok(plan >= 0, s.lines.join('\n'));
  assert.ok(firstBuildOrSetup === -1 || plan < firstBuildOrSetup, s.lines.join('\n'));
});

test('a dry run ends by saying nothing was uploaded', async () => {
  const s = await setupDeploy({ seed: ({ first }) => ({ 'example-app': at(first), 'example-tick': at(first) }), change: { 'app/src/a.ts': '2' } });
  await addAcks(s.deps.stateRoot, 't/r', ['db/001.sql']);
  assert.equal(await s.deploy([], true), 0, s.lines.join('\n'));
  assert.equal(s.lines.at(-1), '✓ ship deploy --dry-run: every pending deployable built and passed its checks; nothing was uploaded');
});

test('a dry run with nothing pending still says everything is live', async () => {
  const s = await setupDeploy({ seed: ({ head }) => ({ 'example-app': at(head), 'example-tick': at(head) }) });
  assert.equal(await s.deploy([], true), 0, s.lines.join('\n'));
  assert.equal(s.lines.at(-1), '✓ ship deploy: everything selected is live');
});
