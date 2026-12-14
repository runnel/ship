import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { mkdir, readdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCheck, checkOnce, readResult, writeResult, recheckScope } from '../lib/check.mjs';
import { validateConfig } from '../lib/config.mjs';
import { setupCheck as setup, CONFIG, git, tempDir, commitFiles, fakeGh, statusesOf, prepareCheck, makeOrigin } from './helpers.mjs';

test('a green check of the PR merged with main', async () => {
  const s = await setup();
  assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 0);
  const st = await s.statuses();
  assert.equal(st[0].state, 'pending');
  assert.equal(st.at(-1).state, 'success');
  assert.match(st.at(-1).description, /^unit · vs main@[0-9a-f]{7} · \d+s$/);
});

test('a docs-only diff passes without running steps', async () => {
  const s = await setup({ featFiles: { 'README.md': 'r\n' }, steps: ['exit 9'] });
  assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 0);
  assert.match((await s.statuses()).at(-1).description, /^docs-only · vs main@/);
});

test('a failing step posts failure and prints the tail', async () => {
  const s = await setup({ steps: ['echo boom; exit 3'] });
  assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 1);
  const last = (await s.statuses()).at(-1);
  assert.equal(last.state, 'failure');
  assert.match(last.description, /^unit: echo boom; exit 3 failed · vs main@/);
  assert.ok(s.lines.some((l) => l.includes('boom')));
});

test('a merge conflict with main posts failure', async () => {
  const s = await setup({ featFiles: { 'a.txt': 'feature\n' }, mainFiles: { 'a.txt': 'main\n' } });
  assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 1);
  assert.match((await s.statuses()).at(-1).description, /^merge conflict with main@/);
});

test('fork PRs and PRs into another base are refused without a status', async () => {
  const fork = await setup({ prOverrides: { isCrossRepository: true } });
  assert.equal(await runCheck({ cwd: fork.work, deps: fork.deps }), 2);
  assert.equal((await fork.statuses()).length, 0);
  const other = await setup({ prOverrides: { baseRefName: 'release' } });
  assert.equal(await runCheck({ cwd: other.work, deps: other.deps }), 2);
  assert.equal((await other.statuses()).length, 0);
});

test('a detached HEAD asks for --pr', async () => {
  const s = await setup();
  await git(['checkout', '--quiet', '--detach'], s.work);
  assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 2);
  assert.ok(s.lines.some((l) => l.includes('--pr')));
});

test('two checks of the same SHA at once run it only once', { timeout: 60_000 }, async () => {
  // Gated, not timed: the step runs until the second check has announced that it is waiting.
  const marker = join(await tempDir(), 'second-is-waiting');
  const s = await setup({ steps: [`for i in $(seq 1 400); do test -f ${marker} && exit 0; sleep 0.05; done; exit 1`] });
  const deps = { ...s.deps, out: (l) => { s.lines.push(l); if (l.includes('already running')) writeFileSync(marker, ''); } };
  const codes = await Promise.all([runCheck({ cwd: s.work, deps }), runCheck({ cwd: s.work, deps })]);
  assert.deepEqual(codes, [0, 0]);
  assert.equal((await s.statuses()).filter((x) => x.state === 'success').length, 1);
});

test('a later check of the same commits runs again (a red result may have been flaky)', async () => {
  const s = await setup({ steps: ['exit 3'] });
  assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 1);
  assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 1);
  assert.equal((await s.statuses()).filter((x) => x.state === 'failure').length, 2);
});

test('a step that outlives its timeout fails the check', async () => {
  const s = await setup({ steps: ['sleep 30'], checkExtra: { timeoutMin: 0.005 } });
  assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 1);
  assert.match((await s.statuses()).at(-1).description, /^unit: sleep 30 failed/);
});

test('per-step env reaches only that step', async () => {
  const s = await setup({ steps: ['test -z "$ONLY_B"', { run: 'test "$ONLY_B" = yes', env: { ONLY_B: 'yes' } }] });
  assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 0);
});

test('the config comes from main, not from the PR', async () => {
  // The PR rewrites the config to a no-op; the check must still run main's failing step.
  const s = await setup({
    steps: ['exit 4'],
    featFiles: { 'src/x.ts': 'x\n', 'ship.config.mjs': CONFIG(['true']) },
  });
  assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 1);
});

test('a repository whose main has no config yet is checked with the PR\'s own, and says so', async () => {
  const s = await setup({ mainConfig: false, steps: ['exit 5'], featFiles: { 'src/x.ts': 'x\n', 'ship.config.mjs': CONFIG(['exit 5']) } });
  assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 1);
  assert.match((await s.statuses()).at(-1).description, /^unit: exit 5 failed/);
  assert.ok(s.lines.some((l) => l.includes('has no ship.config.mjs') && l.includes('PR')), s.lines.join('\n'));
});

test('a repository with no config anywhere is an error, not a pass', async () => {
  const s = await setup({ mainConfig: false });
  assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 1);
  const last = (await s.statuses()).at(-1);
  assert.equal(last.state, 'error');
  assert.match(last.description, /no ship\.config\.mjs/);
});

test('a status description never carries a local path', async () => {
  // The config function quotes the worktree path it is given, as many real error messages do.
  const s = await setup({ configText: "export default ({ root }) => { throw new Error('cannot read ' + root); };\n" });
  assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 1);
  const last = (await s.statuses()).at(-1);
  assert.equal(last.state, 'error');
  assert.ok(last.description.startsWith('config: cannot read $SHIP_TMP/w/'), last.description);
  assert.ok(!last.description.includes(s.deps.tmpRoot), last.description);
});

test('a temp root that is a symlink is refused before anything is written', async () => {
  const s = await setup();
  await mkdir(join(s.root, 'elsewhere'));
  await symlink(join(s.root, 'elsewhere'), join(s.root, 'linked-tmp'));
  await assert.rejects(() => runCheck({ cwd: s.work, deps: { ...s.deps, tmpRoot: join(s.root, 'linked-tmp') } }), /not a plain directory/);
  assert.equal((await s.statuses()).length, 0);
});

test('steps see a minimal environment: no secrets from the caller, but CI and the changed files', async () => {
  const saved = process.env.SHIP_TEST_SECRET;
  process.env.SHIP_TEST_SECRET = 'hunter2';
  try {
    const s = await setup({ steps: ['test -z "$SHIP_TEST_SECRET"', 'test "$CI" = true', 'echo "$SHIP_CHANGED_FILES" | grep -qx src/x.ts'] });
    assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 0);
  } finally {
    if (saved === undefined) delete process.env.SHIP_TEST_SECRET;
    else process.env.SHIP_TEST_SECRET = saved;
  }
});

test('a PR that is not open is refused without a status', async () => {
  const s = await setup({ prOverrides: { state: 'MERGED' } });
  assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 2);
  assert.equal((await s.statuses()).length, 0);
  assert.ok(s.lines.some((l) => l.includes('merged')), s.lines.join('\n'));
});

test('after a green and after a red check no worktree or lock directory is left behind', async () => {
  for (const steps of [['true'], ['exit 3']]) {
    const s = await setup({ steps });
    await runCheck({ cwd: s.work, deps: s.deps });
    assert.deepEqual(await readdir(join(s.deps.tmpRoot, 'w')), []);
    assert.deepEqual(await readdir(join(s.deps.tmpRoot, 'lanes')), []);
    assert.deepEqual(await readdir(join(s.deps.tmpRoot, 'locks')), []);
    const checks = await readdir(join(s.deps.tmpRoot, 'checks'));
    assert.ok(checks.length > 0 && checks.every((n) => n.endsWith('.json')), checks.join(','));
  }
});

test('a config that fails to import does not post the system temp path', async () => {
  const s = await setup({ configText: "import './nope.mjs';\nexport default {};\n" });
  assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 1);
  const last = (await s.statuses()).at(-1);
  assert.equal(last.state, 'error');
  assert.ok(last.description.startsWith('config: Cannot find module'), last.description);
  assert.ok(!last.description.includes(tmpdir()), last.description);
  assert.ok(last.description.includes('$TMPDIR/'), last.description);
});

test('a deployable importing a file outside its paths fails the check', async () => {
  const configText = `export default { repo: 't/r', docsOnly: ['*.md'], checks: [{ name: 'unit', paths: ['src/**', 'lib/**'], steps: ['true'] }],
    deployables: [{ name: 'w', worker: 'example-w', cwd: 'src', paths: ['src/**'], mode: 'direct' }],
    credentials: { file: '/unused', map: { CLOUDFLARE_API_TOKEN: 'T', CLOUDFLARE_ACCOUNT_ID: 'A' } } };\n`;
  const s = await setup({ configText, featFiles: { 'src/x.ts': "import '../lib/y';\n", 'lib/y.ts': '' } });
  assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 1);
  assert.match((await s.statuses()).at(-1).description, /deployable w imports lib\/y.ts/);
});

// One direct deployable `w` in src/; `paths` and `extra` (more deployable keys) vary.
const importConfig = (paths, { extra = '', docsOnly = "['*.md']" } = {}) => `export default { repo: 't/r', docsOnly: ${docsOnly},
  checks: [{ name: 'unit', paths: ['src/**', 'lib/**', 'docs/**'], steps: ['true'] }],
  deployables: [{ name: 'w', worker: 'example-w', cwd: 'src', paths: ${JSON.stringify(paths)}, mode: 'direct'${extra} }],
  credentials: { file: '/unused', map: { CLOUDFLARE_API_TOKEN: 'T', CLOUDFLARE_ACCOUNT_ID: 'A' } } };\n`;
const MAIN_VIOLATES = { 'src/x.ts': "import '../lib/y';\n", 'lib/y.ts': '' };
const lastStatus = async (s) => (await s.statuses()).at(-1);

test('the import check also treats an ignored or docs-only import as outside', async () => {
  const ignored = await setup({ configText: importConfig(['src/**'], { extra: ", ignore: ['src/gen/**']" }), featFiles: { 'src/x.ts': "import './gen/z';\n", 'src/gen/z.ts': '' } });
  assert.equal(await runCheck({ cwd: ignored.work, deps: ignored.deps }), 1);
  assert.match((await lastStatus(ignored)).description, /deployable w imports src\/gen\/z.ts \(from src\/x.ts\)/);
  const docs = await setup({ configText: importConfig(['src/**', 'docs/**'], { docsOnly: "['docs/**']" }), featFiles: { 'src/x.ts': "import '../docs/y';\n", 'docs/y.ts': '' } });
  assert.equal(await runCheck({ cwd: docs.work, deps: docs.deps }), 1);
  assert.match((await lastStatus(docs)).description, /deployable w imports docs\/y.ts \(from src\/x.ts\)/);
});

test('an ignored test that imports its own helper passes the import check', async () => {
  const s = await setup({ configText: importConfig(['src/**'], { extra: ", ignore: ['src/test/**']" }), featFiles: { 'src/test/a.test.ts': "import './helpers';\n", 'src/test/helpers.ts': '' } });
  assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 0, s.lines.join('\n'));
});

test('a violation that is already on main does not fail the pull request that widens the paths', async () => {
  const s = await setup({ configText: importConfig(['src/**']), mainFiles: MAIN_VIOLATES, featFiles: { 'ship.config.mjs': importConfig(['src/**', 'lib/**']) } });
  assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 0, s.lines.join('\n'));
  assert.equal((await lastStatus(s)).state, 'success');
});

test('a pull request that leaves the paths alone still fails on the violation on main', async () => {
  const s = await setup({ configText: importConfig(['src/**']), mainFiles: MAIN_VIOLATES, featFiles: { 'docs/notes.txt': 'n\n' } });
  assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 1);
  assert.match((await lastStatus(s)).description, /deployable w imports lib\/y.ts \(from src\/x.ts\)/);
});

test('widening the paths for one import does not excuse a new violation', async () => {
  const s = await setup({ configText: importConfig(['src/**']), mainFiles: MAIN_VIOLATES,
    featFiles: { 'ship.config.mjs': importConfig(['src/**', 'lib/y.ts']), 'src/z.ts': "import '../lib/w';\n", 'lib/w.ts': '' } });
  assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 1);
  assert.match((await lastStatus(s)).description, /deployable w imports lib\/w.ts \(from src\/z.ts\)/);
  assert.doesNotMatch((await lastStatus(s)).description, /lib\/y.ts/);
});

test('a config in the pull request that cannot be loaded leaves main\'s verdict as it is', async () => {
  const s = await setup({ configText: importConfig(['src/**']), mainFiles: MAIN_VIOLATES, featFiles: { 'ship.config.mjs': 'export default {\n' } });
  assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 1);
  assert.match((await lastStatus(s)).description, /deployable w imports lib\/y.ts/);
});

test('the pull request\'s own config runs outside ship\'s process and without its environment', async () => {
  process.env.SHIP_TEST_CALLER_SECRET = 'must-not-leak';
  try {
    // It widens the paths only when it cannot see the caller's variable, and marks the process it runs in.
    const widening = importConfig(['src/**', 'lib/**']).replace('export default', "globalThis.__shipPullRequestConfigRan = true;\nconst paths = process.env.SHIP_TEST_CALLER_SECRET ? ['src/**'] : ['src/**', 'lib/**'];\nexport default")
      .replace('paths: ["src/**","lib/**"]', 'paths');
    const s = await setup({ configText: importConfig(['src/**']), mainFiles: MAIN_VIOLATES, featFiles: { 'ship.config.mjs': widening } });
    assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 0, s.lines.join('\n'));
    assert.equal(globalThis.__shipPullRequestConfigRan, undefined);
  } finally {
    delete process.env.SHIP_TEST_CALLER_SECRET;
  }
});

test('a pull request config that ignores SIGTERM cannot hang the check: it is killed and main\'s verdict stands', { timeout: 60_000 }, async () => {
  // A busy loop with a SIGTERM handler installed: the signal is never acted on, only SIGKILL ends it.
  const hostile = "process.on('SIGTERM', () => {});\nfor (;;) {}\nexport default {};\n";
  const s = await setup({ configText: importConfig(['src/**']), mainFiles: MAIN_VIOLATES, featFiles: { 'ship.config.mjs': hostile } });
  const started = Date.now();
  assert.equal(await runCheck({ cwd: s.work, deps: { ...s.deps, treeConfigTimeoutMs: 1500 } }), 1);
  assert.ok(Date.now() - started < 30_000, `took ${Date.now() - started} ms`);
  assert.match((await lastStatus(s)).description, /deployable w imports lib\/y.ts/);
});

// The work clone's `origin` remote is a GitHub URL; push to the bare repo the fixture serves instead.
async function pushSecondFeatCommit(s) {
  const old = (await git(['rev-parse', 'feat'], s.work)).trim();
  const tip = await commitFiles(s.work, { 'src/y.ts': 'y\n' }, 'second commit');
  await git(['push', '--quiet', s.origin, 'feat'], s.work);
  return { old, tip };
}

const PR = (head) => ({ number: 7, headRefOid: head, headRefName: 'feat', baseRefName: 'main', isCrossRepository: false, state: 'OPEN' });

test('a head GitHub has not caught up with yet is waited for, then checked', async () => {
  const s = await setup();
  const { old, tip } = await pushSecondFeatCommit(s);
  const g = await fakeGh(await tempDir(), { pr: PR(old), prSequence: [{ headRefOid: old }, { headRefOid: old }, { headRefOid: tip }] });
  const code = await runCheck({ cwd: s.work, pr: '7', deps: { ...s.deps, gh: g.gh, headPollMs: 1, headWaitMs: 5_000, sleep: async () => {} } });
  assert.equal(code, 0, s.lines.join('\n'));
  assert.match(s.lines.join('\n'), /GitHub still shows .* as the head of #7; the branch is at .* waiting for GitHub/);
  const posted = statusesOf(await g.calls());
  assert.ok(posted.length > 0);
  assert.ok(posted.every((x) => x.sha === tip), JSON.stringify(posted));
});

test('a head GitHub never catches up with is not checked and gets no status', async () => {
  const s = await setup();
  const { old } = await pushSecondFeatCommit(s);
  const g = await fakeGh(await tempDir(), { pr: PR(old) });
  const code = await runCheck({ cwd: s.work, pr: '7', deps: { ...s.deps, gh: g.gh, headPollMs: 1, headWaitMs: 20, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) } });
  assert.equal(code, 1);
  assert.match(s.lines.join('\n'), /✗ local-ci not run: GitHub still shows .* run ship check again in a minute/);
  assert.deepEqual(statusesOf(await g.calls()), []);
});

const MIGRATIONS = "export default { repo: 't/r', docsOnly: ['*.md'], migrations: { paths: ['db/*.sql'] }, checks: [{ name: 'unit', paths: ['src/**'], steps: ['test -f src/x.ts'] }] };\n";

test('another open PR adding the same migration prefix is a warning, not a failure', async () => {
  const s = await setup({
    configText: MIGRATIONS, featFiles: { 'src/x.ts': 'x\n', 'db/002_feature.sql': '' },
    ghOptions: { openPrs: [{ number: 7, files: [{ path: 'db/002_feature.sql' }] }, { number: 8, files: [{ path: 'db/002_other.sql' }, { path: 'README.md' }] }] },
  });
  assert.equal(await runCheck({ cwd: s.work, pr: '7', deps: s.deps }), 0, s.lines.join('\n'));
  assert.match(s.lines.join('\n'), /! migration prefix 002 is also added by open PR #8 \(db\/002_other\.sql\) — whichever merges second must renumber/);
  const final = (await s.statuses()).at(-1);
  assert.equal(final.state, 'success');
  assert.match(final.description, /migration 002 also in #8/);
});

test('no migration added: open PRs are not listed', async () => {
  const s = await setup({ configText: MIGRATIONS, ghOptions: { openPrs: [{ number: 8, files: [{ path: 'db/002_other.sql' }] }] } });
  assert.equal(await runCheck({ cwd: s.work, pr: '7', deps: s.deps }), 0);
  assert.ok(!(await s.calls()).some((a) => a[0] === 'pr' && a[1] === 'list'));
});

test('listing open PRs failing does not fail the check', async () => {
  const s = await setup({ configText: MIGRATIONS, featFiles: { 'src/x.ts': 'x\n', 'db/002_feature.sql': '' }, ghOptions: { prListFail: true } });
  assert.equal(await runCheck({ cwd: s.work, pr: '7', deps: s.deps }), 0);
  assert.match(s.lines.join('\n'), /! could not compare migration prefixes with open PRs \(HTTP 502: Bad Gateway\)/);
});

test('a heavy check on battery power warns and goes on; a light or docs-only one does not even ask', async () => {
  const asked = [];
  const onBattery = async () => { asked.push(1); return true; };
  const warned = (s) => s.lines.some((l) => /^! on battery power: heavy checks time out more often/.test(l));

  const heavy = await setup({ checkExtra: { lane: 'heavy' } });
  assert.equal(await runCheck({ cwd: heavy.work, deps: { ...heavy.deps, onBattery } }), 0);
  assert.ok(warned(heavy), heavy.lines.join('\n'));
  assert.equal((await heavy.statuses()).at(-1).state, 'success');

  const light = await setup();
  assert.equal(await runCheck({ cwd: light.work, deps: { ...light.deps, onBattery } }), 0);
  const docs = await setup({ featFiles: { 'README.md': 'r\n' } });
  assert.equal(await runCheck({ cwd: docs.work, deps: { ...docs.deps, onBattery } }), 0);
  assert.ok(!warned(light) && !warned(docs));
  assert.equal(asked.length, 1);

  const plugged = await setup({ checkExtra: { lane: 'heavy' } });
  assert.equal(await runCheck({ cwd: plugged.work, deps: { ...plugged.deps, onBattery: async () => false } }), 0);
  assert.ok(!warned(plugged));
});

test('checkOnce marks a merge conflict as one; a result is written for reuse unless the check was stopped', async () => {
  const s = await setup({ featFiles: { 'a.txt': 'feature\n' }, mainFiles: { 'a.txt': 'main\n' } });
  const p = await prepareCheck(s);
  const result = await checkOnce({ ...p, land: true });
  assert.equal(result.state, 'failure');
  assert.equal(result.conflict, true);
  await writeResult(p.d, 't/r', p.info.headSha, result, p.mainSha);
  const back = await readResult(p.d, 't/r', p.info.headSha, p.mainSha);
  assert.equal(back.mainSha, p.mainSha);
  assert.equal(back.description, result.description);
  assert.ok(back.at > 0);
  await writeResult(p.d, 't/r', 'b'.repeat(40), { state: 'stopped', description: 'x', exitCode: 2 }, p.mainSha);
  assert.equal(await readResult(p.d, 't/r', 'b'.repeat(40), p.mainSha), null, 'a stopped check leaves nothing to reuse');
});

test('the result cache is keyed by head and main: two mains of one head keep their own result', async () => {
  const s = await setup();
  const p = await prepareCheck(s);
  const other = 'e'.repeat(40);
  await writeResult(p.d, 't/r', p.info.headSha, { state: 'failure', description: 'red vs old', exitCode: 1 }, other);
  await writeResult(p.d, 't/r', p.info.headSha, { state: 'success', description: 'green vs new', exitCode: 0 }, p.mainSha);
  assert.equal((await readResult(p.d, 't/r', p.info.headSha, other)).description, 'red vs old');
  assert.equal((await readResult(p.d, 't/r', p.info.headSha, p.mainSha)).description, 'green vs new');
  assert.equal(await readResult(p.d, 't/r', p.info.headSha, 'f'.repeat(40)), null, 'no result against a main never checked');
});

test('readResult gives null for a torn or malformed file, not a rejection', async () => {
  const s = await setup();
  const p = await prepareCheck(s);
  const dir = join(p.d.tmpRoot, 'checks');
  await mkdir(dir, { recursive: true });
  for (const [sha, text] of [['c', '{ "state": "succ'], ['d', ''], ['e', 'null']]) {
    await writeFile(join(dir, `t__r__${sha.repeat(40)}__${p.mainSha}.json`), text);
    assert.equal(await readResult(p.d, 't/r', sha.repeat(40), p.mainSha), null, JSON.stringify(text));
  }
});

test('a verdict that could not be posted is an error, not a merge conflict', async () => {
  const s = await setup({ featFiles: { 'a.txt': 'feature\n' }, mainFiles: { 'a.txt': 'main\n' }, ghOptions: { apiFail: { match: 'state=failure' } } });
  const p = await prepareCheck(s);
  const result = await checkOnce({ ...p, d: { ...p.d, verdictRetryMs: 5 }, land: true });
  assert.equal(result.state, 'error', s.lines.join('\n'));
  assert.equal('conflict' in result, false);
});

test('checkOnce returns an error, not a rejection, when the first (queued) status cannot be posted', async () => {
  const s = await setup({ ghOptions: { apiFail: { match: 'state=pending' } } });
  const p = await prepareCheck(s);
  const result = await checkOnce({ ...p, land: true });
  assert.deepEqual(result, { state: 'error', description: 'the queued status could not be posted', exitCode: 1 });
  assert.match(s.lines.join('\n'), /✗ local-ci not started: GitHub did not take the queued status/);
});

test('a direct ship check whose queued status cannot be posted exits 1 with one line saying so', async () => {
  const s = await setup({ ghOptions: { apiFail: { match: 'state=pending' } } });
  assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 1, s.lines.join('\n'));
  assert.match(s.lines.join('\n'), /✗ local-ci not started: GitHub did not take the queued status/);
});

test('land mode names ship land in the advice of a post that failed or a head that moved; a direct check keeps ship check', async () => {
  const queued = await setup({ ghOptions: { apiFail: { match: 'state=pending' } } });
  const q = await prepareCheck(queued);
  await checkOnce({ ...q, land: true });
  assert.ok(queued.lines.includes('✗ local-ci not started: GitHub did not take the queued status (fake gh: forced failure); run ship land --pr 7'), queued.lines.join('\n'));
  const direct = await setup({ ghOptions: { apiFail: { match: 'state=pending' } } });
  await runCheck({ cwd: direct.work, deps: direct.deps });
  assert.ok(direct.lines.includes('✗ local-ci not started: GitHub did not take the queued status (fake gh: forced failure); run ship check again'), direct.lines.join('\n'));

  const verdict = await setup({ ghOptions: { apiFail: { match: 'state=success' } } });
  const v = await prepareCheck(verdict);
  await checkOnce({ ...v, d: { ...v.d, verdictRetryMs: 5 }, land: true });
  assert.ok(verdict.lines.some((l) => l.endsWith('; run ship land --pr 7') && l.includes('did not take the status')), verdict.lines.join('\n'));

  // the step runs in <root>/tmp/w/<tree>: the PR moves while the check runs
  const moveHead = `printf '{"headRefOid":"${'d'.repeat(40)}"}' > ../../../pr-live.json`;
  const landed = await setup({ steps: ['test -f src/x.ts', moveHead] });
  const l = await prepareCheck(landed);
  await checkOnce({ ...l, land: true });
  assert.ok(landed.lines.includes('! the PR head moved to ddddddd during the check — run ship land --pr 7 for it'), landed.lines.join('\n'));
  const plain = await setup({ steps: ['test -f src/x.ts', moveHead] });
  const pl = await prepareCheck(plain);
  await checkOnce(pl);
  assert.ok(plain.lines.includes('! the PR head moved to ddddddd during the check — run ship check again for it'), plain.lines.join('\n'));
});

test('recheckScope: a short re-check only when main moved past the green main without touching the PR, recheckOnMainChange or the gate', async () => {
  const { work } = await makeOrigin({ 'a.txt': 'a\n', 'src/x.ts': 'x\n' });
  const mirror = join(work, '.git');
  const config = validateConfig({
    repo: 't/r', recheckOnMainChange: ['db/**'],
    checks: [{ name: 'static', landRecheckOnly: true, steps: ['true'] }, { name: 'unit', paths: ['src/**'], steps: ['true'] }],
    land: { recheckGroups: ['static'] },
  });
  const m0 = (await git(['rev-parse', 'HEAD'], work)).trim();
  const scope = (mainSha, extra = {}) => recheckScope({ mirror, config, main: 'main', base: m0, mainSha, prFiles: ['src/x.ts'], ...extra });
  const unrelated = await commitFiles(work, { 'other/y.ts': 'y\n' }, 'unrelated');
  assert.deepEqual(await scope(unrelated), { groups: ['static'] }, 'a file the PR does not change');
  assert.deepEqual(await recheckScope({ mirror, config: validateConfig({ ...config, land: {} }), main: 'main', base: m0, mainSha: unrelated, prFiles: [] }), { full: null });
  const shared = await commitFiles(work, { 'src/x.ts': 'x2\n' }, 'shared');
  assert.match((await scope(shared)).full, /main changed src\/x\.ts since main@[0-9a-f]{7}, which the PR changes too/);
  const stale = await commitFiles(work, { 'db/1.sql': 's\n' }, 'db');
  assert.match((await scope(stale, { base: shared })).full, /main gained db\/1\.sql .* in recheckOnMainChange/);
  const gate = await commitFiles(work, { 'ship.config.mjs': 'export default {};\n', '.github/w.yml': 'w\n' }, 'gate');
  assert.match((await scope(gate, { base: stale })).full, /main changed \.github\/w\.yml, ship\.config\.mjs since .*, which defines the checks/);
  await git(['checkout', '--quiet', '-b', 'side', m0], work);
  const side = await commitFiles(work, { 'z.txt': 'z\n' }, 'side');
  assert.match((await scope(side, { base: unrelated })).full, /main no longer contains main@[0-9a-f]{7}, the main it was green against/);
  assert.match((await scope(side, { base: 'f'.repeat(40) })).full, /^could not compare main@fffffff with main@[0-9a-f]{7} \(/, 'a git error is a full check, not an error');
});
