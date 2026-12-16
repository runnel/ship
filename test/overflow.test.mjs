import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runCheck as realRunCheck, checkOnce, writeResult } from '../lib/check.mjs';
import { capture } from '../lib/proc.mjs';
import { acquire, ownerInfo, tryLock } from '../lib/lock.mjs';
import { minutesUsed, daysLeftInMonth, reserveVerdict, recentRuns, overflowGate, PENDING_WINDOW_MS } from '../lib/overflow.mjs';
import { runGroupsHere } from '../lib/run-groups.mjs';
import { validateConfig, ConfigError } from '../lib/config.mjs';
import { LANE_PRIORITY, checkKey } from '../lib/shared.mjs';
import { atTestEnd, prepareCheck, commitFiles, fakeGh, git, killQuietly, longLine, makeOrigin, setupCheck, spawnCheckLeader, stopBackground, tempDir, tracked, waitUntil } from './helpers.mjs';

// However a test ends, the lane it held and the check it started end with it.
afterEach(stopBackground, { timeout: 30_000 });
const runCheck = tracked(realRunCheck);

const actionsRow = (quantity, sku = 'Actions Linux') => ({ product: 'actions', unitType: 'Minutes', sku, quantity, repositoryName: 'r' });
const USAGE = (quantity) => ({ usageItems: [actionsRow(quantity)] });
const LOTS_LEFT = USAGE(100); // whatever the date, far above the reserve of the config below
const AT_THE_RESERVE = USAGE(2900);

const OVERFLOW = { workflow: 'ship-check.yml', includedMinutes: 3000, reservePerDay: 60, reserveFloor: 300, minAhead: 1, maxRunning: 1 };
const configText = (steps, overflow = OVERFLOW, check = {}) => `export default { repo: 't/r', docsOnly: ['*.md'], checks: [${JSON.stringify({ name: 'unit', lane: 'heavy', paths: ['src/**'], steps, ...check })}]${overflow ? `, overflow: ${JSON.stringify(overflow)}` : ''} };\n`;

const setup = ({ steps = ['true'], overflow = OVERFLOW, check = {}, github = { usage: LOTS_LEFT }, ...rest } = {}) =>
  setupCheck({ configText: configText(steps, overflow, check), ghOptions: { github }, ...rest });

const dispatches = async (s) => (await s.calls()).filter((c) => c[0] === 'api' && c[3]?.endsWith('/dispatches'));
const billingReads = async (s) => (await s.calls()).filter((c) => c[0] === 'api' && c[1]?.includes('/billing/'));
const cancels = async (s) => (await s.calls()).filter((c) => c[0] === 'api' && c[3]?.endsWith('/cancel'));
const says = (s, re) => s.lines.some((l) => re.test(l));
// The pull request a setup's fake answers with, for a fake that behaves differently on top of it.
const readPr = async (s) => JSON.parse(await capture(s.gh, ['pr', 'view', '7']));
const ledgerLines = async (s) => (await readFile(join(s.deps.overflowRoot, 'runs.jsonl'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
// Held by this live process, a place that was not given back cannot be taken.
const assertPlaceFree = async (s, n = 0) => {
  const free = await tryLock(join(s.deps.tmpRoot, 'lanes', `github-${n}`), await ownerInfo());
  assert.ok(free, 'the place is free again');
  await free();
};

// --- the arithmetic that keeps the minutes from running out -------------------------------------

test('minutesUsed adds up Actions minutes, weighs dearer runners, and counts an unknown kind high', () => {
  assert.equal(minutesUsed({ usageItems: [actionsRow(10), actionsRow(5), { product: 'actions', unitType: 'GigabyteHours', sku: 'Actions storage', quantity: 99 }, { product: 'copilot', unitType: 'Minutes', quantity: 99 }] }), 15);
  assert.equal(minutesUsed({ usageItems: [actionsRow(1, 'Actions Windows'), actionsRow(1, 'Actions macOS')] }), 12);
  assert.equal(minutesUsed({ usageItems: [actionsRow(1, 'Actions Linux 4-core')] }), 10);
  assert.equal(minutesUsed({ usageItems: [actionsRow(1, 'Actions macOS 3-core'), actionsRow(1, 'Actions Windows 8-core')] }), 12, 'a kind is known by how its name begins');
});

test('minutesUsed weighs a row by its price against the standard Linux runner\'s, when the report gives both', () => {
  const priced = (quantity, sku, pricePerUnit) => ({ ...actionsRow(quantity, sku), pricePerUnit });
  // A month as the report gives it: what the plan's money covers, in Linux minutes, is gross / 0.006.
  const month = [priced(945, 'Actions Linux', 0.006), priced(25, 'Actions Windows', 0.01), priced(50, 'Actions macOS 3-core', 0.062)];
  assert.equal(Math.round(minutesUsed({ usageItems: month })), Math.round((945 * 0.006 + 25 * 0.01 + 50 * 0.062) / 0.006));
  assert.equal(minutesUsed({ usageItems: [priced(10, 'Actions Linux', 0.006), priced(3, 'Actions Linux 4-core', 0.012)] }), 16, 'a dearer Linux runner too');
  // Without the Linux price to weigh against, or a row without a price, the name decides.
  assert.equal(minutesUsed({ usageItems: [priced(1, 'Actions macOS 3-core', 0.062)] }), 10);
  assert.equal(minutesUsed({ usageItems: [priced(1, 'Actions Linux', 0.006), actionsRow(1, 'Actions macOS 3-core')] }), 11);
  assert.equal(minutesUsed({ usageItems: [priced(1, 'Actions Linux', 0), priced(1, 'Actions Windows', 0.01)] }), 3, 'a price of nothing is no price');
});

test('minutesUsed refuses a report that does not say, rather than reading it as nothing used', () => {
  for (const report of [null, {}, { usageItems: 'x' }, { usageItems: [] }, { usageItems: [{ product: 'actions', unitType: 'GigabyteHours', quantity: 1 }] }, { usageItems: [{ product: 'actions', unitType: 'Minutes', sku: 'Actions Linux' }] }, { usageItems: [actionsRow(-1)] }]) {
    assert.throws(() => minutesUsed(report), undefined, JSON.stringify(report));
  }
});

test('daysLeftInMonth counts today, by the UTC month', () => {
  assert.equal(daysLeftInMonth(new Date('2026-11-01T16:00:00Z')), 30);
  assert.equal(daysLeftInMonth(new Date('2026-11-30T23:59:00Z')), 1);
  assert.equal(daysLeftInMonth(new Date('2026-12-01T00:00:00Z')), 31);
  assert.equal(daysLeftInMonth(new Date('2026-10-31T22:30:00Z')), 1, 'already November in Tallinn, still October for GitHub');
});

test('reserveVerdict: one run may bring the minutes down to the reserve, and not one minute below', () => {
  const overflow = { includedMinutes: 3000, reservePerDay: 60, reserveFloor: 300, runMinutes: 20 };
  const now = new Date('2026-11-21T12:00:00Z'); // 10 days left: 900 kept
  assert.deepEqual(reserveVerdict({ used: 2080, pendingRuns: 0, overflow, now }), { ok: true, left: 900, reserve: 900 });
  assert.equal(reserveVerdict({ used: 2081, pendingRuns: 0, overflow, now }).ok, false);
  assert.equal(reserveVerdict({ used: 2060, pendingRuns: 1, overflow, now }).ok, true, 'a run the report does not show yet counts');
  assert.equal(reserveVerdict({ used: 2061, pendingRuns: 1, overflow, now }).ok, false);
});

test('recentRuns counts the runs inside the window; no file is none; a broken line refuses', async () => {
  const dir = await tempDir();
  const file = join(dir, 'runs.jsonl');
  const now = Date.parse('2026-11-21T12:00:00Z');
  assert.equal(await recentRuns(file, now, PENDING_WINDOW_MS), 0);
  await writeFile(file, `${JSON.stringify({ at: now - PENDING_WINDOW_MS - 1 })}\n${JSON.stringify({ at: now - PENDING_WINDOW_MS })}\n${JSON.stringify({ at: now })}\n`);
  assert.equal(await recentRuns(file, now, PENDING_WINDOW_MS), 2);
  await writeFile(file, '{"at":');
  await assert.rejects(recentRuns(file, now, PENDING_WINDOW_MS));
  await writeFile(file, '{"pr":1}\n');
  await assert.rejects(recentRuns(file, now, PENDING_WINDOW_MS));
});

// --- when a check goes ---------------------------------------------------------------------------

test('a long line: the check runs on GitHub, ship posts the green, nothing runs here', { timeout: 60_000 }, async () => {
  const s = await setup({ steps: ['exit 9'] }); // would be red here
  const line = await longLine(s);
  try {
    assert.equal(await runCheck({ cwd: s.work, deps: s.deps }), 0);
  } finally {
    await line.free();
  }
  const [call] = await dispatches(s);
  const field = (name) => call.find((x) => x.startsWith(`${name}=`))?.split('=')[1];
  assert.equal(field('ref'), 'main', 'always the workflow on main, never the copy on the pull request\'s branch');
  assert.equal(field('inputs[head_sha]').length, 40);
  assert.equal(field('inputs[main_sha]').length, 40);
  assert.equal(field('inputs[tree_sha]'), (await git(['merge-tree', '--write-tree', 'feat', 'main'], s.work)).trim(), 'the tree of the head merged with main');
  assert.equal(field('inputs[groups]'), 'unit');
  assert.equal(field('inputs[ship_sha]'), 'c'.repeat(40));
  const st = await s.statuses();
  assert.ok(st.some((x) => x.state === 'pending' && /on GitHub/.test(x.description)));
  const last = st.at(-1);
  assert.equal(last.state, 'success');
  assert.match(last.description, /^unit · vs main@[0-9a-f]{7} · \d+\S* · on GitHub$/, 'ship merge reads the main out of it');
  assert.equal(last.target_url, 'https://example.com/runs/555');
  const ledger = await ledgerLines(s);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].pr, 7);
  await assertPlaceFree(s);
});

test('a short line: the check waits here, and the minutes are not even looked at', { timeout: 60_000 }, async () => {
  const s = await setup({ overflow: { ...OVERFLOW, minAhead: 2 } }); // one ahead is not two
  const line = await longLine(s);
  const check = runCheck({ cwd: s.work, deps: s.deps });
  await waitUntil(() => says(s, /2nd in line/), 'the check is in line');
  await line.free();
  assert.equal(await check, 0);
  assert.equal((await dispatches(s)).length, 0);
  assert.equal((await billingReads(s)).length, 0);
  assert.doesNotMatch((await s.statuses()).at(-1).description, /on GitHub/);
});

test('without overflow in the config nothing changes', { timeout: 60_000 }, async () => {
  const s = await setup({ overflow: null });
  const line = await longLine(s);
  const check = runCheck({ cwd: s.work, deps: s.deps });
  await waitUntil(() => says(s, /2nd in line/), 'the check is in line');
  await line.free();
  assert.equal(await check, 0);
  assert.equal((await dispatches(s)).length, 0);
  assert.equal((await billingReads(s)).length, 0);
});

test('a light check never goes, not even when asked', { timeout: 60_000 }, async () => {
  const s = await setup({ check: { lane: 'light' } });
  assert.equal(await runCheck({ cwd: s.work, github: true, deps: s.deps }), 0);
  assert.equal((await dispatches(s)).length, 0);
  assert.ok(says(s, /--github: this check cannot run on GitHub/));
});

test('a check with a group the config does not send stays here', { timeout: 60_000 }, async () => {
  const s = await setup({ overflow: { ...OVERFLOW, groups: [] } });
  assert.equal(await runCheck({ cwd: s.work, github: true, deps: s.deps }), 0);
  assert.equal((await dispatches(s)).length, 0);
});

test('a pull request cannot turn overflow on for itself: only main\'s config counts', { timeout: 60_000 }, async () => {
  const s = await setupCheck({
    mainConfig: false, // main has no config yet: the check uses the pull request's
    featFiles: { 'src/x.ts': 'x\n', 'ship.config.mjs': configText(['true']) },
    ghOptions: { github: { usage: LOTS_LEFT } },
  });
  assert.equal(await runCheck({ cwd: s.work, github: true, deps: s.deps }), 0);
  assert.equal((await dispatches(s)).length, 0);
});

test('--github goes without a line, and the reserve still holds it back', { timeout: 60_000 }, async () => {
  const go = await setup({ steps: ['exit 9'] });
  assert.equal(await runCheck({ cwd: go.work, github: true, deps: go.deps }), 0);
  assert.equal((await dispatches(go)).length, 1);
  const held = await setup({ github: { usage: AT_THE_RESERVE } });
  assert.equal(await runCheck({ cwd: held.work, github: true, deps: held.deps }), 0);
  assert.equal((await dispatches(held)).length, 0);
  assert.ok(says(held, /at the reserve/));
});

// --- when it must not go ---------------------------------------------------------------------------

for (const [name, github, line] of [
  ['the reserve is reached', { usage: AT_THE_RESERVE }, /at the reserve/],
  ['the usage cannot be read', {}, /could not be read/],
  ['the usage report says nothing', { usage: { usageItems: [] } }, /could not be read/],
]) {
  test(`${name}: nothing is started and the check waits its turn here`, { timeout: 60_000 }, async () => {
    const s = await setup({ github });
    const queue = await longLine(s);
    const check = runCheck({ cwd: s.work, deps: s.deps });
    await waitUntil(() => says(s, line), 'the reason is said');
    await queue.free();
    assert.equal(await check, 0);
    assert.equal((await dispatches(s)).length, 0);
    assert.equal(s.lines.filter((l) => line.test(l)).length, 1, 'said once, however often it is asked');
    assert.equal((await s.statuses()).at(-1).state, 'success');
  });
}

test('a ledger that cannot be read: nothing is started', { timeout: 60_000 }, async () => {
  const s = await setup();
  await mkdir(s.deps.overflowRoot, { recursive: true });
  await writeFile(join(s.deps.overflowRoot, 'runs.jsonl'), 'not json\n');
  assert.equal(await runCheck({ cwd: s.work, github: true, deps: s.deps }), 0);
  assert.equal((await dispatches(s)).length, 0);
  assert.ok(says(s, /could not be read/));
});

test('runs started in the last day count: the report may not show them yet', { timeout: 60_000 }, async () => {
  const now = Date.parse('2026-11-01T12:00:00Z'); // 30 days left: 2100 kept
  const started = async (s, at) => {
    await mkdir(s.deps.overflowRoot, { recursive: true });
    await writeFile(join(s.deps.overflowRoot, 'runs.jsonl'), `${JSON.stringify({ at })}\n`.repeat(5));
  };
  const recent = await setup({ github: { usage: USAGE(800) } });
  await started(recent, now);
  assert.equal(await runCheck({ cwd: recent.work, github: true, deps: { ...recent.deps, now: () => now } }), 0);
  assert.equal((await dispatches(recent)).length, 0, '3000 - 800 - 6 x 20 = 2080, 2100 are kept');
  const older = await setup({ github: { usage: USAGE(800) } });
  await started(older, now - PENDING_WINDOW_MS - 1);
  assert.equal(await runCheck({ cwd: older.work, github: true, deps: { ...older.deps, now: () => now } }), 0);
  assert.equal((await dispatches(older)).length, 1, 'older ones are in the report by now: 3000 - 800 - 20 = 2180');
});

test('no free place: the check stays in line and takes one when it comes free', { timeout: 60_000 }, async () => {
  const s = await setup({ steps: ['exit 9'] });
  const line = await longLine(s);
  const place = join(s.deps.tmpRoot, 'lanes', 'github-0');
  const taken = await tryLock(place, await ownerInfo({ repo: 'o/x', pr: 3 }));
  const check = runCheck({ cwd: s.work, deps: s.deps });
  try {
    await waitUntil(() => says(s, /GitHub run\(s\) going already/), 'the check says why it stays');
    assert.equal((await dispatches(s)).length, 0);
    await taken();
    assert.equal(await check, 0, 'it left the line for the place, so the red step never ran here');
    assert.equal((await dispatches(s)).length, 1);
  } finally {
    await line.free();
  }
});

test('the usage report is read for this UTC month', { timeout: 60_000 }, async () => {
  const s = await setup();
  const now = Date.parse('2026-11-30T23:30:00Z');
  const gate = overflowGate({ d: { ...s.deps, now: () => now, out: () => {} }, owner: { repo: 'acme/app', pr: 7, sha: 'abc1234' }, overflow: { ...OVERFLOW, runMinutes: 20 } });
  await mkdir(s.deps.tmpRoot, { recursive: true, mode: 0o700 });
  await gate.claim();
  await gate.release();
  const [read] = await billingReads(s);
  assert.equal(read[1], '/users/acme/settings/billing/usage?year=2026&month=11');
  const late = Date.parse('2026-12-31T23:30:00Z');
  const again = overflowGate({ d: { ...s.deps, now: () => late, out: () => {} }, owner: { repo: 'acme/app', pr: 7, sha: 'abc1234' }, overflow: { ...OVERFLOW, runMinutes: 20 } });
  await again.claim();
  await again.release();
  assert.equal((await billingReads(s)).at(-1)[1], '/users/acme/settings/billing/usage?year=2026&month=12');
});

for (const [name, github, why] of [['at the reserve', { usage: AT_THE_RESERVE }, /at the reserve/], ['the usage unreadable', {}, /could not be read \(HTTP 403/]]) {
  test(`${name}: a check that stays gives its place back at once`, { timeout: 60_000 }, async () => {
    const s = await setup({ github });
    await mkdir(s.deps.tmpRoot, { recursive: true, mode: 0o700 });
    const gate = overflowGate({ d: { ...s.deps, now: () => Date.now() }, owner: { repo: 't/r', pr: 7, sha: 'abc1234' }, overflow: { ...OVERFLOW, runMinutes: 20 } });
    assert.equal(await gate.claim(), false);
    assert.ok(says(s, why), s.lines.join('\n'));
    await assertPlaceFree(s);
    assert.equal((await ledgerLines(s)).length, 0, 'nothing is spent');
  });
}

test('two checks at once with room for one: only one goes', { timeout: 60_000 }, async () => {
  const now = Date.parse('2026-11-01T12:00:00Z'); // 30 days left: 2100 kept; 3000 - 880 - 20 = 2100
  const fits = await setup({ github: { usage: USAGE(880) } });
  await mkdir(fits.deps.tmpRoot, { recursive: true, mode: 0o700 });
  const overflow = { ...OVERFLOW, maxRunning: 4, runMinutes: 20 };
  const deps = { ...fits.deps, now: () => now, out: () => {} };
  const gates = Array.from({ length: 4 }, (_, i) => overflowGate({ d: deps, owner: { repo: 't/r', pr: i, sha: 'abc1234' }, overflow }));
  const won = await Promise.all(gates.map((g) => g.claim()));
  assert.equal(won.filter(Boolean).length, 1, JSON.stringify(won));
  assert.equal((await ledgerLines(fits)).length, 1);
  await Promise.all(gates.map((g) => g.release()));
});

// --- when GitHub does not say green ----------------------------------------------------------------

const backHere = (name, github, { why, cancelled = false, overflow = OVERFLOW } = {}) =>
  test(`${name}: the check goes back in line and this machine gives the verdict`, { timeout: 60_000 }, async () => {
    const s = await setup({ overflow, github: { usage: LOTS_LEFT, ...github } });
    const line = await longLine(s);
    const deps = { ...s.deps, githubQueueMs: 30, githubBlindMs: 30 };
    const check = runCheck({ cwd: s.work, deps });
    await waitUntil(() => says(s, /back in line on this machine/), 'it comes back');
    await new Promise((r) => setTimeout(r, 200)); // the line is still long: it must not go a second time
    assert.equal((await dispatches(s)).length, 1, 'one try per check');
    await assertPlaceFree(s);
    await line.free();
    assert.equal(await check, 0);
    const st = await s.statuses();
    assert.equal(st.filter((x) => x.state === 'failure' || x.state === 'error').length, 0, 'an infrastructure failure must not read as red');
    assert.equal(st.at(-1).state, 'success');
    assert.doesNotMatch(st.at(-1).description, /on GitHub/);
    assert.equal(st.at(-1).target_url, undefined);
    assert.ok(says(s, why), s.lines.join('\n'));
    assert.equal((await cancels(s)).length, cancelled ? 1 : 0);
    assert.equal((await ledgerLines(s)).length, 1, 'entered before it was asked for, whatever came of it');
  });

backHere('the dispatch fails', { dispatchFail: 'HTTP 404: workflow not found' }, { why: /could not be started \(HTTP 404/ });
backHere('the run is cancelled', { runs: [{ conclusion: 'cancelled' }] }, { why: /ended as cancelled/ });
backHere('the run times out on GitHub', { runs: [{ conclusion: 'timed_out' }] }, { why: /ended as timed_out/ });
backHere('the run has no result in time', { runs: [{ status: 'in_progress', conclusion: null }] }, { why: /no result after/, cancelled: true, overflow: { ...OVERFLOW, timeoutMin: 0.001 } });
backHere('the run never starts', { runs: [{ status: 'queued', conclusion: null }] }, { why: /had not started/, cancelled: true });
backHere('GitHub stops answering', { runReadFails: 1e6 }, { why: /has not answered/, cancelled: true });
backHere('the run is red', {
  runs: [{ conclusion: 'failure' }], jobs: [{ id: 9, conclusion: 'failure', steps: [{ name: 'Run the check groups', conclusion: 'failure' }] }],
  jobLog: '2026-11-01T01:00:00Z ok\n2026-11-01T01:00:01Z \x1b[31m✗ unit: npm test (3s)\x1b[0m\n',
}, { why: /GitHub run was red \(unit: npm test \(3s\)\)/ });
for (const [name, run] of [
  ['another workflow', { path: '.github/workflows/other.yml' }],
  ['a run from another branch', { head_branch: 'feat' }],
  ['a run of another name', { display_title: 'ship check other' }],
  ['a run started another way', { event: 'push' }],
]) backHere(`GitHub answers about ${name}`, { runs: [run] }, { why: /is not the run ship started/, cancelled: true });

test('a red run here is still a red check: the verdict is this machine\'s', { timeout: 60_000 }, async () => {
  const s = await setup({ steps: ['exit 3'], github: { usage: LOTS_LEFT, runs: [{ conclusion: 'failure' }] } });
  const line = await longLine(s);
  const check = runCheck({ cwd: s.work, deps: s.deps });
  await waitUntil(() => says(s, /back in line/), 'it comes back');
  await line.free();
  assert.equal(await check, 1);
  assert.match((await s.statuses()).at(-1).description, /^unit: exit 3 failed/);
  assert.equal((await dispatches(s)).length, 1, 'no second try');
});

test('a run that has not started shows the workflow\'s name: that is not a stranger', { timeout: 60_000 }, async () => {
  const s = await setup({ steps: ['exit 9'], github: { usage: LOTS_LEFT, runs: [{ status: 'queued', conclusion: null, display_title: 'ship-check' }, { status: 'in_progress', conclusion: null }, {}] } });
  assert.equal(await runCheck({ cwd: s.work, github: true, deps: s.deps }), 0);
  assert.equal((await cancels(s)).length, 0);
  assert.match((await s.statuses()).at(-1).description, /on GitHub/);
});

test('a running run under another name is a stranger', { timeout: 60_000 }, async () => {
  const s = await setup({ github: { usage: LOTS_LEFT, runs: [{ status: 'in_progress', conclusion: null, display_title: 'ship-check' }] } });
  assert.equal(await runCheck({ cwd: s.work, github: true, deps: s.deps }), 0);
  assert.equal((await cancels(s)).length, 1);
  assert.ok(says(s, /is not the run ship started/));
  assert.doesNotMatch((await s.statuses()).at(-1).description, /on GitHub/);
});

test('a green run whose verdict post fails once: posted on the second try, no error', { timeout: 60_000 }, async () => {
  const s = await setup({ steps: ['exit 9'], github: { usage: LOTS_LEFT } });
  const fake = await fakeGh(s.root, { pr: await readPr(s), github: { usage: LOTS_LEFT }, apiFailTimes: { match: 'state=success', times: 1 } });
  assert.equal(await runCheck({ cwd: s.work, github: true, deps: { ...s.deps, gh: fake.gh } }), 0);
  const st = await s.statuses();
  assert.equal(st.at(-1).state, 'success');
  assert.equal(st.filter((x) => x.state === 'error' || x.state === 'failure').length, 0);
});

test('a verdict GitHub will not take is not turned into an error status', { timeout: 60_000 }, async () => {
  const s = await setup({ steps: ['exit 9'], github: { usage: LOTS_LEFT } });
  const fake = await fakeGh(s.root, { pr: await readPr(s), github: { usage: LOTS_LEFT }, apiFailTimes: { match: 'state=success', times: 99 } });
  assert.equal(await runCheck({ cwd: s.work, github: true, deps: { ...s.deps, gh: fake.gh } }), 1);
  assert.ok(says(s, /GitHub did not take the status/));
  assert.equal((await s.statuses()).filter((x) => x.state === 'error' || x.state === 'failure').length, 0);
});

test('a pending post that fails after coming back does not end the check', { timeout: 60_000 }, async () => {
  const s = await setup({ github: { usage: LOTS_LEFT, runs: [{ conclusion: 'cancelled' }] } });
  const fake = await fakeGh(s.root, { pr: await readPr(s), github: { usage: LOTS_LEFT, runs: [{ conclusion: 'cancelled' }] }, apiFailTimes: { match: 'description=running unit', times: 99 } });
  assert.equal(await runCheck({ cwd: s.work, github: true, deps: { ...s.deps, gh: fake.gh } }), 0);
  const st = await s.statuses();
  assert.equal(st.at(-1).state, 'success');
  assert.equal(st.filter((x) => x.state === 'error' || x.state === 'failure').length, 0);
});

test('a hung pending post does not stop the watching', { timeout: 60_000 }, async () => {
  const s = await setup({ steps: ['exit 9'], github: { usage: LOTS_LEFT } });
  const fake = await fakeGh(s.root, { pr: await readPr(s), github: { usage: LOTS_LEFT }, apiDelay: { ms: 30_000, match: 'on GitHub' } });
  assert.equal(await runCheck({ cwd: s.work, github: true, deps: { ...s.deps, gh: fake.gh, progressPostTimeoutMs: 100 } }), 0);
  assert.match((await s.statuses()).at(-1).description, /on GitHub$/);
});

test('a short wobble in GitHub\'s answers does not end the wait', { timeout: 60_000 }, async () => {
  const s = await setup({ github: { usage: LOTS_LEFT, runReadFails: 2 } });
  assert.equal(await runCheck({ cwd: s.work, github: true, deps: { ...s.deps, githubBlindMs: 60_000 } }), 0);
  assert.match((await s.statuses()).at(-1).description, /on GitHub/);
});

test('it comes back to the place it had, ahead of whoever arrived while it was away', { timeout: 60_000 }, async () => {
  const order = join(await tempDir(), 'order');
  const away = Array.from({ length: 40 }, () => ({ status: 'in_progress', conclusion: null }));
  const s = await setup({ steps: [`echo check >> ${order}`], github: { usage: LOTS_LEFT, runs: [...away, { conclusion: 'failure' }] } });
  const line = await longLine(s);
  const check = runCheck({ cwd: s.work, deps: s.deps });
  await waitUntil(async () => (await dispatches(s)).length === 1, 'it has gone');
  const latecomer = acquire(join(s.deps.tmpRoot, 'lanes', 'heavy'), await ownerInfo({ repo: 'o/x', pr: 4 }), { priority: LANE_PRIORITY.check, pollMs: 5 })
    .then(async (release) => { await appendFile(order, 'latecomer\n'); await release(); });
  await waitUntil(() => says(s, /back in line/), 'it comes back');
  const tickets = async () => (await readdir(join(s.deps.tmpRoot, 'lanes'))).filter((n) => n.startsWith('heavy.q-') && n.endsWith('.json'));
  await waitUntil(async () => (await tickets()).length === 3, 'three in line: the first waiter, the check, the latecomer');
  await line.free();
  assert.equal(await check, 0);
  await latecomer;
  assert.deepEqual((await readFile(order, 'utf8')).trim().split('\n'), ['check', 'latecomer']);
});

test('Ctrl-C while on GitHub cancels the run, says error, and frees the place', { timeout: 60_000 }, async () => {
  const dir = await tempDir('overflow-int-');
  const s = await setup({ github: { usage: LOTS_LEFT, runs: [{ status: 'in_progress', conclusion: null }] } });
  // The flow sleeps between looks, as it does for 20 s in use: the cancel has to come from the unwind.
  const run = await spawnCheckLeader(s, dir, { github: true, githubPollMs: 120_000 });
  try {
    // After the status that says so: from there on the flow is asleep, and only the unwind is awake.
    await waitUntil(async () => (await s.statuses()).some((x) => /on GitHub/.test(x.description ?? '')), 'the run has started', 30_000);
    await new Promise((r) => setTimeout(r, 300));
    process.kill(-run.child.pid, 'SIGINT');
    await run.exited;
    assert.equal((await cancels(s)).length, 1);
    assert.equal((await s.statuses()).at(-1).state, 'error');
    await assert.rejects(stat(join(s.deps.tmpRoot, 'lanes', 'github-0')), { code: 'ENOENT' }, 'given back, not left for the next to take over');
  } finally {
    run.kill();
    killQuietly(run.child.pid);
  }
});

test('a pull request that moves on while its check is on GitHub: the run is cancelled, no verdict', { timeout: 60_000 }, async () => {
  const s = await setup({ github: { usage: LOTS_LEFT, runs: [{ status: 'in_progress', conclusion: null }] } });
  const check = runCheck({ cwd: s.work, github: true, deps: { ...s.deps, doomedPollMs: 20 } });
  await waitUntil(() => says(s, /GitHub run:/), 'the run has started');
  await s.setPr({ headRefOid: 'f'.repeat(40) });
  assert.equal(await check, 2);
  assert.equal((await cancels(s)).length, 1);
  assert.ok(says(s, /stopped checking PR #7/));
  assert.equal((await s.statuses()).filter((x) => x.state === 'success' || x.state === 'failure').length, 0);
  const free = await tryLock(join(s.deps.tmpRoot, 'lanes', 'github-0'), await ownerInfo());
  assert.ok(free, 'the place is free again');
  await free();
});

// --- what the run on GitHub executes ---------------------------------------------------------------

async function treeOnBranch(mainConfig, featConfig = null) {
  const { work } = await makeOrigin({ 'ship.config.mjs': mainConfig, 'a.txt': 'a\n' });
  const mainSha = (await git(['rev-parse', 'HEAD'], work)).trim();
  await git(['checkout', '--quiet', '-b', 'feat'], work);
  const headSha = await commitFiles(work, { 'src/x.ts': 'x\n', ...(featConfig ? { 'ship.config.mjs': featConfig } : {}) }, 'feat');
  return { work, mainSha, headSha };
}
const twoGroups = (first, second) => `export default { repo: 't/r', checks: [{ name: 'one', paths: ['src/**'], steps: [${JSON.stringify(first)}] }, { name: 'two', paths: ['src/**'], steps: [${JSON.stringify(second)}] }] };\n`;

test('run-groups runs the groups of main\'s config, in the order given, and tells them what changed', async () => {
  const dir = await tempDir();
  const seen = join(dir, 'seen');
  const { work, mainSha, headSha } = await treeOnBranch(twoGroups(`echo one >> ${seen}; echo "$SHIP_CHANGED_FILES" >> ${seen}`, `echo two >> ${seen}`));
  const lines = [];
  assert.equal(await runGroupsHere({ cwd: work, groups: ['one', 'two'], mainSha, headSha, logFile: join(dir, 'log'), out: (l) => lines.push(l) }), 0);
  assert.deepEqual((await readFile(seen, 'utf8')).trim().split('\n'), ['one', 'src/x.ts', 'two']);
});

test('run-groups: a pull request\'s own config changes nothing, a red step is exit 1', async () => {
  const dir = await tempDir();
  const { work, mainSha, headSha } = await treeOnBranch(twoGroups('exit 4', 'true'), twoGroups('true', 'true'));
  const lines = [];
  assert.equal(await runGroupsHere({ cwd: work, groups: ['one'], mainSha, headSha, logFile: join(dir, 'log'), out: (l) => lines.push(l) }), 1);
  assert.ok(lines.some((l) => l.startsWith('✗ one: exit 4')), 'the line a red run is summed up by');
});

test('run-groups refuses groups that main\'s config does not have', async () => {
  const dir = await tempDir();
  const { work, mainSha, headSha } = await treeOnBranch(twoGroups('true', 'true'));
  const lines = [];
  assert.equal(await runGroupsHere({ cwd: work, groups: ['nope'], mainSha, headSha, logFile: join(dir, 'log'), out: (l) => lines.push(l) }), 2);
  assert.equal(await runGroupsHere({ cwd: work, groups: [], mainSha, headSha, logFile: join(dir, 'log'), out: (l) => lines.push(l) }), 2);
});

// A clone with one commit has neither main's config nor the changed files: they are handed over.
async function handedOver({ config, files = 'src/x.ts\ndocs/y.md\n', env = null }) {
  const dir = await tempDir();
  const work = join(dir, 'checkout');
  await mkdir(work);
  const handed = { configFile: join(dir, 'config.mjs'), filesFile: join(dir, 'changed-files') };
  await writeFile(handed.configFile, config);
  await writeFile(handed.filesFile, files);
  if (env !== null) {
    handed.envFile = join(dir, 'env.json');
    await writeFile(handed.envFile, typeof env === 'string' ? env : JSON.stringify(env));
  }
  return { dir, work, seen: join(dir, 'seen'), handed, logFile: join(dir, 'log') };
}

test('run-groups with a config and a list of files handed over needs no history and no main', async () => {
  const seen = join(await tempDir(), 'seen');
  const h = await handedOver({ config: twoGroups(`echo "$SHIP_CHANGED_FILES" >> ${seen}`, `echo two >> ${seen}`) });
  const lines = [];
  assert.equal(await runGroupsHere({ cwd: h.work, groups: ['one', 'two'], ...h.handed, logFile: h.logFile, out: (l) => lines.push(l) }), 0, lines.join('\n'));
  assert.deepEqual((await readFile(seen, 'utf8')).trim().split('\n'), ['src/x.ts', 'docs/y.md', 'two']);
});

test('run-groups: the handed-over config and files are used even where git has other ones', async () => {
  const seen = join(await tempDir(), 'seen');
  const { work, mainSha, headSha } = await treeOnBranch(twoGroups('exit 4', 'true'));
  const h = await handedOver({ config: twoGroups(`echo "$SHIP_CHANGED_FILES" >> ${seen}`, 'true'), files: 'only/this.ts\n' });
  assert.equal(await runGroupsHere({ cwd: work, groups: ['one'], mainSha, headSha, ...h.handed, logFile: h.logFile, out: () => {} }), 0, 'main\'s exit 4 is not what ran');
  assert.equal((await readFile(seen, 'utf8')).trim(), 'only/this.ts', 'src/x.ts is what git would have said');
});

test('run-groups: the env file adds to the named groups only, with {root} the checkout', async () => {
  const seen = join(await tempDir(), 'seen');
  const probe = (name) => `echo ${name}=$SOME_VAR/$OTHER_VAR/$SHIP_CHANGED_FILES >> ${seen}`;
  const config = `export default { repo: 't/r', checks: [
    { name: 'one', paths: ['**'], env: { SOME_VAR: 'from-config', OTHER_VAR: 'from-config' }, steps: [${JSON.stringify(probe('one'))}] },
    { name: 'two', paths: ['**'], steps: [${JSON.stringify(probe('two'))}] }] };\n`;
  const h = await handedOver({ config, files: 'a.ts\n', env: { one: { SOME_VAR: '{root}/scripts/x.cjs', SHIP_CHANGED_FILES: 'x' } } });
  assert.equal(await runGroupsHere({ cwd: h.work, groups: ['one', 'two'], ...h.handed, logFile: h.logFile, out: () => {} }), 0);
  assert.deepEqual((await readFile(seen, 'utf8')).trim().split('\n'), [`one=${h.work}/scripts/x.cjs/from-config/a.ts`, 'two=//a.ts'],
    'added after the group\'s own, before what ship sets itself; another group gets nothing');
});

test('run-groups refuses a file handed over that cannot be read or does not fit', async () => {
  const lines = [];
  const run = async (h, overrides = {}) => runGroupsHere({ cwd: h.work, groups: ['one'], ...h.handed, ...overrides, logFile: h.logFile, out: (l) => lines.push(l) });
  const config = twoGroups('true', 'true');
  assert.equal(await run(await handedOver({ config }), { configFile: '/nonexistent/config.mjs' }), 2);
  assert.equal(await run(await handedOver({ config }), { filesFile: '/nonexistent/changed-files' }), 2);
  assert.ok(lines.some((l) => /cannot read what was handed over/.test(l)), lines.join('\n'));
  for (const env of ['not json', '[]', '{"one": "x"}', '{"one": {"A": 1}}', '{"nope": {"A": "b"}}']) {
    assert.equal(await run(await handedOver({ config, env })), 2, env);
  }
});

test('the example workflow takes what ship sends, can only read, and starts nothing by itself', async () => {
  const text = await readFile(new URL('../examples/ship-check.yml', import.meta.url), 'utf8');
  for (const input of ['head_sha', 'main_sha', 'tree_sha', 'groups', 'ship_sha', 'nonce']) assert.match(text, new RegExp(`^ {6}${input}: `, 'm'), input);
  assert.match(text, /^run-name: ship check \$\{\{ inputs\.nonce \}\}$/m, 'how ship recognises its run');
  assert.match(text, /^permissions:\n {2}contents: read\n\n/m);
  assert.doesNotMatch(text, /statuses:|secrets\./);
  assert.match(text, /^on:\n {2}workflow_dispatch:/m);
  assert.doesNotMatch(text, /^ {2}(push|pull_request|schedule):/m);
  // Inputs reach a shell only through env: `${{ }}` inside a script would run what it contains.
  const lines = text.split('\n');
  let scripts = 0;
  lines.forEach((line, i) => {
    const m = /^( *)(?:- )?run: (.*)$/.exec(line);
    if (!m) return;
    scripts++;
    const indent = m[1].length;
    const body = [m[2]];
    for (let j = i + 1; j < lines.length && (lines[j].trim() === '' || lines[j].search(/\S/) > indent); j++) body.push(lines[j]);
    assert.doesNotMatch(body.join('\n'), /\$\{\{/, line);
  });
  assert.equal(scripts, 5);
  // What makes the run the same check: the head, merged with main, and refused if that is another tree.
  assert.match(text, /ref: \$\{\{ inputs\.head_sha \}\}/);
  assert.match(text, /merge --no-edit --quiet "\$MAIN_SHA"/);
  assert.match(text, /test "\$\(git rev-parse 'HEAD\^\{tree\}'\)" = "\$TREE_SHA"/);
  assert.match(text, /package-manager-cache: false/, 'pull request code must not write into the default branch\'s cache');
  assert.match(text, /timeout-minutes: \d+/);
  assert.doesNotMatch(text, /\bGROUPS:|\$GROUPS/, 'bash keeps its own GROUPS: the user\'s group ids, whatever the environment says');
});

// --- configuration ---------------------------------------------------------------------------------

const withOverflow = (overflow) => ({ repo: 't/r', checks: [{ name: 'unit', paths: ['**'], steps: ['true'] }], overflow });

test('overflow config: defaults, and no default for what must stay free', () => {
  assert.equal(validateConfig({ repo: 't/r', checks: [{ name: 'unit', paths: ['**'], steps: ['true'] }] }).overflow, null);
  assert.deepEqual(validateConfig(withOverflow({ workflow: 'c.yml', includedMinutes: 3000, reservePerDay: 60, reserveFloor: 300 })).overflow, {
    workflow: 'c.yml', includedMinutes: 3000, reservePerDay: 60, reserveFloor: 300, minAhead: 4, maxRunning: 2, runMinutes: 20, timeoutMin: 40, groups: null, cloudflare: null,
  });
  const good = { workflow: 'c.yml', includedMinutes: 3000, reservePerDay: 60, reserveFloor: 300 };
  for (const bad of [
    'x', { ...good, workflow: undefined }, { ...good, workflow: '../c.yml' }, { ...good, workflow: 'c.txt' },
    { ...good, includedMinutes: undefined }, { ...good, reservePerDay: undefined }, { ...good, reserveFloor: undefined },
    { ...good, reservePerDay: 0 }, { ...good, reserveFloor: 0 }, { ...good, minAhead: 0 }, { ...good, maxRunning: 0 }, { ...good, maxRunning: 1.5 },
    { ...good, runMinutes: 0 }, { ...good, timeoutMin: -1 }, { ...good, groups: 'unit' }, { ...good, groups: ['nope'] }, { ...good, nope: 1 },
  ]) assert.throws(() => validateConfig(withOverflow(bad)), ConfigError, JSON.stringify(bad));
});

const GOOD_OVERFLOW = { workflow: 'c.yml', includedMinutes: 3000, reservePerDay: 60, reserveFloor: 300 };
const withCloudflare = (cloudflare, extra = {}) => ({ repo: 't/r', checks: [{ name: 'unit', paths: ['**'], steps: ['true'] }, { name: 'db', paths: ['db/**'], steps: ['true'] }], overflow: { ...GOOD_OVERFLOW, cloudflare }, ...extra });
const GOOD = { repo: 'acme/app-runner', branch: 'run', checkName: 'Workers Builds: app-runner' };

test('overflow.cloudflare config: defaults, and what is required', () => {
  assert.deepEqual(validateConfig(withCloudflare(GOOD)).overflow.cloudflare, {
    repo: 'acme/app-runner', places: [{ branch: 'run', checkName: 'Workers Builds: app-runner' }], minAhead: 2, maxRunning: 1, timeoutMin: 25, startMin: 10, groups: null, setup: null, env: {},
  });
  const rest = { minAhead: 3, timeoutMin: 30, startMin: 8, groups: ['unit', 'db'], setup: 'scripts/remote-setup.sh', env: { unit: { SOME_VAR: '{root}/scripts/x.cjs' } } };
  const places = [0, 1, 2].map((i) => ({ branch: `run-${i}`, checkName: `Workers Builds: app-runner-${i}` }));
  assert.deepEqual(validateConfig(withCloudflare({ repo: GOOD.repo, places, maxRunning: 2, ...rest })).overflow.cloudflare, { repo: GOOD.repo, places, maxRunning: 2, ...rest });
  assert.equal(validateConfig(withCloudflare({ repo: GOOD.repo, places })).overflow.cloudflare.maxRunning, 3, 'by default, every place');
  // A branch builds one commit at a time: an older config's larger number is read as all the places there are.
  assert.equal(validateConfig(withCloudflare({ ...GOOD, maxRunning: 4 })).overflow.cloudflare.maxRunning, 1);
  assert.equal(validateConfig(withCloudflare({ repo: GOOD.repo, places, maxRunning: 9 })).overflow.cloudflare.maxRunning, 3);
  assert.equal(validateConfig(withCloudflare(undefined)).overflow.cloudflare, null);
  assert.equal(validateConfig(withCloudflare(null)).overflow.cloudflare, null);
});

test('overflow.cloudflare config: what is refused', () => {
  for (const bad of [
    'x', [], { ...GOOD, repo: undefined }, { ...GOOD, repo: 'app-runner' }, { ...GOOD, repo: 'a/b/c' },
    { ...GOOD, repo: 't/r' }, { ...GOOD, repo: 'T/R' }, // the repository itself: its branch is force-pushed
    { ...GOOD, branch: undefined }, { ...GOOD, branch: '' }, { ...GOOD, branch: '-x' }, { ...GOOD, branch: 'a..b' }, { ...GOOD, branch: 'a//b' }, { ...GOOD, branch: 'a b' },
    { ...GOOD, branch: 'run.' }, { ...GOOD, branch: 'run/' }, { ...GOOD, branch: 'run.lock' }, { ...GOOD, branch: 'run~1' }, { ...GOOD, branch: 'run:x' },
    { ...GOOD, checkName: undefined }, { ...GOOD, checkName: ' ' }, { ...GOOD, checkName: 3 },
    { ...GOOD, minAhead: 0 }, { ...GOOD, minAhead: 1.5 }, { ...GOOD, maxRunning: 0 }, { ...GOOD, timeoutMin: 0 }, { ...GOOD, timeoutMin: -1 },
    { ...GOOD, groups: 'unit' }, { ...GOOD, groups: ['nope'] },
    { ...GOOD, setup: '/etc/x' }, { ...GOOD, setup: '../x.sh' }, { ...GOOD, setup: 3 },
    { ...GOOD, env: [] }, { ...GOOD, env: { nope: { A: 'b' } } }, { ...GOOD, env: { unit: 'A=b' } }, { ...GOOD, env: { unit: { A: 1 } } }, { ...GOOD, env: { unit: { 'A-B': 'x' } } },
    { ...GOOD, nope: 1 }, { ...GOOD, startMin: 0 }, { ...GOOD, startMin: 'x' },
    // places: one per Worker, each its own branch and check run, and not beside a branch of its own
    { ...GOOD, places: [{ branch: 'run-1', checkName: 'Workers Builds: w1' }] }, { repo: GOOD.repo, places: [] }, { repo: GOOD.repo, places: {} },
    { repo: GOOD.repo, places: ['run'] }, { repo: GOOD.repo, places: [{ branch: 'run' }] }, { repo: GOOD.repo, places: [{ branch: 'a..b', checkName: 'w' }] },
    { repo: GOOD.repo, places: [{ branch: 'run', checkName: 'w', nope: 1 }] },
    { repo: GOOD.repo, places: [{ branch: 'run', checkName: 'w1' }, { branch: 'run', checkName: 'w2' }] },
    { repo: GOOD.repo, places: [{ branch: 'run-1', checkName: 'w' }, { branch: 'run-2', checkName: 'w' }] },
  ]) assert.throws(() => validateConfig(withCloudflare(bad)), ConfigError, JSON.stringify(bad));
});

test('a land\'s pre-check may overflow like an optional check; in the slot the same line keeps it here', { timeout: 60_000 }, async () => {
  const pre = await setup({ steps: ['exit 9'] }); // would be red here
  const line = await longLine(pre);
  const p = await prepareCheck(pre);
  let result;
  try {
    result = await checkOnce({ ...p, land: true, precheck: true });
  } finally {
    await line.free();
  }
  assert.equal(result.state, 'success', pre.lines.join('\n'));
  assert.equal(result.where, 'github');
  assert.match(result.description, / · on GitHub$/);
  assert.equal((await dispatches(pre)).length, 1);
  await assertPlaceFree(pre);

  const slot = await setup();
  const line2 = await longLine(slot);
  const q = await prepareCheck(slot);
  const run = checkOnce({ ...q, land: true });
  await waitUntil(async () => (await readdir(join(slot.deps.tmpRoot, 'lanes'))).some((n) => n.startsWith('heavy.q-01-')), 'the in-slot check is in line as a land');
  await line2.free();
  const here = await run;
  assert.equal(here.state, 'success', slot.lines.join('\n'));
  assert.equal(here.where, 'local');
  assert.equal((await dispatches(slot)).length, 0);
  assert.equal((await billingReads(slot)).length, 0);
});

// A red step in the GitHub run, as ship's own line in the job's log.
const RED_RUN = (line = 'unit: npm test (3s)') => ({
  usage: LOTS_LEFT, runs: [{ conclusion: 'failure' }], jobs: [{ id: 9, conclusion: 'failure', steps: [{ name: 'Run the check groups', conclusion: 'failure' }] }],
  jobLog: `2026-11-01T01:00:00Z ok\n2026-11-01T01:00:01Z \x1b[31m✗ ${line}\x1b[0m\n`,
});

// A pre-check under a long line, its steps counted in <root>/runs: → { result, runs, s }.
async function remotePrecheck(github) {
  const ctl = await tempDir('ctl-');
  const s = await setup({ steps: [`echo run >> ${ctl}/runs`, 'exit 9'], github });
  const line = await longLine(s);
  const p = await prepareCheck(s);
  const deps = { ...p.d, githubQueueMs: 30, githubBlindMs: 30 };
  const running = checkOnce({ ...p, d: deps, land: true, precheck: true });
  let done = false;
  running.finally(() => { done = true; }).catch(() => {});
  try {
    await waitUntil(() => done || says(s, /back in line on this machine/), 'it ends or comes back'); // the line stays long until then
  } finally {
    await line.free();
  }
  const result = await running;
  return { s, result, runs: (await readFile(join(ctl, 'runs'), 'utf8').catch(() => '')).split('\n').filter(Boolean).length };
}

test('a land\'s pre-check takes a red step on GitHub as its verdict: failure, nothing run here, the run linked', { timeout: 60_000 }, async () => {
  const { s, result, runs } = await remotePrecheck(RED_RUN());
  assert.deepEqual([result.state, result.exitCode, result.where], ['failure', 1, 'github'], s.lines.join('\n'));
  assert.equal(runs, 0, 'the red step was not run again here');
  const last = (await s.statuses()).at(-1);
  assert.equal(last.state, 'failure');
  assert.match(last.description, /^unit: npm test failed · vs main@[0-9a-f]{7} · on GitHub$/);
  assert.match(last.target_url, /^https:\/\//, 'the verdict links to the run');
  assert.ok(says(s, /^✗ unit: npm test \(3s\): https:\/\//), s.lines.join('\n'));
  assert.ok(!says(s, /back in line/));
  assert.equal((await dispatches(s)).length, 1);
  await assertPlaceFree(s);
});

for (const [name, github] of [
  ['the run is cancelled', { usage: LOTS_LEFT, runs: [{ conclusion: 'cancelled' }] }],
  ['the run failed with no red step of a group', { ...RED_RUN('not check groups of that config: unit') }],
  ['the run failed and its log cannot be read', { usage: LOTS_LEFT, runs: [{ conclusion: 'failure' }] }],
  ['a step ran out of time on the runner', { ...RED_RUN(), jobLog: '2026-11-01T01:00:01Z ✗ unit: npm test (30m00s)\n2026-11-01T01:00:01Z   ✗ timed out after 1800s\n' }],
]) {
  test(`a land's pre-check where ${name}: back in line here, as before`, { timeout: 60_000 }, async () => {
    const { s, result, runs } = await remotePrecheck(github);
    assert.equal(result.where, 'local', s.lines.join('\n'));
    assert.equal(runs, 1, 'checked here');
    assert.match(result.description, /^unit: exit 9 failed · vs main@[0-9a-f]{7}$/, 'the verdict is this machine\'s');
    assert.ok(says(s, /back in line on this machine/));
  });
}

test('ship check does not take a land pre-check\'s remote red from the results it waited for: it checks here', { timeout: 60_000 }, async () => {
  const s = await setup();
  const headSha = (await git(['rev-parse', 'feat'], s.work)).trim();
  const mainSha = (await git(['--git-dir', s.origin, 'rev-parse', 'refs/heads/main'], s.work)).trim();
  await mkdir(join(s.deps.tmpRoot, 'checks'), { recursive: true, mode: 0o700 });
  const holder = await acquire(join(s.deps.tmpRoot, 'checks', checkKey('t/r', headSha)), await ownerInfo({ repo: 't/r', pr: 7, land: true }));
  const check = runCheck({ cwd: s.work, deps: s.deps });
  await waitUntil(() => says(s, /already running — waiting for its result/), 'it waits for the other check');
  await writeResult(s.deps, 't/r', headSha, { state: 'failure', description: `unit: npm test failed · vs main@${mainSha.slice(0, 7)} · on GitHub`, exitCode: 1, where: 'github' }, mainSha);
  await holder();
  assert.equal(await check, 0, s.lines.join('\n'));
  assert.ok(!says(s, /from the run that just finished/));
});

test('a land check never overflows: second in line behind deploy work, it waits here and asks nobody', { timeout: 60_000 }, async () => {
  const s = await setup();
  await mkdir(s.deps.tmpRoot, { recursive: true, mode: 0o700 });
  const lane = join(s.deps.tmpRoot, 'lanes', 'heavy');
  const holder = await acquire(lane, await ownerInfo({ repo: 'o/x', command: 'deploy' }));
  const deployWork = acquire(lane, await ownerInfo({ repo: 'o/x', command: 'deploy setup' }), { priority: LANE_PRIORITY.deploy, pollMs: 5 }).then((release) => release());
  const free = atTestEnd(async () => { await holder(); await deployWork; });
  const p = await prepareCheck(s);
  const run = checkOnce({ ...p, land: true });
  await waitUntil(async () => (await readdir(join(s.deps.tmpRoot, 'lanes'))).some((n) => n.startsWith('heavy.q-01-')), 'the land check is in line as a land');
  await waitUntil(() => says(s, /waiting for the heavy lane \(2nd in line\)/), 'it is second, behind the deploy work');
  await free();
  const result = await run;
  assert.equal(result.state, 'success', s.lines.join('\n'));
  assert.doesNotMatch(result.description, /on (GitHub|Cloudflare)/);
  assert.equal((await dispatches(s)).length, 0);
  assert.equal((await billingReads(s)).length, 0, 'a land check does not even ask about the minutes');
});
