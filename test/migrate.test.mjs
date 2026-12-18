import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { askOnTty, psqlQuery, runMigrationsApply, runVerifyReplay } from '../lib/migrate.mjs';
import { buildEnv, run } from '../lib/proc.mjs';
import { OutcomeUnknown } from '../lib/supabase.mjs';
import { addAcks, readAcks, readClearances, recordAttempt, unsettledAttempt } from '../lib/state.mjs';
import { UsageError } from '../lib/shared.mjs';
import { PLAIN_SCREEN, banner } from '../lib/screen.mjs';
import { fakeGh, git, makeOrigin, tempDir, waitUntil } from './helpers.mjs';
import { fakeSupabase } from './fake-supabase.mjs';

const PROJECT = 'abcdefghijklmnopqrst';
// The token is read by key when a migration is applied; it is not in credentials.map.
const CONFIG = (extra = '') => `export default {
  repo: 't/r',
  checks: [{ name: 'unit', paths: ['**'], steps: ['true'] }],
  migrations: { paths: ['db/*.sql']${extra} },
  credentials: { file: '/unused/creds.env', map: {} },
};\n`;
const APPLY = `, apply: { adapter: 'supabase', project: '${PROJECT}', label: 'production' }`;

const THINGS = `-- Adds the things table.
-- ship:verify table public.things
-- ship:verify no-access anon,authenticated public.things
create table public.things (id uuid primary key);
revoke all on public.things from anon, authenticated;
notify pgrst, 'reload schema';
`;
const FACTS = [
  { label: 'table public.things', match: "to_regclass('public.things') is not null", before: false, after: true },
  { label: 'no-access anon,authenticated public.things', match: "has_table_privilege('anon'", before: false, after: true },
];
const LOCK = (deps) => join(deps.tmpRoot, 'locks', 'deploy-t__r');

// A repository whose main holds `files`, a stand-in Supabase API and the deps that join them.
// `answers` is what the person at the terminal types, in order; `onAsk(n)` runs when the n-th prompt is shown.
async function setup({ files = { 'db/001_old.sql': '', 'db/002_things.sql': THINGS }, config = CONFIG(APPLY), api = {}, answers = ['y'], interactive = true, onAsk = null } = {}) {
  const root = await tempDir('migrate-');
  const { origin, work } = await makeOrigin({ 'ship.config.mjs': config, ...files });
  await git(['remote', 'set-url', 'origin', 'https://github.com/t/r.git'], work);
  const supabase = fakeSupabase({ facts: FACTS, ...api });
  const { gh } = await fakeGh(root, { pr: null });
  const lines = [];
  const asked = [];
  const queue = [...answers];
  const credentialRequests = [];
  const deps = {
    gh, remoteUrl: () => origin, mirrorRoot: join(root, 'm'), tmpRoot: join(root, 'tmp'), logRoot: join(root, 'logs'), stateRoot: join(root, 'state'),
    out: (l) => lines.push(l), pollMs: 10, fetch: supabase.fetch,
    readCredentials: async (req) => { credentialRequests.push(req); return { SUPABASE_ACCESS_TOKEN: supabase.token }; },
    isInteractive: () => interactive,
    ask: async (prompt) => { asked.push(prompt); onAsk?.(asked.length); return queue.shift() ?? ''; },
    who: () => 'owner@laptop',
  };
  const apply = (file = '002_things.sql', opts = {}) => runMigrationsApply({ cwd: work, file, deps, ...opts });
  const plan = (file = '002_things.sql') => apply(file, { planOnly: true });
  return { root, work, supabase, deps, lines, asked, credentialRequests, apply, plan, text: () => lines.join('\n'), clearances: () => readClearances(deps.stateRoot, 't/r') };
}

const KINDS_OF_A_FULL_RUN = ['check', 'check', 'dry-run', 'check', 'check', 'apply', 'check', 'check'];

test('a passing apply: what it is for, dry run, a y, the file as merged, proof from the database, then cleared', async () => {
  const s = await setup();
  assert.equal(await s.apply(), 0, s.text());
  // read, dry-run, (prompt), read again under the lock, apply, read after
  assert.deepEqual(s.supabase.requests.map((r) => r.kind), KINDS_OF_A_FULL_RUN);
  assert.equal(s.supabase.of('apply')[0].sql, THINGS, 'the bytes applied are the ones on main');
  const dry = s.supabase.of('dry-run')[0].sql;
  const tag = dry.match(/do \$(\w+)\$/)[1];
  assert.match(dry, /^begin;\nset local lock_timeout = '5s';\nset local statement_timeout = '120s';\ndo \$\w+\$ declare \w+was jsonb := \(select [^;$]+\); begin execute \$\w+b\$-- Adds the things table\./);
  assert.doesNotMatch(dry, /notify pgrst/, 'the dry run drops the PostgREST notify');
  assert.ok(dry.trimEnd().endsWith(`end $${tag}$;`));
  assert.ok(s.supabase.of('check').every((r) => r.sql.startsWith('begin read only;\ndo $')), 'every read is a read-only transaction');

  const text = s.text();
  assert.equal(text, [
    '', ...banner('SHIP', PLAIN_SCREEN), '',
    '  Migration 002  →  production', '  things', '',
    '  Adds the things table.', '',
    '  ✓ Dry run passed', '  ✓ If it fails, nothing is changed', '  ✓ No data is deleted',
    '  ! Not applied yet: 001. Those go first, unless this one does not need them', '',
    '', // the answer
    '  ✓ Applied', '  ✓ Checked in the database', '  ✓ Cleared for deploy',
  ].join('\n'));
  assert.deepEqual(s.asked, ['  Apply to production?  Y/N  › ']);
  const record = (await s.clearances()).get('db/002_things.sql');
  assert.equal(record.kind, 'applied');
  assert.equal(record.by, 'owner@laptop');
  assert.equal(record.checks, 2);
  assert.match(record.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual([...(await readAcks(s.deps.stateRoot, 't/r'))], ['db/002_things.sql'], 'ship deploy now sees the file as cleared');
  assert.equal(await unsettledAttempt(s.deps.stateRoot, 't/r', 'db/002_things.sql', record.sha256), null, 'the attempt is settled by the proof');
  assert.deepEqual(s.credentialRequests, [{ file: '/unused/creds.env', map: { SUPABASE_ACCESS_TOKEN: 'SUPABASE_ACCESS_TOKEN' } }]);
});

test('the deploy lock is held for the apply only, not while the owner reads the prompt', async () => {
  let heldAtPrompt;
  const s = await setup({ onAsk: () => { heldAtPrompt = existsSync(LOCK(s.deps)); } });
  let heldDuringApply = null;
  const inner = s.deps.fetch;
  s.deps.fetch = async (url, init) => {
    if (JSON.parse(init.body).query === THINGS) heldDuringApply = existsSync(LOCK(s.deps));
    return inner(url, init);
  };
  assert.equal(await s.apply(), 0, s.text());
  assert.equal(heldAtPrompt, false);
  assert.equal(heldDuringApply, true);
  assert.equal(existsSync(LOCK(s.deps)), false, 'released afterwards');
});

test('the token goes only in the Authorization header: not in the output, not in a recorded error', async () => {
  const s = await setup({ api: { applyStatus: 400, echoTokenInErrors: true }, answers: ['y'] });
  assert.equal(await s.apply(), 1);
  assert.match(s.text(), /✗ apply refused: HTTP 400: Failed to run sql query: ERROR: {2}42P07: relation "x" already exists \(Bearer <token>\)/);
  assert.ok(!s.text().includes(s.supabase.token), 'no output line carries the token');
  assert.ok(s.supabase.requests.every((r) => r.headers.Authorization === `Bearer ${s.supabase.token}`));
  for (const dir of ['acks', 'attempts']) assert.ok(!(await readFile(join(s.deps.stateRoot, dir, 't__r'), 'utf8').catch(() => '')).includes(s.supabase.token));
});

test('a post-condition that fails after the apply: not cleared, and the failed one is named', async () => {
  // The rolled-back dry run saw the condition hold; the database after the real apply does not.
  const s = await setup({ api: { facts: [FACTS[0], { ...FACTS[1], after: false, afterDry: true }] } });
  assert.equal(await s.apply(), 1);
  const text = s.text();
  assert.match(text, /✓ Applied$/m);
  assert.match(text, /✗ applied, but NOT cleared: these post-conditions do not hold:\n {4}✗ no-access anon,authenticated public\.things/);
  assert.doesNotMatch(text, /✗ table public\.things/, 'only the failed condition is named');
  assert.doesNotMatch(text, /Cleared for deploy/);
  assert.equal((await s.clearances()).size, 0);
  assert.equal((await readAcks(s.deps.stateRoot, 't/r')).size, 0, 'ship deploy still refuses');
  assert.ok(await unsettledAttempt(s.deps.stateRoot, 't/r', 'db/002_things.sql', (await sha(s))), 'an answered but unproven apply stays an open attempt');
});

const sha = async (s) => (await import('node:crypto')).createHash('sha256').update(THINGS).digest('hex');

test('without a terminal nothing is read, sent or recorded', async () => {
  const s = await setup({ interactive: false });
  assert.equal(await s.apply(), 2);
  assert.match(s.text(), /^✗ ship migrations apply changes the production database, so it only runs where the owner can read the plan and type the answer/);
  assert.match(s.text(), /ship migrations plan <file>/);
  assert.deepEqual(s.supabase.requests, []);
  assert.deepEqual(s.credentialRequests, []);
  assert.deepEqual(s.asked, []);
  assert.equal((await s.clearances()).size, 0);
});

test('anything but a yes cancels before the SQL is sent', async () => {
  for (const answer of ['n', 'no', '', 'yy', 'yes please', 'apply again']) {
    const s = await setup({ answers: [answer] });
    assert.equal(await s.apply(), 1, JSON.stringify(answer));
    assert.match(s.text(), /· Cancelled\. Nothing was changed\.$/);
    assert.deepEqual(s.supabase.of('apply'), [], JSON.stringify(answer));
    assert.equal((await s.clearances()).size, 0);
  }
  for (const answer of [' Y ', 'YES']) {
    const s = await setup({ answers: [answer] });
    assert.equal(await s.apply(), 0, `${JSON.stringify(answer)}: case and spaces do not matter`);
  }
});

test('v shows the whole plan and all of the SQL, and asks again', async () => {
  const long = `${THINGS}${Array.from({ length: 60 }, (_, i) => `-- filler ${i}`).join('\n')}\nselect 1;\n`;
  const s = await setup({ files: { 'db/001_old.sql': '', 'db/002_things.sql': long }, answers: ['v', 'y'] });
  assert.equal(await s.apply(), 0, s.text());
  const text = s.text();
  assert.match(text, /^ {2}▸ migrations apply t\/r main@[0-9a-f]{7}$/m);
  assert.match(text, /file {9}db\/002_things\.sql {2}\(\d+ lines, \d+ bytes, sha256 [0-9a-f]{12}\) as merged on main/);
  assert.match(text, /· table public\.things {3}\[now: does not hold\]/);
  assert.match(text, /! earlier migrations are not cleared yet: db\/001_old\.sql/);
  assert.match(text, /\| create table public\.things/);
  assert.match(text, /\| select 1;/, 'to the last line');
  assert.equal(s.asked.length, 2);
  assert.equal(text.match(/Dry run passed/g).length, 1, 'the short screen is not repeated');

  const unseen = await setup({ files: { 'db/002_things.sql': long } });
  assert.equal(await unseen.apply(), 0);
  assert.doesNotMatch(unseen.text(), /create table|sha256/, 'without v neither is shown');
});

test('plan needs no terminal, asks nothing, applies nothing and records nothing', async () => {
  const s = await setup({ interactive: false });
  assert.equal(await s.plan(), 0, s.text());
  assert.deepEqual(s.supabase.requests.map((r) => r.kind), ['check', 'check', 'dry-run']);
  assert.match(s.text(), /^▸ migrations apply t\/r main@[0-9a-f]{7}$/m);
  assert.match(s.text(), new RegExp(`target {7}Supabase project ${PROJECT} \\(production\\)`));
  assert.match(s.text(), /dry run {6}passed in one transaction, rolled back/);
  assert.match(s.text(), /deletes {6}no data\n {2}changes {6}no data$/m);
  assert.match(s.text(), /· plan only: nothing applied, nothing recorded\./);
  assert.deepEqual(s.asked, []);
  assert.equal((await s.clearances()).size, 0);
  assert.equal(existsSync(LOCK(s.deps)), false);
});

test('a failed dry run stops before the owner is asked; without a terminal only its first line is shown', async () => {
  const message = 'ERROR:  23505: duplicate key value violates unique constraint "x"\nDETAIL:  Key (email)=(someone@example.com) already exists.';
  const s = await setup({ api: { dryMessage: message } });
  assert.equal(await s.apply(), 1);
  assert.match(s.text(), /✗ dry run failed \(rolled back; nothing changed\): Failed to run sql query: ERROR: {2}23505: duplicate key[^\n]*\nDETAIL: {2}Key \(email\)=\(someone@example\.com\)/, 'in the owner\'s terminal the whole message is shown');
  assert.deepEqual(s.asked, []);
  assert.deepEqual(s.supabase.of('apply'), []);

  const quiet = await setup({ api: { dryMessage: message }, interactive: false });
  assert.equal(await quiet.plan(), 1);
  assert.match(quiet.text(), /✗ dry run failed \(rolled back; nothing changed\): Failed to run sql query: ERROR: {2}23505: duplicate key value violates unique constraint "x"$/m);
  assert.doesNotMatch(quiet.text(), /someone@example\.com/, 'row data in Postgres detail lines stays out of a session\'s transcript');
});

test('a file with its own COMMIT is refused by the dry run, with the reason', async () => {
  const s = await setup({ api: { dryMessage: 'ERROR:  0A000: EXECUTE of transaction commands is not implemented' } });
  assert.equal(await s.apply(), 1);
  assert.match(s.text(), /The file has its own COMMIT, ROLLBACK or END; the dry run refuses those/);
  assert.deepEqual(s.supabase.of('apply'), []);
});

test('post-conditions that do not hold at the end of the dry run block the apply', async () => {
  const s = await setup({ api: { facts: [FACTS[0], { ...FACTS[1], afterDry: false }] } });
  assert.equal(await s.apply(), 1);
  assert.match(s.text(), /✗ the dry run ran the migration, but these post-conditions do not hold after it \(rolled back; nothing changed\):\n {4}✗ no-access anon,authenticated public\.things/);
  assert.deepEqual(s.asked, []);
  assert.deepEqual(s.supabase.of('apply'), []);
});

test('a dry run that cannot succeed inside a transaction is skipped, and says why', async () => {
  const s = await setup({ files: { 'db/002_things.sql': `${THINGS}create index concurrently things_i on public.things (id);\n` } });
  assert.equal(await s.apply(), 0, s.text());
  assert.match(s.text(), /! No dry run, so ship cannot tell what it deletes: the file uses CONCURRENTLY, which cannot run inside a transaction/);
  assert.match(s.text(), /! If it fails, part of it may stay in the database/);
  assert.deepEqual(s.supabase.of('dry-run'), []);
});

test('conditions that already hold: the SQL is not run, the owner is told so, and the proof is only "verified"', async () => {
  const s = await setup({ api: { facts: FACTS.map((f) => ({ ...f, before: true })) } });
  assert.equal(await s.apply(), 0, s.text());
  assert.deepEqual(s.supabase.of('apply'), []);
  assert.deepEqual(s.supabase.of('dry-run'), []);
  const text = s.text();
  assert.match(text, /✓ Already in the database: nothing will be run/);
  assert.match(text, /! Ship did not run it\. Say yes only if you know it was applied/);
  assert.doesNotMatch(text, /Dry run|deleted|✓ Applied/);
  assert.deepEqual(s.asked, ['  Record it as already there?  Y/N  › ']);
  assert.match(text, /✓ Cleared for deploy \(found in place, not run by ship\)/);
  assert.equal((await s.clearances()).get('db/002_things.sql').kind, 'verified');

  const declined = await setup({ api: { facts: FACTS.map((f) => ({ ...f, before: true })) }, answers: ['v', 'n'] });
  assert.equal(await declined.apply(), 1);
  assert.match(declined.text(), /▸ migrations record /);
  assert.match(declined.text(), /will run {5}nothing: the SQL is NOT run; the proof is only recorded/);
  assert.match(declined.text(), /· Cancelled\. Nothing was changed\./);
  assert.equal((await declined.clearances()).size, 0);
});

test('a lost answer is recoverable: the re-run finds the conditions holding and records a real "applied"', async () => {
  const s = await setup({ api: { applyThrows: 1, appliedAnyway: true } });
  assert.equal(await s.apply(), 0, s.text());
  assert.match(s.text(), /✗ apply: no answer from the Supabase API \(TypeError\); the migration may or may not have run/);
  assert.match(s.text(), /! the apply got no answer .*but every post-condition holds in the database now/);
  assert.equal((await s.clearances()).get('db/002_things.sql').kind, 'applied');

  // The answer was lost AND the proof could not be recorded in the same run (the database was
  // unreadable): the next run sees an open attempt and the conditions holding.
  const t = await setup({ api: { applyThrows: 1, appliedAnyway: true }, answers: ['y', 'y'] });
  const real = t.deps.fetch;
  let afterApply = false;
  t.deps.fetch = async (url, init) => {
    const q = JSON.parse(init.body).query;
    if (q === THINGS) afterApply = true;
    else if (afterApply && q.startsWith('begin read only')) throw new TypeError('fetch failed');
    return real(url, init);
  };
  assert.equal(await t.apply(), 1);
  assert.match(t.text(), /✗ no answer to the apply, and the post-conditions do not all hold \(some could not be read\)/);
  assert.equal((await t.clearances()).size, 0);
  t.deps.fetch = real;
  t.lines.length = 0;
  assert.equal(await t.apply(), 0, t.text());
  assert.match(t.text(), /· Ship sent it before \(owner@laptop, .*\) and got no answer/);
  assert.doesNotMatch(t.text(), /Ship did not run it/);
  assert.equal(t.asked.at(-1), '  Record it as applied?  Y/N  › ');
  assert.equal((await t.clearances()).get('db/002_things.sql').kind, 'applied', 'ship sent the file, so this is an applied, not a verified');
  assert.deepEqual(t.supabase.of('apply').length, 1, 'the SQL was not sent a second time');
});

test('an apply with no answer and nothing visible yet may still be running: the message says so and a re-run needs "apply again"', async () => {
  const s = await setup({ api: { applyThrows: 1, appliedAnyway: false }, answers: ['y', 'y', 'apply again'] });
  assert.equal(await s.apply(), 1);
  assert.match(s.text(), /✗ no answer to the apply, and the post-conditions do not all hold: the statement may still be running or may yet commit\. Do not run it again for now: look at pg_stat_activity first\./);
  assert.doesNotMatch(s.text(), /Running the command again is safe/, 'with no answer, a re-run is not known to be safe');
  assert.equal((await s.clearances()).size, 0);

  s.lines.length = 0;
  assert.equal(await s.apply(), 1);
  assert.match(s.text(), /! Sent before \(owner@laptop, .*\) and never answered: it may still be running, or be in already/);
  assert.equal(s.asked.at(-1), '  Send it again?  Type "apply again"  › ');
  assert.match(s.text(), /· Cancelled: only "apply again" goes on\. Nothing was changed\./, 'a y is not enough');
  assert.equal(s.supabase.of('apply').length, 1);

  s.lines.length = 0;
  assert.equal(await s.apply(), 0, s.text());
  assert.equal(s.supabase.of('apply').length, 2, 'only after the owner typed "apply again"');
  assert.equal((await s.clearances()).get('db/002_things.sql').kind, 'applied');
});

test('an apply Postgres refused changes nothing: nothing holds, nothing is cleared, a re-run is safe', async () => {
  const s = await setup({ api: { applyStatus: 400 } });
  assert.equal(await s.apply(), 1);
  assert.match(s.text(), /✗ apply refused: HTTP 400: Failed to run sql query: ERROR: {2}42P07/);
  assert.match(s.text(), /✗ Postgres refused the file and the database is as it was before: nothing took effect and nothing was cleared\. Running the command again is safe\./);
  assert.equal((await s.clearances()).size, 0);
  assert.equal(await unsettledAttempt(s.deps.stateRoot, 't/r', 'db/002_things.sql', await sha(s)), null, 'a refusal settles the attempt');
});

test('a refusal followed by "everything holds" is not recorded: someone else changed the database, or the file commits part of itself', async () => {
  const s = await setup({ api: { applyStatus: 400, refusalCommits: true } });
  assert.equal(await s.apply(), 1);
  assert.match(s.text(), /✗ Postgres refused the file, yet every post-condition holds\. .* Not recorded; inspect the database\./);
  assert.doesNotMatch(s.text(), /✓ cleared for deploy/);
  assert.equal((await s.clearances()).size, 0);
});

test('the database changing between the plan and the answer cancels the run', async () => {
  const s = await setup({ onAsk: () => { s.supabase.state.applied = true; } });
  assert.equal(await s.apply(), 1);
  assert.match(s.text(), /✗ the database changed \(or could not be read\) between the plan and your answer/);
  assert.deepEqual(s.supabase.of('apply'), []);
  assert.equal((await s.clearances()).size, 0);
});

test('a refused token, an unreachable API, a half-readable one and an unreadable credentials file stop before anything is sent', async () => {
  const denied = await setup({ api: { denyToken: true } });
  assert.equal(await denied.apply(), 1);
  assert.match(denied.text(), /✗ the Supabase API refused the token \(HTTP 401: Unauthorized\); check SUPABASE_ACCESS_TOKEN in the credentials file\. Nothing was changed\./);
  assert.deepEqual(denied.asked, []);

  const down = await setup({ api: { unreachable: true } });
  assert.equal(await down.apply(), 1);
  assert.match(down.text(), /✗ could not read 2 of 2 post-conditions from the Supabase API \(no answer from the Supabase API \(TypeError\)\)\. Nothing was changed\./);

  const flaky = await setup();
  const real = flaky.deps.fetch;
  let reads = 0;
  flaky.deps.fetch = async (url, init) => {
    if (JSON.parse(init.body).query.startsWith('begin read only') && ++reads === 2) throw new TypeError('fetch failed');
    return real(url, init);
  };
  assert.equal(await flaky.apply(), 1);
  assert.match(flaky.text(), /✗ could not read 1 of 2 post-conditions from the Supabase API/);
  assert.deepEqual(flaky.supabase.of('apply'), [], 'one probe that did not answer is not "does not hold"');
  assert.deepEqual(flaky.supabase.of('dry-run'), []);

  const noFile = await setup();
  noFile.deps.readCredentials = async () => { throw new Error('/unused/creds.env: SUPABASE_ACCESS_TOKEN is missing or empty'); };
  assert.equal(await noFile.apply(), 1);
  assert.match(noFile.text(), /✗ cannot read the Supabase token \(SUPABASE_ACCESS_TOKEN\) from the credentials file: .*missing or empty/);
  assert.deepEqual(noFile.supabase.requests, []);
});

test('a migration that declares no post-conditions cannot be applied by ship', async () => {
  const s = await setup({ files: { 'db/002_things.sql': 'create table public.things (id uuid);\n' } });
  assert.equal(await s.apply(), 2);
  assert.match(s.text(), /✗ db\/002_things\.sql declares no post-conditions, so nothing could prove it worked\./);
  assert.match(s.text(), /ship migrations ack/);
  assert.deepEqual(s.supabase.requests, []);
});

test('post-conditions can sit in a .verify file next to the migration, and a bad declaration names its line', async () => {
  const facts = [FACTS[0], { ...FACTS[1], label: 'no-access anon public.things' }];
  const beside = await setup({ files: { 'db/002_things.sql': 'create table public.things (id uuid);\n', 'db/002_things.verify': '# the table\nship:verify table public.things   -- notes after the form are fine\n-- ship:verify no-access anon public.things\n' }, api: { facts }, answers: ['v', 'y'] });
  assert.equal(await beside.apply(), 0, beside.text());
  assert.match(beside.text(), /post-conditions \(declared in db\/002_things\.sql and db\/002_things\.verify\):/);
  assert.equal((await beside.clearances()).get('db/002_things.sql').checks, 2);

  const bad = await setup({ files: { 'db/002_things.sql': '-- ship:verify table things\n-- ship:verify frobnicate x\n-- ship:verify sql 1 = 1; drop table x\n-- ship:verify sql false), true) as ok, (select 1\n' } });
  assert.equal(await bad.apply(), 2);
  assert.match(bad.text(), /✗ db\/002_things\.sql line 1: not a valid table target: table things/);
  assert.match(bad.text(), /✗ db\/002_things\.sql line 2: unknown condition: frobnicate x/);
  assert.match(bad.text(), /✗ db\/002_things\.sql line 3: a sql condition is one expression/);
  assert.match(bad.text(), /✗ db\/002_things\.sql line 4: a sql condition needs balanced parentheses/);
  assert.deepEqual(bad.supabase.requests, []);
});

test('a file that is already proven is left alone, with no network; a changed file is flagged', async () => {
  const s = await setup();
  assert.equal(await s.apply(), 0);
  s.supabase.requests.length = 0;
  s.asked.length = 0;
  assert.equal(await s.apply(), 0);
  assert.match(s.text(), /✓ db\/002_things\.sql: already applied and proven \(2 post-conditions, owner@laptop, /);
  assert.deepEqual(s.supabase.requests, []);
  assert.deepEqual(s.asked, []);
  assert.doesNotMatch(s.text(), /has changed since/);

  // main later gets a different file under the same name
  const edited = await setup({ files: { 'db/002_things.sql': `${THINGS}-- edited later\n` } });
  const { addProof } = await import('../lib/state.mjs');
  await addProof(edited.deps.stateRoot, 't/r', { kind: 'applied', file: 'db/002_things.sql', by: 'owner@laptop', sha256: await sha(edited), mainSha: 'a'.repeat(40), checks: 2 });
  assert.equal(await edited.apply(), 0);
  assert.match(edited.text(), /! the file on main has changed since: it was sha256 [0-9a-f]{12}, it is [0-9a-f]{12} now\. Nothing was applied/);
});

test('a bare ack is upgraded to proof, and proof is never overwritten by a later ack', async () => {
  const s = await setup();
  await addAcks(s.deps.stateRoot, 't/r', ['db/002_things.sql']);
  assert.equal((await s.clearances()).get('db/002_things.sql').kind, 'ack');
  assert.equal(await s.apply(), 0, s.text());
  assert.equal((await s.clearances()).get('db/002_things.sql').kind, 'applied');
  await addAcks(s.deps.stateRoot, 't/r', ['db/002_things.sql']);
  assert.equal((await s.clearances()).get('db/002_things.sql').kind, 'applied');
});

test('refusals that change nothing: a file not on main, a repository without migrations.apply, no file name', async () => {
  const s = await setup();
  assert.equal(await s.apply('db/099_nope.sql'), 2);
  assert.match(s.text(), /✗ db\/099_nope\.sql: not a migration on t\/r main@[0-9a-f]{7}/);

  const plain = await setup({ config: CONFIG() });
  assert.equal(await plain.apply(), 2);
  assert.match(plain.text(), /✗ t\/r: ship\.config\.mjs has no migrations\.apply, so ship does not know which database db\/002_things\.sql belongs to; apply it yourself and clear it with ship migrations ack/);

  await assert.rejects(runMigrationsApply({ cwd: s.work, file: null, deps: s.deps }), UsageError);
  for (const x of [s, plain]) assert.deepEqual(x.supabase.requests, []);
});

test('another run sending the same file while this prompt is open cancels this run: the "apply again" gate cannot be skipped', async () => {
  const s = await setup({ onAsk: async () => { await recordAttempt(s.deps.stateRoot, 't/r', { file: 'db/002_things.sql', sha256: await sha(s), by: 'owner@other-terminal' }); } });
  assert.equal(await s.apply(), 1);
  assert.match(s.text(), /✗ another run sent or settled this file while you were deciding/);
  assert.deepEqual(s.supabase.of('apply'), []);
  assert.equal((await s.clearances()).size, 0);
});

const TWO_BLOCKS = `-- ship:verify table public.things
begin;
create table public.things (id uuid primary key);
commit;
begin;
update public.things set id = id;
commit;
`;
const ONE_BLOCK = `-- ship:verify table public.things
begin;
create table public.things (id uuid primary key);
commit;
notify pgrst, 'reload schema';
`;
const THINGS_FACT = [{ label: 'table public.things', match: "to_regclass('public.things') is not null", before: false, after: true }];

test('a file with several transaction blocks is not called atomic: a refusal keeps the attempt open and never says "safe"', async () => {
  const s = await setup({ files: { 'db/002_things.sql': TWO_BLOCKS }, api: { facts: THINGS_FACT, applyStatus: 400 } });
  assert.equal(await s.apply(), 1);
  assert.match(s.text(), /! If it fails, part of it may stay in the database/);
  assert.match(s.text(), /✗ Postgres refused the file, and it is not a single transaction, so part of it may have committed\./);
  assert.doesNotMatch(s.text(), /safe/);
  assert.ok(await unsettledAttempt(s.deps.stateRoot, 't/r', 'db/002_things.sql', TWO_BLOCKS && (await import('node:crypto')).createHash('sha256').update(TWO_BLOCKS).digest('hex')), 'the attempt stays open');
});

test('a file that is one begin…commit block is atomic: the refusal is a safe one', async () => {
  const s = await setup({ files: { 'db/002_things.sql': ONE_BLOCK }, api: { facts: THINGS_FACT, applyStatus: 400 } });
  assert.equal(await s.apply(), 1);
  assert.match(s.text(), /✓ If it fails, nothing is changed/);
  assert.match(s.text(), /Running the command again is safe\./);
});

test('a file with effects that survive a rollback is not dry-run, and says why; a lone SET of a timeout is dropped from the dry run', async () => {
  const s = await setup({ files: { 'db/002_things.sql': `-- ship:verify table public.things\ncreate table public.things (id int);\nselect setval('public.things_id_seq', 1, false);\n` }, api: { facts: THINGS_FACT } });
  assert.equal(await s.apply(), 0, s.text());
  assert.match(s.text(), /! No dry run, so ship cannot tell what it deletes: the file uses setval \(a sequence value is not rolled back\)/);
  assert.match(s.text(), /! If it fails, part of it may stay/, 'without a dry run a refusal cannot be called safe');
  assert.deepEqual(s.supabase.of('dry-run'), []);

  const dump = await setup({ files: { 'db/002_things.sql': `-- ship:verify table public.things\nSET statement_timeout = 0;\nSET lock_timeout = 0;\ncreate table public.things (id int);\n` }, api: { facts: THINGS_FACT } });
  assert.equal(await dump.apply(), 0, dump.text());
  const dry = dump.supabase.of('dry-run')[0].sql;
  assert.doesNotMatch(dry.split('execute')[1], /lock_timeout|statement_timeout/, 'the file cannot switch off the dry run\'s limits');
  assert.equal(dump.supabase.of('apply')[0].sql.includes('SET lock_timeout = 0;'), true, 'the apply is the file as it is');
});

test('a request that never left this machine settles its attempt and leaves nothing to warn about', async () => {
  const s = await setup({ api: { applyThrows: 1, applyThrowsCode: 'ECONNREFUSED' }, answers: ['y', 'y'] });
  assert.equal(await s.apply(), 1);
  assert.match(s.text(), /✗ the request never left this machine \(no answer from the Supabase API \(ECONNREFUSED\)\): nothing was sent and nothing was changed\./);
  assert.equal(await unsettledAttempt(s.deps.stateRoot, 't/r', 'db/002_things.sql', await sha(s)), null);
  s.lines.length = 0;
  assert.equal(await s.apply(), 0, s.text());
  assert.doesNotMatch(s.text(), /Sent before/);
});

test('a refusal of a later send does not close an earlier send that may still be running', async () => {
  const s = await setup({ api: { applyThrows: 1 }, answers: ['y', 'apply again'] });
  assert.equal(await s.apply(), 1); // first send: no answer, attempt open
  // second send (apply again): Postgres refuses it because the first one committed meanwhile
  s.supabase.state.applied = false;
  const inner = s.deps.fetch;
  s.deps.fetch = async (url, init) => {
    const q = JSON.parse(init.body).query;
    if (q === THINGS) { s.supabase.state.applied = true; return new Response(JSON.stringify({ message: 'Failed to run sql query: ERROR:  42P07: relation "things" already exists' }), { status: 400 }); }
    return inner(url, init);
  };
  s.lines.length = 0;
  assert.equal(await s.apply(), 1);
  assert.ok(await unsettledAttempt(s.deps.stateRoot, 't/r', 'db/002_things.sql', await sha(s)), 'the first attempt is still open');
});

test('recording a file found in place stops when the conditions no longer hold at that moment', async () => {
  const facts = FACTS.map((f) => ({ ...f, before: true, after: false }));
  const s = await setup({ api: { facts } });
  const inner = s.deps.fetch;
  let reads = 0;
  s.deps.fetch = async (url, init) => {
    // two reads for the plan, two under the lock; the table disappears before the one that decides
    if (JSON.parse(init.body).query.startsWith('begin read only') && ++reads === 5) s.supabase.state.applied = true;
    return inner(url, init);
  };
  assert.equal(await s.apply(), 1);
  assert.match(s.text(), /✗ the conditions no longer hold, so nothing was recorded:\n {4}✗ table public\.things/);
  assert.equal((await s.clearances()).size, 0);
  assert.doesNotMatch(s.text(), /applied, but NOT cleared/);
});

test('the owner is told what the dry run saw deleted and changed', async () => {
  const effects = { tables: [{ name: 'public.old', rows: 120 }], columns: ['public.things.note'], deleted: [{ name: 'public.a', rows: 1 }], updated: [{ name: 'public.b', rows: 312 }] };
  const s = await setup({ api: { effects }, answers: ['v', 'n'] });
  assert.equal(await s.apply(), 1);
  assert.match(s.text(), /^ {2}! Deletes data: table public\.old \(about 120 rows\),\n {4}column public\.things\.note, 1 row of public\.a$/m);
  assert.match(s.text(), /^ {2}· Changes data: 312 rows of public\.b$/m);
  assert.doesNotMatch(s.text(), /No data is deleted/);
  assert.match(s.text(), /^ {2}deletes {6}table public\.old \(about 120 rows\), column public\.things\.note, 1 row of public\.a\n {2}changes {6}312 rows of public\.b$/m);
});

test('a migration whose comments put the code first is asked about', async () => {
  const s = await setup({ files: { 'db/002_things.sql': `-- Adds it.\n--\n-- Code first: the old app breaks on it.\n${THINGS}` }, answers: ['n'] });
  assert.equal(await s.apply(), 1);
  assert.match(s.text(), /^ {2}! Is the new code live\? The file says: Code first: the old app breaks on it$/m);
});

test('keys pressed before the question are no answer to it; the next ones are, and an end of input is none', async () => {
  const terminal = () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let shown = '';
    output.on('data', (b) => { shown += b; });
    return { input, output, asked: () => waitUntil(() => shown.includes('Go? ')) };
  };
  const early = terminal();
  early.input.write('y\ry');
  const answer = askOnTty('Go? ', early);
  await early.asked();
  early.input.write('n\r');
  assert.equal(await answer, 'n');

  const closed = terminal();
  closed.input.end();
  assert.equal(await askOnTty('Go? ', closed), '');
});

// verify-replay: the post-conditions read back from a replay database that has just run the file.

// A stand-in for psql that answers each probe from `facts`: label → true, false, an error line, or
// an Error that is thrown (no answer). `sent` lists the labels in the order they were read.
function replay(facts) {
  const sent = [];
  const query = async (sql) => {
    const label = /'label', '((?:[^']|'')*)'/.exec(sql)[1].replaceAll("''", "'");
    sent.push(label);
    const fact = facts[label];
    if (fact instanceof Error) throw fact;
    if (typeof fact === 'string') return { status: 400, body: { message: `${fact}\nCONTEXT: SQL statement` } };
    return { status: 400, body: { message: `ERROR:  CHECK_OK ${JSON.stringify([{ label, ok: fact === true }])}\nCONTEXT: PL/pgSQL function inline_code_block line 1 at RAISE` } };
  };
  return { sent, query };
}

async function verifyReplay(files, facts = {}, file = 'db/002_things.sql') {
  const dir = await tempDir('replay-');
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(dir, name, '..'), { recursive: true });
    await writeFile(join(dir, name), text);
  }
  const lines = [];
  const db = replay(facts);
  const code = await runVerifyReplay({ cwd: dir, file, deps: { out: (l) => lines.push(l), query: db.query } });
  return { code, text: lines.join('\n'), sent: db.sent, dir };
}

const ARRAY_IN_ANY = "sql 'q' = any((select proargnames from pg_proc where oid = to_regprocedure('public.find(text)')))";
const ROWS = 'sql exists (select 1 from public.things)';

test('verify-replay passes when every declared post-condition holds on the replay', async () => {
  const r = await verifyReplay({ 'db/002_things.sql': THINGS }, { 'table public.things': true, 'no-access anon,authenticated public.things': true });
  assert.equal(r.code, 0, r.text);
  assert.equal(r.text, '✓ db/002_things.sql: 2 post-condition(s) hold on the replay');
  assert.deepEqual(r.sent, ['table public.things', 'no-access anon,authenticated public.things']);
});

test('verify-replay fails on a condition that errors or does not hold, named by its line', async () => {
  const sql = `-- ship:verify table public.things\n-- ship:verify ${ARRAY_IN_ANY}\n-- ship:verify ${ROWS}\ncreate table public.things (id int);\n`;
  const r = await verifyReplay({ 'db/002_things.sql': sql }, { 'table public.things': true, [ARRAY_IN_ANY]: 'ERROR:  malformed array literal: "q"', [ROWS]: false });
  assert.equal(r.code, 1);
  assert.deepEqual(r.sent, ['table public.things', ARRAY_IN_ANY, ROWS], 'every condition is read, not only up to the first failure');
  const lines = r.text.split('\n');
  assert.equal(lines[0], `✗ db/002_things.sql line 2: ${ARRAY_IN_ANY}   [error: ERROR:  malformed array literal: "q"]`);
  assert.equal(lines[1], `✗ db/002_things.sql line 3: ${ROWS}   [does not hold]`);
  assert.match(r.text, /errors in ship migrations apply too, after the file has already committed on production/);
  assert.match(r.text, /a check on table rows must also hold on an empty table \(write it as `not exists \(<rows still to convert>\)`\)/);
  assert.doesNotMatch(r.text, /table public\.things {3}/, 'a condition that holds is not listed');
});

test('verify-replay fails on what ship migrations apply refuses, before reading anything', async () => {
  const unparsable = await verifyReplay({ 'db/002_things.sql': '-- ship:verify function public.find\n-- ship:verify sql $1 = 1\nselect 1;\n' });
  assert.equal(unparsable.code, 1);
  assert.match(unparsable.text, /^✗ db\/002_things\.sql line 1: not a valid function target: function public\.find\n✗ db\/002_things\.sql line 2: a sql condition is one expression/);
  assert.match(unparsable.text, /ship migrations apply refuses a declaration it cannot read/);
  assert.deepEqual(unparsable.sent, []);

  const none = await verifyReplay({ 'db/002_things.sql': 'create table public.things (id int);\n' });
  assert.equal(none.code, 1);
  assert.match(none.text, /^✗ db\/002_things\.sql declares no post-conditions, so ship migrations apply refuses it\. .* or put them in db\/002_things\.verify\.$/);
  assert.deepEqual(none.sent, []);
});

test('verify-replay reads a .verify file beside the migration as apply does', async () => {
  const r = await verifyReplay({ 'db/002_things.sql': 'create table public.things (id int);\n', 'db/002_things.verify': '# the table\nship:verify table public.things\nship:verify rls public.things\n' }, { 'table public.things': true, 'rls public.things': false });
  assert.equal(r.code, 1);
  assert.match(r.text, /^✗ db\/002_things\.verify line 3: rls public\.things {3}\[does not hold\]/);
  const bad = await verifyReplay({ 'db/002_things.sql': '-- ship:verify table public.things\n', 'db/002_things.verify': 'ship:verify table things\n' });
  assert.equal(bad.code, 1);
  assert.match(bad.text, /^✗ db\/002_things\.verify line 1: not a valid table target/);
});

test('verify-replay fails when the replay cannot be read or the file is not there', async () => {
  const down = await verifyReplay({ 'db/002_things.sql': THINGS }, { 'table public.things': new OutcomeUnknown('psql: error: connection to server on socket "/nowhere/.s.PGSQL.5432" failed') });
  assert.equal(down.code, 1);
  assert.match(down.text, /^✗ could not read the replay database: psql: error: connection to server/);
  const missing = await verifyReplay({}, {}, 'db/009_gone.sql');
  assert.equal(missing.code, 1);
  assert.match(missing.text, /^✗ cannot read db\/009_gone\.sql: ENOENT/);
  await assert.rejects(verifyReplay({}, {}, 'db/002_things.verify'), UsageError);
  await assert.rejects(verifyReplay({}, {}, ''), UsageError);
});

test('psqlQuery sends the SQL on stdin and answers a psql error as the Supabase API does', async () => {
  const bin = await tempDir('psql-');
  const fake = (exit, stderr) => writeFile(join(bin, 'psql'), `#!/bin/sh\necho "$@" > "${bin}/args"\ncat > "${bin}/stdin"\nprintf '%s' '${stderr}' >&2\nexit ${exit}\n`).then(() => chmod(join(bin, 'psql'), 0o755));
  const env = { PATH: `${bin}:/usr/bin:/bin` };

  await fake(3, 'psql:<stdin>:2: NOTICE:  a notice first\npsql:<stdin>:2: ERROR:  CHECK_OK [{"label":"x","ok":true}]\nCONTEXT:  PL/pgSQL');
  const answer = await psqlQuery('begin read only;\nselect 1;', { env });
  assert.deepEqual(answer, { status: 400, body: { message: 'ERROR:  CHECK_OK [{"label":"x","ok":true}]\nCONTEXT:  PL/pgSQL' } });
  assert.equal(await readFile(join(bin, 'stdin'), 'utf8'), 'begin read only;\nselect 1;');
  assert.equal((await readFile(join(bin, 'args'), 'utf8')).trim(), '-X -q -v ON_ERROR_STOP=1 -f -');

  await fake(0, '');
  assert.deepEqual(await psqlQuery('select 1;', { env }), { status: 200, body: [] });
  await fake(2, 'psql: error: connection to server on socket "/nowhere/.s.PGSQL.5432" failed: No such file or directory\nmore');
  await assert.rejects(psqlQuery('select 1;', { env }), (e) => e instanceof OutcomeUnknown && /^psql: error: connection to server/.test(e.message) && !/more/.test(e.message));
  await rm(join(bin, 'psql'));
  // Only the emptied folder on PATH: a CI runner has a real psql in /usr/bin.
  await assert.rejects(psqlQuery('select 1;', { env: { PATH: bin } }), (e) => e instanceof OutcomeUnknown && /ENOENT/.test(e.message));
});

// The same through a real Postgres, where one is installed: a check step on the replay calls
// ship from its PATH, psql reads the PG* variables, and a condition that raises fails as one.
const POSTGRES = ['initdb', 'pg_ctl', 'psql'].every((b) => spawnSync('sh', ['-c', `command -v ${b}`]).status === 0);
test('a check step runs ship migrations verify-replay against a real replay database', { skip: !POSTGRES && 'no initdb, pg_ctl and psql on PATH', timeout: 120_000 }, async (t) => {
  const pg = await mkdtemp('/tmp/ship-pg-'); // short: a unix socket path has a length limit
  const env = { ...process.env, LC_ALL: process.env.LC_ALL && process.env.LC_ALL !== 'C' ? process.env.LC_ALL : 'en_US.UTF-8' };
  execFileSync('initdb', ['-D', join(pg, 'data'), '-U', 'postgres', '--auth=trust'], { env, stdio: 'ignore' });
  execFileSync('pg_ctl', ['-D', join(pg, 'data'), '-o', `-p 55433 -k ${pg} -c listen_addresses=''`, '-l', join(pg, 'log'), '-w', 'start'], { env, stdio: 'ignore' });
  t.after(async () => {
    spawnSync('pg_ctl', ['-D', join(pg, 'data'), '-m', 'immediate', 'stop'], { env, stdio: 'ignore' });
    await rm(pg, { recursive: true, force: true });
  });
  const work = await tempDir('replay-');
  await mkdir(join(work, 'db'));
  await writeFile(join(work, 'db', '002_things.sql'), [
    '-- ship:verify table public.things',
    `-- ship:verify ${ARRAY_IN_ANY}`,
    `-- ship:verify ${ROWS}`,
    "-- ship:verify sql 'q' = any(array(select unnest(proargnames) from pg_proc where oid = to_regprocedure('public.find(text)')))",
    'create table public.things (id int);',
    "create function public.find(q text) returns setof int language sql stable set statement_timeout to '2s' as $$ select id from public.things $$;",
    '',
  ].join('\n'));
  await writeFile(join(work, 'db', '003_more.sql'), '-- ship:verify column public.things.note\n-- ship:verify sql not exists (select 1 from public.things where note is null)\nalter table public.things add column note text;\n');
  const step = (command, pgEnv = { PGHOST: pg, PGPORT: '55433', PGUSER: 'postgres', PGDATABASE: 'postgres' }) => run(command, { cwd: work, env: buildEnv(pgEnv), logFile: join(work, 'log'), tailLines: 20 });

  const failing = await step('psql -X -q -v ON_ERROR_STOP=1 -f db/002_things.sql && ship migrations verify-replay db/002_things.sql');
  assert.equal(failing.code, 1, failing.tail.join('\n'));
  assert.match(failing.tail.join('\n'), /^✗ db\/002_things\.sql line 2: sql 'q' = any\(\(select .*\[error: ERROR: {2}malformed array literal: "q"\]\n✗ db\/002_things\.sql line 3: sql exists \(select 1 from public\.things\) {3}\[does not hold\]\n/m);

  const passing = await step('psql -X -q -v ON_ERROR_STOP=1 -f db/003_more.sql && ship migrations verify-replay db/003_more.sql');
  assert.equal(passing.code, 0, passing.tail.join('\n'));
  assert.ok(passing.tail.includes('✓ db/003_more.sql: 2 post-condition(s) hold on the replay'), passing.tail.join('\n'));

  const unreachable = await step('ship migrations verify-replay db/003_more.sql', { PGHOST: join(pg, 'nowhere'), PGPORT: '55433', PGUSER: 'postgres' });
  assert.equal(unreachable.code, 1);
  assert.match(unreachable.tail.join('\n'), /✗ could not read the replay database: psql: error: connection to server/);
});
