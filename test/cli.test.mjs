import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { usageLines } from '../lib/cli.mjs';
import { PLAIN_SCREEN } from '../lib/screen.mjs';

const BIN = fileURLToPath(new URL('../bin/ship.mjs', import.meta.url));
const ship = (...args) => promisify(execFile)(process.execPath, [BIN, ...args], { timeout: 20_000 })
  .then((r) => ({ code: 0, ...r }), (e) => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }));

test('an unknown flag of ship deploy is named, its usage is printed, and it exits 2', { timeout: 30_000 }, async () => {
  const r = await ship('deploy', '--nope');
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /^✗ ship deploy: .*--nope/);
  assert.match(r.stdout, /^ship deploy \[<deployable>…\] \[--dry-run\] \[--redeploy\] {3,}deploy what changed on main since it went live\n$/);
});

test('--redeploy without a name is a usage error; the usage lists ship deploy', { timeout: 30_000 }, async () => {
  const r = await ship('deploy', '--redeploy');
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /^✗ ship deploy: --redeploy needs deployable names\n$/);
  assert.match(r.stdout, /^ship deploy \[<deployable>…\] \[--dry-run\] \[--redeploy\] {3,}deploy what changed/);
  assert.match((await ship()).stdout, /ship deploy \[<deployable>…\] \[--dry-run\] \[--redeploy\]/);
});

// Every usage error reads the same: the problem on stderr, the command's usage line on stdout, exit 2.
const usageError = async (args, problem, usage, { lines = 1 } = {}) => {
  const r = await ship(...args);
  assert.equal(r.code, 2, `ship ${args.join(' ')}: ${r.stderr}`);
  assert.match(r.stderr, new RegExp(`^✗ ship ${problem}.*\n$`), `ship ${args.join(' ')}`);
  assert.match(r.stdout, usage, `ship ${args.join(' ')}`);
  if (lines) assert.equal(r.stdout.trimEnd().split('\n').length, lines, 'the usage of that command only');
};

test('ship check: a bad flag or an extra argument is a usage error, exit 2', { timeout: 30_000 }, async () => {
  const usage = /^ship check \[--pr <number>\] \[--github \| --cloudflare\] {3,}check a pull request/;
  await usageError(['check', '--github', '--cloudflare'], 'check: --github and --cloudflare cannot go together', usage);
  await usageError(['check', '--nope'], 'check: .*--nope', usage);
  await usageError(['check', '42'], 'check: .*42', usage);
  await usageError(['check', '--pr'], 'check: .*--pr', usage);
});

test('ship run-groups needs the groups, and main and the head unless it is handed the config and the files', { timeout: 30_000 }, async () => {
  const usage = /^ship run-groups --groups <a,b> --main <sha> --head <sha> {3,}run check groups/;
  const problem = 'run-groups: needs --groups, and --main and --head \\(or --config and --files in their place\\)';
  await usageError(['run-groups'], problem, usage);
  await usageError(['run-groups', '--groups', 'a'], problem, usage);
  await usageError(['run-groups', '--groups', 'a', '--main', 'abc1234'], problem, usage);
  await usageError(['run-groups', '--groups', 'a', '--config', 'c.mjs'], problem, usage);
  await usageError(['run-groups', '--groups', 'a', '--files', 'f'], problem, usage);
  await usageError(['run-groups', '--groups', 'a', '--config', 'c.mjs', '--files', 'f', '--nope'], 'run-groups: .*--nope', usage);
});

test('ship merge needs a pull request number: a missing, malformed or extra argument is a usage error, exit 2', { timeout: 30_000 }, async () => {
  const usage = /^ship merge --pr <number> \[--keep-branch\] {3,}merge a checked pull request/;
  await usageError(['merge'], 'merge: missing --pr <number>', usage);
  await usageError(['merge', '--keep-branch'], 'merge: missing --pr <number>', usage);
  await usageError(['merge', '--pr', 'feat'], 'merge: --pr feat: give a pull request number', usage);
  await usageError(['merge', '--pr', '12', '--admin'], 'merge: .*--admin', usage);
  await usageError(['merge', '--pr', '12', '13'], 'merge: .*13', usage);
});

test('missing arguments and malformed values are usage errors in the same style', { timeout: 60_000 }, async () => {
  const adopt = /^ship adopt --at <sha> /;
  await usageError(['adopt'], 'adopt: missing --at <sha>', adopt);
  await usageError(['adopt', '--all'], 'adopt: missing --at <sha>', adopt);
  await usageError(['adopt', '--at', 'abcdef1'], 'adopt: missing deployable names \\(or --all\\)', adopt);
  await usageError(['adopt', '--at', 'zz', '--all'], 'adopt: --at zz: give a commit sha', adopt);
  await usageError(['adopt', '--at', 'abcdef1', '--all', 'app'], 'adopt: give deployable names or --all, not both', adopt);
  await usageError(['adopt', '--plan', '--all'], 'adopt: --plan takes no other argument', adopt);
  const rollback = /^ship rollback <deployable> /;
  await usageError(['rollback'], 'rollback: missing deployable name', rollback);
  await usageError(['rollback', 'app', '--to', 'zzz'], 'rollback: --to zzz: give a version id', rollback);
  await usageError(['rollback', 'app', '--revert-secrets'], 'rollback: --revert-secrets needs --to <version>', rollback);
  await usageError(['unhold'], 'unhold: missing deployable name', /^ship unhold <deployable> /);
  await usageError(['unhold', '../x'], 'unhold: "../x" is not a deployable name', /^ship unhold <deployable> /);
  await usageError(['migrations', 'ack'], 'migrations ack: missing migration file names', /^ship migrations ack <file>… /);
  await usageError(['migrations', 'apply'], 'migrations apply: missing migration file name', /^ship migrations apply <file> /);
  await usageError(['migrations', 'apply', 'a.sql', 'b.sql'], 'migrations apply: unexpected argument: b.sql', /^ship migrations apply <file> /);
  await usageError(['migrations', 'apply', 'a.sql', '--yes'], 'migrations apply: .*--yes', /^ship migrations apply <file> /);
  await usageError(['migrations', 'apply', 'a.sql', '--dry-run'], 'migrations apply: .*--dry-run', /^ship migrations apply <file> /);
  await usageError(['migrations', 'plan'], 'migrations plan: missing migration file name', /^ship migrations plan <file> /);
  await usageError(['migrations', 'plan', 'a.sql', 'b.sql'], 'migrations plan: unexpected argument: b.sql', /^ship migrations plan <file> /);
  const verifyReplay = /^ship migrations verify-replay <file> {3,}read a migration's post-conditions from a local replay/;
  await usageError(['migrations', 'verify-replay'], 'migrations verify-replay: missing migration file name', verifyReplay);
  await usageError(['migrations', 'verify-replay', 'a.sql', 'b.sql'], 'migrations verify-replay: unexpected argument: b.sql', verifyReplay);
  await usageError(['migrations', 'verify-replay', 'a.verify'], 'migrations verify-replay: a.verify: give a .sql migration file', verifyReplay);
  await usageError(['frobnicate'], 'frobnicate: unknown command', /^usage:\n {2}ship check /, { lines: 0 });
});

test('ship status takes no arguments: an unknown flag or a name is named, its usage is printed, and it exits 2', { timeout: 30_000 }, async () => {
  for (const arg of ['--nope', 'app']) {
    const r = await ship('status', arg);
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, new RegExp(`^✗ ship status: .*${arg}`));
    assert.match(r.stdout, /^ship status {5,}live commit, pending changes, holds per deployable\n$/);
  }
  assert.match((await ship()).stdout, /ship status {5,}live commit/);
});

test('an unknown flag of ship adopt or ship rollback is named, its usage is printed, and it exits 2', { timeout: 30_000 }, async () => {
  const adopt = await ship('adopt', '--nope');
  assert.equal(adopt.code, 2, adopt.stderr);
  assert.match(adopt.stderr, /^✗ ship adopt: .*--nope/);
  assert.match(adopt.stdout, /^ship adopt --at <sha> \(<deployable>…\|--all\) \| --plan {3,}record what is live/);
  const rollback = await ship('rollback', 'app', '--nope');
  assert.equal(rollback.code, 2, rollback.stderr);
  assert.match(rollback.stderr, /^✗ ship rollback: .*--nope/);
  assert.match(rollback.stdout, /^ship rollback <deployable> \[--to <version> \[--revert-secrets\]\] {2,}show the rollback target/);
});

test('ship unhold and ship migrations reject what they cannot take with exit 2', { timeout: 30_000 }, async () => {
  const unhold = await ship('unhold', '--nope');
  assert.equal(unhold.code, 2, unhold.stderr);
  assert.match(unhold.stderr, /^✗ ship unhold: .*--nope/);
  const two = await ship('unhold', 'app', 'tick');
  assert.equal(two.code, 2, two.stderr);
  assert.match(two.stderr, /^✗ ship unhold: unexpected argument: tick/);
  const sub = await ship('migrations', 'nope');
  assert.equal(sub.code, 2, sub.stderr);
  assert.match(sub.stderr, /^✗ ship migrations: unknown subcommand: nope/);
  assert.match(sub.stdout, /^ship migrations plan <file> {3,}.*\n {2}ship migrations apply <file> {3,}.*\n {2}ship migrations ack <file>… {3,}mark migration files as cleared for deploy\n {2}ship migrations verify-replay <file> {3,}.*\n$/);
  assert.equal((await ship('migrations')).code, 2);
  const flag = await ship('migrations', 'ack', '--nope');
  assert.equal(flag.code, 2, flag.stderr);
  assert.match(flag.stderr, /^✗ ship migrations ack: .*--nope/);
});

test('the usage lists every command with its description in one column', { timeout: 30_000 }, async () => {
  const rows = (await ship()).stdout.split('\n').filter((l) => l.startsWith('  ship '));
  assert.equal(rows.length, 15);
  assert.equal(new Set(rows.map((l) => l.match(/^ {2}ship .*? {2,}/)[0].length)).size, 1, rows.join('\n'));
});

test('ship migrations apply refuses to run without a terminal, before it reads or sends anything', { timeout: 30_000 }, async () => {
  // The helper runs ship with pipes for stdin and stdout, as a session's shell does.
  const r = await ship('migrations', 'apply', 'db/001.sql');
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stdout, /^✗ ship migrations apply changes the production database, so it only runs where the owner can read the plan and type the answer: in their own terminal\. Nothing was read or changed\.\n/);
  assert.match(r.stdout, /ship migrations plan <file>/);
});

test('ship land takes --pr <number> and --keep-branch: anything else is a usage error, exit 2', { timeout: 30_000 }, async () => {
  const usage = /^ship land \[--pr <number>\] \[--keep-branch\] {3,}check, merge and deploy a pull request/;
  await usageError(['land', '--pr', 'feat'], 'land: --pr feat: give a pull request number', usage);
  await usageError(['land', '--admin'], 'land: .*--admin', usage);
  await usageError(['land', '12'], 'land: .*12', usage);
});

test('on a terminal what a command does stands under its syntax; a pipe gets one line per command', () => {
  const usage = 'usage:\n  ship queue              who waits\n  ship unhold <deployable>   clear the hold of a deployable';
  assert.deepEqual(usageLines(usage), usage.split('\n'));
  assert.deepEqual(usageLines(usage, PLAIN_SCREEN), ['usage:', '', '  ship queue', '    who waits', '', '  ship unhold <deployable>', '    clear the hold of a deployable']);
});
