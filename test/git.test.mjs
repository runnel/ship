import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile, mkdir, readdir, rm, utimes, writeFile, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureMirror, mirrorPath, fetchCommit, revParse, addWorktree, removeWorktree, mergeInto, changedFiles, showFile, isAncestor, listTree, commitsTouching, subject, lastCommitBefore, commitTimeMs, addedIn } from '../lib/git.mjs';
import { validateConfig } from '../lib/config.mjs';
import { classify } from '../lib/classify.mjs';
import { capture } from '../lib/proc.mjs';
import { makeOrigin, commitFiles, git, hangingRemote, isGone, tempDir, flakyGit, GITHUB_503 } from './helpers.mjs';

async function branchAndMain({ feat, main }) {
  const o = await makeOrigin({ 'a.txt': 'a\n' });
  await git(['checkout', '--quiet', '-b', 'feat'], o.work);
  const head = await commitFiles(o.work, feat, 'feat');
  await git(['push', '--quiet', 'origin', 'feat'], o.work);
  await git(['checkout', '--quiet', 'main'], o.work);
  await commitFiles(o.work, main, 'main moves');
  await git(['push', '--quiet', 'origin', 'main'], o.work);
  const mirror = await ensureMirror('t/r', { root: join(o.root, 'mirrors'), url: o.origin });
  return { ...o, head, mirror };
}

test('mirror, worktree, merge with main, diff since the merge base', async () => {
  const { root, head, mirror } = await branchAndMain({ feat: { 'src/x.ts': 'x\n' }, main: { 'b.txt': 'b\n' } });
  await fetchCommit(mirror, head, 1);
  const mainSha = await revParse(mirror, 'refs/heads/main');
  const wt = join(root, 'wt');
  await addWorktree(mirror, wt, head);
  assert.deepEqual(await mergeInto(wt, mainSha), { ok: true });
  assert.equal(await readFile(join(wt, 'b.txt'), 'utf8'), 'b\n');
  assert.equal(await readFile(join(wt, 'src/x.ts'), 'utf8'), 'x\n');
  assert.deepEqual(await changedFiles(mirror, mainSha, head), ['src/x.ts']);
  assert.equal(await showFile(mirror, 'refs/heads/main', 'a.txt'), 'a\n');
  assert.equal(await showFile(mirror, 'refs/heads/main', 'missing.txt'), null);
  await removeWorktree(mirror, wt);
  await assert.rejects(() => access(wt));
});

test('showFile answers null only for a file that is not there; other git errors are not swallowed', async () => {
  const { mirror } = await branchAndMain({ feat: { 'src/x.ts': 'x\n' }, main: { 'b.txt': 'b\n' } });
  assert.equal(await showFile(mirror, 'refs/heads/main', 'nope.txt'), null);
  assert.equal(await showFile(mirror, 'refs/heads/main', 'b.txt'), 'b\n');
  await assert.rejects(() => showFile(mirror, 'f'.repeat(40), 'b.txt'));
  await assert.rejects(() => showFile(join(mirror, 'not-a-repository'), 'refs/heads/main', 'b.txt'));
});

test('a conflicting merge is reported, not thrown', async () => {
  const { root, head, mirror } = await branchAndMain({ feat: { 'a.txt': 'feature\n' }, main: { 'a.txt': 'main\n' } });
  const wt = join(root, 'wt');
  await addWorktree(mirror, wt, head);
  const r = await mergeInto(wt, await revParse(mirror, 'refs/heads/main'));
  assert.equal(r.ok, false);
  assert.equal(r.conflict, true);
  await removeWorktree(mirror, wt);
});

test('a merge that fails without a conflict is not reported as one', async () => {
  const { root, head, mirror } = await branchAndMain({ feat: { 'src/x.ts': 'x\n' }, main: { 'b.txt': 'b\n' } });
  const wt = join(root, 'wt');
  await addWorktree(mirror, wt, head);
  const r = await mergeInto(wt, 'f'.repeat(40)); // not a commit
  assert.equal(r.ok, false);
  assert.equal(r.conflict, false);
  await removeWorktree(mirror, wt);
});

test('a global commit.gpgsign=true does not derail the merge commit', async () => {
  const { root, head, mirror } = await branchAndMain({ feat: { 'src/x.ts': 'x\n' }, main: { 'b.txt': 'b\n' } });
  const wt = join(root, 'wt');
  await addWorktree(mirror, wt, head);
  const saved = { c: process.env.GIT_CONFIG_COUNT, k0: process.env.GIT_CONFIG_KEY_0, v0: process.env.GIT_CONFIG_VALUE_0, k1: process.env.GIT_CONFIG_KEY_1, v1: process.env.GIT_CONFIG_VALUE_1 };
  Object.assign(process.env, { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'true', GIT_CONFIG_KEY_1: 'gpg.program', GIT_CONFIG_VALUE_1: 'false' });
  try {
    assert.deepEqual(await mergeInto(wt, await revParse(mirror, 'refs/heads/main')), { ok: true });
  } finally {
    for (const [k, v] of Object.entries({ GIT_CONFIG_COUNT: saved.c, GIT_CONFIG_KEY_0: saved.k0, GIT_CONFIG_VALUE_0: saved.v0, GIT_CONFIG_KEY_1: saved.k1, GIT_CONFIG_VALUE_1: saved.v1 })) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await removeWorktree(mirror, wt);
  }
});

test('ensureMirror fetches new commits on later calls', async () => {
  const o = await makeOrigin({ 'a.txt': 'a\n' });
  const root = join(await tempDir(), 'mirrors');
  const mirror = await ensureMirror('t/r', { root, url: o.origin });
  const sha = await commitFiles(o.work, { 'c.txt': 'c\n' }, 'more');
  await git(['push', '--quiet', 'origin', 'main'], o.work);
  await ensureMirror('t/r', { root, url: o.origin });
  assert.equal(await revParse(mirror, 'refs/heads/main'), sha);
});

test('fetchCommit throws for an unknown commit', async () => {
  const o = await makeOrigin({ 'a.txt': 'a\n' });
  const mirror = await ensureMirror('t/r', { root: join(o.root, 'mirrors'), url: o.origin });
  await assert.rejects(() => fetchCommit(mirror, 'f'.repeat(40), 1), /not found/);
});

test('a rename lists both the old and the new path, so moving code into a docs folder is still checked', async () => {
  const body = 'export const answer = 42;\n'.repeat(20);
  const o = await makeOrigin({ 'src/index.ts': body, 'a.txt': 'a\n' });
  await git(['checkout', '--quiet', '-b', 'feat'], o.work);
  await mkdir(join(o.work, 'docs'), { recursive: true });
  await git(['mv', 'src/index.ts', 'docs/index.md'], o.work);
  await git(['commit', '--quiet', '-m', 'move'], o.work);
  const head = (await git(['rev-parse', 'HEAD'], o.work)).trim();
  await git(['push', '--quiet', 'origin', 'feat'], o.work);
  const mirror = await ensureMirror('t/r', { root: join(o.root, 'mirrors'), url: o.origin });
  const base = await revParse(mirror, 'refs/heads/main');
  const files = await changedFiles(mirror, base, head);
  assert.deepEqual(files, ['docs/index.md', 'src/index.ts']);

  const config = validateConfig({ repo: 't/r', docsOnly: ['docs/**'], checks: [{ name: 'unit', paths: ['src/**'], steps: ['true'] }] });
  const plan = classify(files, config);
  assert.equal(plan.docsOnly, false);
  assert.deepEqual(plan.groups, ['unit']);
});

test('changedFiles returns unquoted, NUL-separated names for non-ASCII paths', async () => {
  const name = 'café notes.txt';
  const o = await makeOrigin({ 'a.txt': 'a\n' });
  await git(['checkout', '--quiet', '-b', 'feat'], o.work);
  const head = await commitFiles(o.work, { [name]: 'x\n' }, 'add');
  await git(['push', '--quiet', 'origin', 'feat'], o.work);
  const mirror = await ensureMirror('t/r', { root: join(o.root, 'mirrors'), url: o.origin });
  assert.deepEqual(await changedFiles(mirror, await revParse(mirror, 'refs/heads/main'), head), [name]);
});

test('a mirror left without the fetch refspec (an interrupted first clone) heals on the next call', async () => {
  const o = await makeOrigin({ 'a.txt': 'a\n' });
  const root = join(await tempDir(), 'mirrors');
  await mkdir(root, { recursive: true });
  const mirror = mirrorPath('t/r', root);
  await git(['clone', '--bare', '--quiet', o.origin, mirror]); // as far as an interrupted ensureMirror got
  const sha = await commitFiles(o.work, { 'c.txt': 'c\n' }, 'more');
  await git(['push', '--quiet', 'origin', 'main'], o.work);
  await ensureMirror('t/r', { root, url: o.origin });
  assert.equal(await revParse(mirror, 'refs/heads/main'), sha);
});

test('the first clone is renamed into place and leaves nothing beside it', async () => {
  const o = await makeOrigin({ 'a.txt': 'a\n' });
  const root = join(await tempDir(), 'mirrors');
  await ensureMirror('t/r', { root, url: o.origin });
  assert.deepEqual(await readdir(root), ['t__r.git']);
});

test('a failed first clone leaves no mirror and no staging directory', async () => {
  const root = join(await tempDir(), 'mirrors');
  await assert.rejects(() => ensureMirror('t/r', { root, url: join(root, 'no-such-origin') }));
  assert.deepEqual(await readdir(root), []);
});

test('an ensureMirror sweeps the stale staging directory of a clone that was killed', async () => {
  const o = await makeOrigin({ 'a.txt': 'a\n' });
  const root = join(await tempDir(), 'mirrors');
  await mkdir(join(root, 't__r.git.new-old'), { recursive: true });
  await mkdir(join(root, 't__r.git.new-fresh'));
  await mkdir(join(root, 'other__repo.git.new-old'));
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  await utimes(join(root, 't__r.git.new-old'), twoHoursAgo, twoHoursAgo);
  await utimes(join(root, 'other__repo.git.new-old'), twoHoursAgo, twoHoursAgo);
  await ensureMirror('t/r', { root, url: o.origin });
  assert.deepEqual((await readdir(root)).sort(), ['other__repo.git.new-old', 't__r.git', 't__r.git.new-fresh']);
});

test('a fetch killed outright leaves ref locks behind: the next ensureMirror removes the stale ones and fetches', async () => {
  const o = await makeOrigin({ 'a.txt': 'a\n' });
  const root = join(await tempDir(), 'mirrors');
  const mirror = await ensureMirror('t/r', { root, url: o.origin });
  const sha = await commitFiles(o.work, { 'c.txt': 'c\n' }, 'more');
  await git(['push', '--quiet', 'origin', 'main'], o.work);
  // What a SIGKILLed fetch leaves: the lock of the ref it was moving, and of packed-refs and config.
  const twoMinutesAgo = new Date(Date.now() - 2 * 60 * 1000);
  const stale = ['refs/heads/main.lock', 'packed-refs.lock', 'config.lock'];
  for (const name of stale) {
    await writeFile(join(mirror, name), '');
    await utimes(join(mirror, name), twoMinutesAgo, twoMinutesAgo);
  }
  // A fresh lock may be a git call that runs now (an overflow check moves its own refs outside the
  // mirror lock): it stays.
  await mkdir(join(mirror, 'refs', 'ship', 'cloudflare'), { recursive: true });
  await writeFile(join(mirror, 'refs', 'ship', 'cloudflare', 'abc.lock'), '');
  await ensureMirror('t/r', { root, url: o.origin });
  assert.equal(await revParse(mirror, 'refs/heads/main'), sha);
  for (const name of stale) assert.equal(await access(join(mirror, name)).then(() => true, () => false), false, name);
  await access(join(mirror, 'refs', 'ship', 'cloudflare', 'abc.lock'));
});

test('isAncestor, listTree, commitsTouching, subject', async () => {
  const { origin, work, root } = await makeOrigin({ 'app/a.ts': '1', 'db/001.sql': '' });
  const first = (await git(['rev-parse', 'HEAD'], work)).trim();
  await commitFiles(work, { 'app/a.ts': '2' }, 'app change (#11)');
  await commitFiles(work, { 'docs/x.md': 'x' }, 'docs only (#12)');
  const head = await commitFiles(work, { 'db/002.sql': '' }, 'add migration (#13)');
  await git(['push', '--quiet', 'origin', 'main'], work);
  const mirror = await ensureMirror('t/r', { root: join(root, 'm'), url: origin });
  assert.equal(await isAncestor(mirror, first, head), true);
  assert.equal(await isAncestor(mirror, head, first), false);
  assert.deepEqual((await listTree(mirror, head)).sort(), ['app/a.ts', 'db/001.sql', 'db/002.sql', 'docs/x.md']);
  assert.deepEqual((await commitsTouching(mirror, first, head, ['app/**', 'db/*.sql'])).map((c) => c.subject), ['add migration (#13)', 'app change (#11)']);
  assert.equal(await subject(mirror, head), 'add migration (#13)');
  assert.equal(await subject(mirror, 'f'.repeat(40)), null);
});

// A repository on main whose commits carry the dates given; `commit` moves the current branch.
async function datedRepo() {
  const dir = await tempDir('dated-');
  await git(['init', '--quiet', '--initial-branch=main', dir]);
  const env = (iso) => ({ ...process.env, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@localhost', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@localhost' });
  const head = async () => (await git(['rev-parse', 'HEAD'], dir)).trim();
  return {
    gitDir: join(dir, '.git'),
    head,
    switchTo: (branch, create = false) => git(['checkout', '--quiet', ...(create ? ['-b'] : []), branch], dir),
    async commit(file, iso) {
      await commitFiles(dir, { [file]: 'x\n' }, file);
      await capture('git', ['commit', '--quiet', '--amend', '--no-edit'], { cwd: dir, env: env(iso) });
      return head();
    },
    async merge(branch, iso) {
      await capture('git', ['merge', '--quiet', '--no-ff', '-m', `merge ${branch}`, branch], { cwd: dir, env: env(iso) });
      return head();
    },
  };
}

test('lastCommitBefore answers the newest commit made before a moment, or null', async () => {
  const repo = await datedRepo();
  const one = await repo.commit('one.txt', '2026-01-01T00:00:10Z');
  const two = await repo.commit('two.txt', '2026-01-01T00:00:20Z');
  assert.equal(await lastCommitBefore(repo.gitDir, 'refs/heads/main', '2026-01-01T00:00:05.000Z'), null);
  assert.equal(await lastCommitBefore(repo.gitDir, 'refs/heads/main', '2026-01-01T00:00:15.123456Z'), one);
  assert.equal(await lastCommitBefore(repo.gitDir, 'refs/heads/main', '2026-01-01T00:00:30.000Z'), two);
});

test('lastCommitBefore follows the first parents: a side commit merged later is not what main held', async () => {
  const repo = await datedRepo();
  const main1 = await repo.commit('main1.txt', '2026-01-01T00:00:10Z');
  await repo.switchTo('feat', true);
  const feat1 = await repo.commit('feat1.txt', '2026-01-01T00:00:20Z');
  await repo.switchTo('main');
  const merged = await repo.merge('feat', '2026-01-01T00:00:40Z');
  assert.notEqual(feat1, main1);
  assert.equal(await lastCommitBefore(repo.gitDir, 'refs/heads/main', '2026-01-01T00:00:30Z'), main1);
  assert.equal(await lastCommitBefore(repo.gitDir, 'refs/heads/main', '2026-01-01T00:00:50Z'), merged);
});

test('a mirror fetch with a time limit is stopped then and says so', { timeout: 30_000 }, async () => {
  const o = await makeOrigin({ 'a.txt': 'a\n' });
  const root = join(o.root, 'mirrors');
  const mirror = await ensureMirror('t/r', { root, url: o.origin });
  const hang = await hangingRemote();
  await capture('git', ['--git-dir', mirror, 'remote', 'set-url', 'origin', hang.url]);
  try {
    // A kill that lands before git has started the remote helper leaves no pid: repeat the call (at
    // most 5 times) until one is recorded. Every call must still be stopped and say so.
    const stoppedFetch = async (call, message) => {
      const before = (await hang.pids()).length;
      for (let i = 0; i < 5 && (await hang.pids()).length === before; i++) {
        await assert.rejects(call(), (e) => e.timedOut === true && message.test(e.message));
      }
      assert.ok((await hang.pids()).length > before, 'the fetch started a helper');
    };
    await stoppedFetch(() => ensureMirror('t/r', { root, url: o.origin, fetchTimeoutMs: 1500 }), /^git fetch of t\/r took longer than 1\.5 s$/);
    await stoppedFetch(() => fetchCommit(mirror, 'd'.repeat(40), 7, { timeoutMs: 1500 }), /^git fetch of pull\/7\/head took longer than 1\.5 s$/);
    // The fetch's remote helpers died with them (checked before the cleanup below could hide a leak).
    for (const pid of await hang.pids()) assert.equal(await isGone(pid, 1000), true, `helper ${pid} still running`);
  } finally {
    await hang.restore();
  }
});

test('commitTimeMs and addedIn: a commit\'s time, and the commit that added a file', async () => {
  const o = await makeOrigin({ 'a.txt': 'a\n' });
  const added = await commitFiles(o.work, { 'db/002_x.sql': '' }, 'add a migration (#12)');
  await commitFiles(o.work, { 'db/002_x.sql': 'changed' }, 'change it');
  await git(['push', '--quiet', 'origin', 'main'], o.work);
  const mirror = await ensureMirror('t/r', { root: join(o.root, 'mirrors'), url: o.origin });
  assert.deepEqual(await addedIn(mirror, 'refs/heads/main', 'db/002_x.sql'), { sha: added, subject: 'add a migration (#12)' });
  assert.equal(await addedIn(mirror, 'refs/heads/main', 'db/none.sql'), null);
  const t = await commitTimeMs(mirror, added);
  assert.ok(Math.abs(t - Date.now()) < 120_000 && t % 1000 === 0, String(t));
});

test('git calls on a mirror do not depend on the process\'s working directory', async () => {
  const { head, mirror, root } = await branchAndMain({ feat: { 'src/x.ts': 'x\n' }, main: { 'b.txt': 'b\n' } });
  await fetchCommit(mirror, head, 1);
  const url = (await capture('git', ['--git-dir', mirror, 'config', 'remote.origin.url'], { cwd: root })).trim();
  const gone = await tempDir('gone-cwd-');
  const before = process.cwd();
  process.chdir(gone);
  try {
    await rm(gone, { recursive: true, force: true });
    assert.equal(await ensureMirror('t/r', { root: join(root, 'mirrors'), url, fetchTimeoutMs: 30_000 }), mirror);
    assert.equal(await ensureMirror('t/r', { root: join(root, 'mirrors'), url }), mirror);
    const mainSha = await revParse(mirror, 'refs/heads/main');
    assert.equal(await isAncestor(mirror, head, mainSha), false);
    assert.deepEqual(await changedFiles(mirror, mainSha, head), ['src/x.ts']);
    assert.equal(await showFile(mirror, 'refs/heads/main', 'a.txt'), 'a\n');
    assert.equal(await subject(mirror, mainSha), 'main moves');
    assert.ok((await commitTimeMs(mirror, mainSha)) > 0);
    assert.deepEqual((await commitsTouching(mirror, head, mainSha, ['b.txt'])).map((c) => c.subject), ['main moves']);
  } finally {
    process.chdir(before);
  }
});

test('a relative SHIP_HOME and SHIP_TMP still give a working mirror: git runs beside it with absolute paths', async () => {
  const o = await makeOrigin({ 'a.txt': 'a\n' });
  const cwd = await tempDir('relative-');
  const script = `
    import { ensureMirror, revParse } from ${JSON.stringify(new URL('../lib/git.mjs', import.meta.url).href)};
    const mirror = await ensureMirror('t/r', { url: ${JSON.stringify(o.origin)} });
    console.log(mirror, await revParse(mirror, 'refs/heads/main'));
  `;
  const out = await capture(process.execPath, ['--input-type=module', '-e', script], { cwd, env: { ...process.env, SHIP_HOME: 'rel-home', SHIP_TMP: 'rel-tmp' } });
  const [mirror, sha] = out.trim().split(' ');
  assert.ok(mirror.startsWith('/'), `the mirror path is absolute: ${mirror}`);
  assert.match(sha, /^[0-9a-f]{40}$/);
});

// A mirror whose origin has moved on since it was cloned.
async function mirrorBehind() {
  const o = await makeOrigin({ 'a.txt': 'a\n' });
  const root = join(o.root, 'mirrors');
  const mirror = await ensureMirror('t/r', { root, url: o.origin });
  const head = await commitFiles(o.work, { 'b.txt': 'b\n' }, 'more');
  await git(['push', '--quiet', 'origin', 'main'], o.work);
  return { ...o, mirrors: root, mirror, head };
}
const FAST = [10, 10, 10];

test('a mirror fetch that GitHub answered with a 503 is tried again, and each wait is said', async () => {
  const { mirrors, origin, mirror, head } = await mirrorBehind();
  const flaky = await flakyGit({ mirrors, fails: 2 });
  const said = [];
  try {
    await ensureMirror('t/r', { root: mirrors, url: origin, fetchRetryMs: FAST, onRetry: (l) => said.push(l) });
    assert.equal(await flaky.fetches(), 3);
  } finally {
    flaky.restore();
  }
  assert.equal(await revParse(mirror, 'refs/heads/main'), head);
  assert.deepEqual(said, Array(2).fill('! git fetch of t/r failed (returned error: 503); trying again in 0.01 s'));
});

test('a transient fault that stays is given up after the last wait, with git\'s own error', async () => {
  const { mirrors, origin } = await mirrorBehind();
  const flaky = await flakyGit({ mirrors, fails: Infinity });
  try {
    await assert.rejects(ensureMirror('t/r', { root: mirrors, url: origin, fetchRetryMs: FAST }), (e) => !e.timedOut && /returned error: 503/.test(e.stderr));
    assert.equal(await flaky.fetches(), 4);
  } finally {
    flaky.restore();
  }
});

const PREFIX = "fatal: unable to access 'https://github.com/t/r.git/': ";
for (const [kind, tries, messages] of [
  ['transient', 2, [
    GITHUB_503,
    'error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502',
    `${PREFIX}Could not resolve host: github.com`,
    `${PREFIX}Failed to connect to github.com port 443 after 75003 ms: Couldn't connect to server`,
    `${PREFIX}Recv failure: Connection reset by peer`,
    `${PREFIX}Operation timed out after 300000 milliseconds with 0 out of 0 bytes received`,
    `${PREFIX}SSL connection timeout`,
    `${PREFIX}LibreSSL SSL_connect: SSL_ERROR_SYSCALL in connection to github.com:443`,
    `${PREFIX}Empty reply from server`,
    'error: RPC failed; curl 92 HTTP/2 stream 0 was not closed cleanly: CANCEL (err 8)\nfatal: early EOF',
  ]],
  ['permanent', 1, [
    "remote: Repository not found.\nfatal: repository 'https://github.com/t/r.git/' not found",
    "fatal: Authentication failed for 'https://github.com/t/r.git/'",
    "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
    `${PREFIX}The requested URL returned error: 403`,
    `${PREFIX}SSL certificate problem: unable to get local issuer certificate`,
    "fatal: couldn't find remote ref pull/9/head",
  ]],
]) {
  test(`${kind} fetch faults are tried ${tries === 1 ? 'once' : 'again'}`, async () => {
    const { mirrors, origin } = await mirrorBehind();
    for (const stderr of messages) {
      const flaky = await flakyGit({ mirrors, fails: Infinity, stderr });
      try {
        await assert.rejects(ensureMirror('t/r', { root: mirrors, url: origin, fetchRetryMs: [10] }), stderr);
        assert.equal(await flaky.fetches(), tries, stderr);
      } finally {
        flaky.restore();
      }
    }
  });
}

test('the fetch of a pull request head is tried again too', async () => {
  const { work, origin, mirrors, mirror } = await mirrorBehind();
  await git(['checkout', '--quiet', '-b', 'feat'], work);
  const head = await commitFiles(work, { 'c.txt': 'c\n' }, 'feat');
  await git(['push', '--quiet', 'origin', 'feat:refs/pull/7/head'], work);
  const flaky = await flakyGit({ mirrors, fails: 1 });
  try {
    await fetchCommit(mirror, head, 7, { retryMs: FAST });
    assert.equal(await flaky.fetches(), 2);
  } finally {
    flaky.restore();
  }
  assert.equal(await ensureMirror('t/r', { root: mirrors, url: origin }), mirror);
});

test('a fetch with a time limit starts no wait that would pass it', async () => {
  const { mirrors, origin } = await mirrorBehind();
  const flaky = await flakyGit({ mirrors, fails: Infinity });
  try {
    await assert.rejects(ensureMirror('t/r', { root: mirrors, url: origin, fetchTimeoutMs: 20_000, fetchRetryMs: [60_000] }), (e) => !e.timedOut);
    assert.equal(await flaky.fetches(), 1);
  } finally {
    flaky.restore();
  }
});
