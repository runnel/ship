import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateConfig, loadConfigSource, ConfigError } from '../lib/config.mjs';

const base = { repo: 'acme/app', checks: [{ name: 'unit', paths: ['src/**'], steps: ['npm test'] }] };

test('fills defaults and normalises steps', () => {
  const c = validateConfig(base);
  assert.equal(c.mainBranch, 'main');
  assert.deepEqual(c.docsOnly, []);
  assert.deepEqual(c.deployables, []);
  assert.deepEqual(c.recheckOnMainChange, []);
  assert.equal(c.checks[0].lane, 'light');
  assert.equal(c.checks[0].cwd, '.');
  assert.equal(c.checks[0].install, null);
  assert.equal(c.checks[0].onDeploy, false);
  assert.equal(c.checks[0].timeoutMin, 30);
  assert.deepEqual(c.checks[0].steps, [{ run: 'npm test', env: {} }]);
});

test('steps may be { run, env } objects; timeoutMin is configurable', () => {
  const c = validateConfig({ ...base, checks: [{ name: 'b', paths: ['x/**'], steps: ['a', { run: 'b', env: { K: 'v' } }], timeoutMin: 5 }] });
  assert.deepEqual(c.checks[0].steps, [{ run: 'a', env: {} }, { run: 'b', env: { K: 'v' } }]);
  assert.equal(c.checks[0].timeoutMin, 5);
  assert.throws(() => validateConfig({ ...base, checks: [{ name: 'b', paths: ['x/**'], steps: [{ env: {} }] }] }), /steps/);
  assert.throws(() => validateConfig({ ...base, checks: [{ ...base.checks[0], timeoutMin: 0 }] }), /timeoutMin/);
});

test('rejects unknown keys, bad repo, bad checks', () => {
  assert.throws(() => validateConfig({ ...base, extra: 1 }), ConfigError);
  assert.throws(() => validateConfig({ ...base, repo: 'nope' }), /owner\/name/);
  assert.throws(() => validateConfig({ ...base, checks: [] }), /non-empty/);
  assert.throws(() => validateConfig({ ...base, checks: [{ ...base.checks[0], foo: 1 }] }), /unknown key foo/);
  assert.throws(() => validateConfig({ ...base, checks: [base.checks[0], base.checks[0]] }), /duplicate/);
  assert.throws(() => validateConfig({ ...base, checks: [{ ...base.checks[0], lane: 'fast' }] }), /lane/);
  assert.throws(() => validateConfig({ ...base, checks: [{ ...base.checks[0], steps: [] }] }), /steps/);
  assert.throws(() => validateConfig({ ...base, checks: [{ ...base.checks[0], paths: [] }] }), /paths/);
  assert.throws(() => validateConfig({ ...base, deployables: 'x' }), /deployables/);
});

test('recheckOnMainChange is a list of globs, empty unless set', () => {
  assert.deepEqual(validateConfig({ ...base, recheckOnMainChange: ['db/migrations/**'] }).recheckOnMainChange, ['db/migrations/**']);
  assert.throws(() => validateConfig({ ...base, recheckOnMainChange: 'db/**' }), /recheckOnMainChange/);
  assert.throws(() => validateConfig({ ...base, recheckOnMainChange: [1] }), /recheckOnMainChange/);
  for (const never of ['./db/**', '/db/**', 'db/migrations/', 'db/', '']) {
    assert.throws(() => validateConfig({ ...base, recheckOnMainChange: ['ok/**', never] }), /recheckOnMainChange: .* can never match/, JSON.stringify(never));
  }
});

test('loads an object export', async () => {
  const c = await loadConfigSource(`export default ${JSON.stringify(base)};`, { root: '/x' });
  assert.equal(c.repo, 'acme/app');
});

test('loads a function export and passes root', async () => {
  const src = `export default ({ root }) => ({ repo: 'acme/app', checks: [{ name: 'u', paths: [root + '/**'], steps: ['true'] }] });`;
  const c = await loadConfigSource(src, { root: 'r' });
  assert.deepEqual(c.checks[0].paths, ['r/**']);
});

test('without a checkout (root null): an object export loads, a function export is not called', async () => {
  const c = await loadConfigSource(`export default ${JSON.stringify(base)};`, { root: null });
  assert.equal(c.repo, 'acme/app');
  const src = `export default () => { throw new Error('called'); };`;
  await assert.rejects(() => loadConfigSource(src, { root: null }), (e) => e.needsTree === true && /needs a checkout/.test(e.message));
});

test('a syntax error surfaces as an error', async () => {
  await assert.rejects(() => loadConfigSource('export default {', { root: '.' }));
});

const creds = { file: '/secure/creds.env', map: { CLOUDFLARE_API_TOKEN: 'CF_TOKEN', CLOUDFLARE_ACCOUNT_ID: 'CF_ACCOUNT' } };
const app = { name: 'app', worker: 'example-app', cwd: 'app', paths: ['app/**'], mode: 'versioned', build: 'npm run build',
  probes: [{ path: '/health', status: 200 }], liveHost: 'https://app.example.com', liveMarker: { path: '/', file: '.next/BUILD_ID' } };
const tick = { name: 'tick', worker: 'example-tick', cwd: 'workers/tick', paths: ['workers/tick/**'], mode: 'direct',
  wrangler: 'app/node_modules/.bin/wrangler', probes: [{ path: '/', status: 403 }], liveHost: 'https://example-tick.example.workers.dev', after: ['app'] };
const withDeploy = (extra = {}) => ({ ...base, deploySetup: [{ run: 'npm ci', cwd: 'app' }], deployables: [app, tick], credentials: creds, ...extra });

test('deployables are normalised with defaults', () => {
  const c = validateConfig(withDeploy());
  assert.deepEqual(c.deploySetup, [{ run: 'npm ci', env: {}, cwd: 'app' }]);
  const [a, t] = c.deployables;
  assert.equal(a.adapter, 'workers');
  assert.equal(a.wrangler, 'app/node_modules/.bin/wrangler');
  assert.deepEqual(a.probes, [{ path: '/health', status: 200, method: 'GET', followRedirects: false }]);
  assert.equal(a.timeoutMin, 30);
  assert.equal(a.uploadTimeoutMin, 10);
  assert.deepEqual(a.envFiles, []);
  assert.equal(t.wrangler, 'app/node_modules/.bin/wrangler');
  assert.deepEqual(t.after, ['app']);
  assert.equal(t.liveMarker, null);
  assert.deepEqual(t.ignore, []);
  assert.deepEqual(c.requires, []);
  assert.equal(c.migrations, null);
});

test('deployable validation failures', () => {
  const bad = (patch, re) => assert.throws(() => validateConfig(withDeploy({ deployables: [{ ...app, ...patch }] })), re);
  bad({ extra: 1 }, /deployable app: unknown key extra/);
  bad({ name: 'App' }, /deployable name/);
  bad({ mode: 'blue-green' }, /mode must be/);
  bad({ probes: [] }, /versioned deployable needs probes/);
  bad({ liveHost: 'http://app.example.com' }, /liveHost/);
  bad({ liveHost: 'https://app.example.com/' }, /liveHost/);
  bad({ cwd: '../elsewhere' }, /cwd/);
  bad({ probes: [{ path: 'health', status: 200 }] }, /probe path/);
  bad({ probes: [{ path: '/h', status: 99 }] }, /probe status/);
  bad({ bundleCheck: { file: 'x', pattern: '(', allow: [] } }, /bundleCheck/);
  bad({ envFiles: [{ from: 'relative/.env', to: 'app/.env' }] }, /envFiles/);
  bad({ mode: 'direct', liveMarker: { path: '/', file: 'x' } }, /liveMarker/);
  bad({ ignore: 'app/docs/**' }, /ignore must be/);
  assert.throws(() => validateConfig(withDeploy({ deployables: [app, { ...app }] })), /duplicate deployable/);
  assert.throws(() => validateConfig(withDeploy({ deployables: [{ ...tick, after: ['nope'] }] })), /after: unknown deployable nope/);
  assert.throws(() => validateConfig(withDeploy({ credentials: null })), /credentials/);
  assert.throws(() => validateConfig(withDeploy({ credentials: { file: '/x', map: { CLOUDFLARE_API_TOKEN: 'T' } } })), /CLOUDFLARE_ACCOUNT_ID/);
});

test('migrations, requires, deploySetup shapes', () => {
  const c = validateConfig(withDeploy({ migrations: { paths: ['db/*.sql'] }, requires: [{ repo: 'acme/api', deployable: 'app' }] }));
  assert.deepEqual(c.migrations, { paths: ['db/*.sql'] });
  assert.deepEqual(c.requires, [{ repo: 'acme/api', deployable: 'app' }]);
  assert.throws(() => validateConfig(withDeploy({ migrations: { paths: [] } })), /migrations/);
  assert.throws(() => validateConfig(withDeploy({ requires: [{ repo: 'nope' }] })), /requires/);
  assert.throws(() => validateConfig(withDeploy({ deploySetup: [{ run: 'x', cwd: '../up' }] })), /deploySetup/);
});

test('migrations.apply: a Supabase project, a label, the token key, the dry run; it needs credentials', () => {
  const apply = { adapter: 'supabase', project: 'abcdefghijklmnopqrst' };
  const withApply = (a, extra = {}) => withDeploy({ migrations: { paths: ['db/*.sql'], apply: a }, ...extra });
  assert.deepEqual(validateConfig(withApply(apply)).migrations.apply, { adapter: 'supabase', project: 'abcdefghijklmnopqrst', label: null, tokenKey: 'SUPABASE_ACCESS_TOKEN', dryRun: true });
  assert.deepEqual(validateConfig(withApply({ ...apply, label: 'production', tokenKey: 'DB_TOKEN', dryRun: false })).migrations.apply, { adapter: 'supabase', project: 'abcdefghijklmnopqrst', label: 'production', tokenKey: 'DB_TOKEN', dryRun: false });
  assert.equal('apply' in validateConfig(withDeploy({ migrations: { paths: ['db/*.sql'] } })).migrations, false, 'no apply key unless configured');
  for (const bad of [null, 'supabase', { ...apply, adapter: 'postgres' }, { ...apply, project: 'Not A Ref' }, { ...apply, project: undefined }, { ...apply, label: '' }, { ...apply, tokenKey: 'lower' }, { ...apply, dryRun: 'yes' }, { ...apply, extra: 1 }]) {
    assert.throws(() => validateConfig(withApply(bad)), ConfigError, JSON.stringify(bad));
  }
  assert.throws(() => validateConfig({ ...base, migrations: { paths: ['db/*.sql'], apply } }), /migrations\.apply needs credentials/);
  const creds = (map) => ({ credentials: { file: '/x', map: { CLOUDFLARE_API_TOKEN: 'T', CLOUDFLARE_ACCOUNT_ID: 'A', ...map } } });
  assert.doesNotThrow(() => validateConfig(withApply(apply, creds({ SOME_OTHER: 'KEY' }))));
  for (const map of [{ SUPABASE_ACCESS_TOKEN: 'SUPABASE_ACCESS_TOKEN' }, { DB: 'SUPABASE_ACCESS_TOKEN' }, { SUPABASE_ACCESS_TOKEN: 'ANOTHER' }]) {
    assert.throws(() => validateConfig(withApply(apply, creds(map))), /which would hand the database token to every deploy step/, JSON.stringify(map));
  }
});

test('wrong shapes are ConfigErrors, never TypeErrors', () => {
  const badDep = (patch) => assert.throws(() => validateConfig(withDeploy({ deployables: [{ ...app, ...patch }] })), ConfigError);
  badDep({ probes: 'GET /' });
  badDep({ probes: {} });
  badDep({ preDeploy: 'npm test' });
  assert.throws(() => validateConfig({ ...base, checks: [null] }), ConfigError);
});

test('unknown keys in nested objects are refused', () => {
  const badDep = (patch, re) => assert.throws(() => validateConfig(withDeploy({ deployables: [{ ...app, ...patch }] })), re);
  assert.throws(() => validateConfig(withDeploy({ migrations: { paths: ['db/*.sql'], zzz: 1 } })), /migrations: unknown key zzz/);
  assert.throws(() => validateConfig(withDeploy({ requires: [{ repo: 'acme/api', deployable: 'app', zzz: 1 }] })), /requires: unknown key zzz/);
  assert.throws(() => validateConfig(withDeploy({ credentials: { ...creds, zzz: 1 } })), /credentials: unknown key zzz/);
  badDep({ bundleCheck: { file: 'out/worker.js', pattern: 'x', allow: [], zzz: 1 } }, /bundleCheck: unknown key zzz/);
  badDep({ envFiles: [{ from: '/etc/example.env', to: '.env', zzz: 1 }] }, /envFiles: unknown key zzz/);
});

test('unknown keys in liveMarker and check-level step objects are refused', () => {
  assert.throws(() => validateConfig(withDeploy({ deployables: [{ ...app, liveMarker: { path: '/', file: '.next/BUILD_ID', zzz: 1 } }] })), /liveMarker: unknown key zzz/);
  assert.throws(() => validateConfig({ ...base, checks: [{ ...base.checks[0], steps: [{ run: 'npm test', zzz: 1 }] }] }), /check unit steps: unknown key zzz/);
});

test('liveHost is checked even without probes', () => {
  // A versioned deployable needs probes, so use the direct `tick` with its probes removed to reach the rule.
  assert.throws(() => validateConfig(withDeploy({ deployables: [app, { ...tick, probes: [], liveHost: 'garbage' }] })), /liveHost must be https:\/\/host/);
});

test('land: defaults, positive numbers, no unknown keys', () => {
  assert.deepEqual(validateConfig(base).land, { deployAfterMin: 60, debounceSec: 120, liveWaitHours: 12, recheckGroups: null });
  assert.deepEqual(validateConfig({ ...base, land: { debounceSec: 30 } }).land, { deployAfterMin: 60, debounceSec: 30, liveWaitHours: 12, recheckGroups: null });
  assert.equal(validateConfig({ ...base, land: { liveWaitHours: 0.5 } }).land.liveWaitHours, 0.5);
  assert.throws(() => validateConfig({ ...base, land: { deployAfterMin: 0 } }), /land: deployAfterMin must be a positive number/);
  assert.throws(() => validateConfig({ ...base, land: { soon: 1 } }), /land: unknown key soon/);
  assert.equal(validateConfig({ ...base, land: { liveWaitHours: 24 } }).land.liveWaitHours, 24);
  assert.equal(validateConfig({ ...base, land: { deployAfterMin: 1440 } }).land.deployAfterMin, 1440);
  assert.throws(() => validateConfig({ ...base, land: { deployAfterMin: 1441 } }), /land: deployAfterMin must be at most 1440/);
  assert.throws(() => validateConfig({ ...base, land: { deployAfterMin: Infinity } }), /land: deployAfterMin must be at most 1440/);
  assert.throws(() => validateConfig({ ...base, land: { liveWaitHours: 25 } }), /land: liveWaitHours must be at most 24 \(deploy records are kept a day\)/);
  assert.throws(() => validateConfig({ ...base, land: 5 }), ConfigError);
});

test('land.recheckGroups: existing check groups, in config order; landRecheckOnly groups', () => {
  const checks = [
    { name: 'static', landRecheckOnly: true, steps: ['npm run lint'] },
    { name: 'unit', paths: ['src/**'], steps: ['npm test'] },
  ];
  const c = validateConfig({ ...base, checks, land: { recheckGroups: ['unit', 'static'] } });
  assert.deepEqual(c.land.recheckGroups, ['static', 'unit']);
  assert.equal(c.checks[0].landRecheckOnly, true);
  assert.deepEqual(c.checks[0].paths, [], 'a landRecheckOnly group needs no paths');
  assert.equal(c.checks[1].landRecheckOnly, false);
  assert.throws(() => validateConfig({ ...base, checks, land: { recheckGroups: ['static', 'lint'] } }), /land: recheckGroups names no check group: lint/);
  assert.throws(() => validateConfig({ ...base, land: { recheckGroups: [] } }), /land: recheckGroups must be a non-empty array/);
  assert.throws(() => validateConfig({ ...base, land: { recheckGroups: 'unit' } }), ConfigError);
  assert.throws(() => validateConfig({ ...base, checks: [{ ...checks[1], landRecheckOnly: 'yes' }] }), /landRecheckOnly must be true or false/);
  assert.throws(() => validateConfig({ ...base, checks: [checks[0]] }), /at least one group must not be landRecheckOnly/);
  assert.throws(() => validateConfig({ ...base, checks: [{ name: 'x', steps: ['true'] }, checks[1]] }), /check x: paths must be a non-empty array/);
  assert.deepEqual(validateConfig({ ...base, checks: [{ ...checks[0], paths: [] }, checks[1]] }).checks[0].paths, []);
  assert.throws(() => validateConfig({ ...base, checks: [{ ...checks[0], lane: 'heavy' }, checks[1]], land: { recheckGroups: ['static'] } }), /recheckGroups must be light-lane groups.*: static/);
});

test('title: words of plain letters, SHIP when there is none', () => {
  assert.equal(validateConfig(base).title, 'SHIP');
  assert.equal(validateConfig({ ...base, title: 'Example App' }).title, 'Example App');
  for (const bad of ['', ' ', 'App 2', 'Näide', 'a  b', 'x'.repeat(25), 7, null]) {
    assert.throws(() => validateConfig({ ...base, title: bad }), /title must be one or more words/, JSON.stringify(bad));
  }
});
