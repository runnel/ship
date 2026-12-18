import { writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { deployOrder } from './order.mjs';
import { DEFAULT_TITLE, TITLE } from './screen.mjs';
import { PROJECT_REF } from './supabase.mjs';

export class ConfigError extends Error {}

const TOP_KEYS = new Set(['repo', 'title', 'mainBranch', 'docsOnly', 'recheckOnMainChange', 'checks', 'deploySetup', 'deployables', 'migrations', 'requires', 'credentials', 'runtime', 'overflow', 'land', 'notify']);
const CHECK_KEYS = new Set(['name', 'lane', 'paths', 'cwd', 'install', 'env', 'stubEnv', 'steps', 'timeoutMin', 'onDeploy', 'landRecheckOnly']);
const LANES = new Set(['heavy', 'light']);
const STEP_KEYS = new Set(['run', 'env']);
const isStringArray = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');

function normaliseStep(s, where) {
  if (typeof s === 'string') return { run: s, env: {} };
  if (isObject(s)) {
    onlyKeys(s, STEP_KEYS, where);
    if (typeof s.run === 'string') return { run: s.run, env: s.env ?? {} };
  }
  return null;
}

const DEPLOYABLE_KEYS = new Set(['name', 'adapter', 'worker', 'cwd', 'paths', 'ignore', 'mode', 'install', 'build', 'env', 'envFiles',
  'bundleCheck', 'wrangler', 'wranglerConfig', 'preDeploy', 'probes', 'liveHost', 'warmup', 'liveMarker', 'after', 'timeoutMin', 'uploadTimeoutMin']);
const PROBE_KEYS = new Set(['path', 'status', 'method', 'followRedirects']);
const ENV_FILE_KEYS = new Set(['from', 'to']);
const BUNDLE_CHECK_KEYS = new Set(['file', 'pattern', 'allow']);
const LIVE_MARKER_KEYS = new Set(['path', 'file']);
const MIGRATIONS_KEYS = new Set(['paths', 'apply']);
const APPLY_KEYS = new Set(['adapter', 'project', 'label', 'tokenKey', 'dryRun']);
const REQUIRES_KEYS = new Set(['repo', 'deployable']);
const CREDENTIALS_KEYS = new Set(['file', 'map']);
const LAND_KEYS = new Set(['deployAfterMin', 'debounceSec', 'liveWaitHours', 'recheckGroups']);
const NOTIFY_KEYS = new Set(['command', 'desktop', 'timeoutSec']);
const OVERFLOW_KEYS = new Set(['workflow', 'includedMinutes', 'reservePerDay', 'reserveFloor', 'minAhead', 'maxRunning', 'runMinutes', 'timeoutMin', 'groups', 'cloudflare']);
const CLOUDFLARE_KEYS = new Set(['repo', 'branch', 'checkName', 'places', 'minAhead', 'maxRunning', 'timeoutMin', 'startMin', 'groups', 'setup', 'env']);
const PLACE_KEYS = new Set(['branch', 'checkName']);
const METHODS = new Set(['GET', 'HEAD', 'POST']);
const MODES = new Set(['versioned', 'direct']);
export const DEPLOYABLE_NAME = /^[a-z0-9][a-z0-9_-]*$/;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function onlyKeys(obj, allowed, where) {
  for (const k of Object.keys(obj)) if (!allowed.has(k)) throw new ConfigError(`${where}: unknown key ${k}`);
}
const isRelPath = (p) => typeof p === 'string' && p.length > 0 && !isAbsolute(p) && !p.split('/').includes('..');
const isStringMap = (v) => isObject(v) && Object.values(v).every((x) => typeof x === 'string');
const positive = (v, dflt, what) => {
  const n = v ?? dflt;
  if (typeof n !== 'number' || !(n > 0)) throw new ConfigError(`${what} must be a positive number`);
  return n;
};

// How `ship migrations apply` reaches the database. The token is read from the file that
// `credentials` names, by the key `tokenKey` (default SUPABASE_ACCESS_TOKEN); it is not in
// `credentials.map`, so no deploy step ever sees it.
function normaliseApply(a) {
  if (!isObject(a)) throw new ConfigError('migrations.apply must be { adapter: "supabase", project: "<project ref>" }');
  onlyKeys(a, APPLY_KEYS, 'migrations.apply');
  if (a.adapter !== 'supabase') throw new ConfigError('migrations.apply.adapter must be "supabase"');
  if (typeof a.project !== 'string' || !PROJECT_REF.test(a.project)) throw new ConfigError('migrations.apply.project must be a Supabase project reference');
  if (a.label !== undefined && !(typeof a.label === 'string' && a.label.length > 0 && a.label.length <= 40)) throw new ConfigError('migrations.apply.label must be a short string');
  if (a.tokenKey !== undefined && !(typeof a.tokenKey === 'string' && /^[A-Z][A-Z0-9_]*$/.test(a.tokenKey))) throw new ConfigError('migrations.apply.tokenKey must be an environment-style name such as SUPABASE_ACCESS_TOKEN');
  if (a.dryRun !== undefined && typeof a.dryRun !== 'boolean') throw new ConfigError('migrations.apply.dryRun must be true or false');
  return { adapter: 'supabase', project: a.project, label: a.label ?? null, tokenKey: a.tokenKey ?? 'SUPABASE_ACCESS_TOKEN', dryRun: a.dryRun ?? true };
}

// Steps of deploySetup/preDeploy may also name a cwd (relative to the worktree / deployable cwd).
function normaliseDeployStep(s, where) {
  if (typeof s === 'string') return { run: s, env: {}, cwd: null };
  if (isObject(s) && typeof s.run === 'string' && Object.keys(s).every((k) => ['run', 'env', 'cwd'].includes(k))
      && (s.env === undefined || isStringMap(s.env)) && (s.cwd == null || isRelPath(s.cwd))) {
    return { run: s.run, env: s.env ?? {}, cwd: s.cwd ?? null };
  }
  throw new ConfigError(`${where}: steps must be commands or { run, env, cwd } with a relative cwd`);
}

function normaliseProbe(p, where) {
  if (!isObject(p)) throw new ConfigError(`${where}: probes must be objects`);
  for (const k of Object.keys(p)) if (!PROBE_KEYS.has(k)) throw new ConfigError(`${where}: unknown probe key ${k}`);
  if (typeof p.path !== 'string' || !p.path.startsWith('/')) throw new ConfigError(`${where}: probe path must start with /`);
  if (!Number.isInteger(p.status) || p.status < 100 || p.status > 599) throw new ConfigError(`${where}: probe status must be an HTTP status`);
  const method = p.method ?? 'GET';
  if (!METHODS.has(method)) throw new ConfigError(`${where}: probe method must be GET, HEAD or POST`);
  return { path: p.path, status: p.status, method, followRedirects: Boolean(p.followRedirects) };
}

function normaliseDeployable(x) {
  if (!isObject(x)) throw new ConfigError('deployables must be objects');
  const where = `deployable ${x.name ?? '?'}`;
  for (const k of Object.keys(x)) if (!DEPLOYABLE_KEYS.has(k)) throw new ConfigError(`${where}: unknown key ${k}`);
  if (typeof x.name !== 'string' || !DEPLOYABLE_NAME.test(x.name)) throw new ConfigError(`deployable name must match ${DEPLOYABLE_NAME} (got ${JSON.stringify(x.name)})`);
  if ((x.adapter ?? 'workers') !== 'workers') throw new ConfigError(`${where}: adapter must be "workers"`);
  if (typeof x.worker !== 'string' || !x.worker) throw new ConfigError(`${where}: worker (the Cloudflare script name) is required`);
  if (!MODES.has(x.mode)) throw new ConfigError(`${where}: mode must be "versioned" or "direct"`);
  const cwd = x.cwd ?? '.';
  if (!isRelPath(cwd)) throw new ConfigError(`${where}: cwd must be a relative path inside the repo`);
  if (!isStringArray(x.paths) || x.paths.length === 0) throw new ConfigError(`${where}: paths must be a non-empty array of globs`);
  if (x.ignore !== undefined && !isStringArray(x.ignore)) throw new ConfigError(`${where}: ignore must be an array of globs`);
  const wrangler = x.wrangler ?? (cwd === '.' ? 'node_modules/.bin/wrangler' : `${cwd}/node_modules/.bin/wrangler`);
  if (!isRelPath(wrangler)) throw new ConfigError(`${where}: wrangler must be a path relative to the repo root`);
  if (x.wranglerConfig != null && !isRelPath(x.wranglerConfig)) throw new ConfigError(`${where}: wranglerConfig must be relative to cwd`);
  for (const k of ['install', 'build']) if (x[k] != null && typeof x[k] !== 'string') throw new ConfigError(`${where}: ${k} must be a command`);
  if (x.env !== undefined && !isStringMap(x.env)) throw new ConfigError(`${where}: env must map names to strings`);
  const envFiles = x.envFiles ?? [];
  if (!Array.isArray(envFiles) || !envFiles.every((f) => isObject(f) && typeof f.from === 'string' && isAbsolute(f.from) && isRelPath(f.to))) {
    throw new ConfigError(`${where}: envFiles must be [{ from: <absolute path>, to: <repo-relative path> }]`);
  }
  for (const f of envFiles) onlyKeys(f, ENV_FILE_KEYS, `${where} envFiles`);
  let bundleCheck = null;
  if (x.bundleCheck != null) {
    const b = x.bundleCheck;
    let ok = isObject(b) && typeof b.file === 'string' && typeof b.pattern === 'string' && isStringArray(b.allow);
    if (ok) try { new RegExp(b.pattern, 'g'); } catch { ok = false; }
    if (!ok) throw new ConfigError(`${where}: bundleCheck must be { file, pattern (a valid RegExp), allow: [strings] }`);
    onlyKeys(b, BUNDLE_CHECK_KEYS, `${where} bundleCheck`);
    bundleCheck = { file: b.file, pattern: b.pattern, allow: b.allow };
  }
  if (x.probes != null && !Array.isArray(x.probes)) throw new ConfigError(`${where}: probes must be an array`);
  const probes = (x.probes ?? []).map((p) => normaliseProbe(p, where));
  if (x.mode === 'versioned' && probes.length === 0) throw new ConfigError(`${where}: a versioned deployable needs probes`);
  const liveHost = x.liveHost ?? null;
  if ((liveHost !== null || probes.length > 0) && (typeof liveHost !== 'string' || !/^https:\/\/[^/\s]+$/.test(liveHost))) {
    throw new ConfigError(`${where}: liveHost must be https://host with no path or trailing slash`);
  }
  const warmup = x.warmup ?? [];
  if (!isStringArray(warmup) || !warmup.every((p) => p.startsWith('/'))) throw new ConfigError(`${where}: warmup must be paths starting with /`);
  let liveMarker = null;
  if (x.liveMarker != null) {
    const m = x.liveMarker;
    if (x.mode !== 'versioned') throw new ConfigError(`${where}: liveMarker is only for versioned deployables`);
    if (!isObject(m) || typeof m.path !== 'string' || !m.path.startsWith('/') || !isRelPath(m.file)) throw new ConfigError(`${where}: liveMarker must be { path: '/…', file: <relative to cwd> }`);
    onlyKeys(m, LIVE_MARKER_KEYS, `${where} liveMarker`);
    liveMarker = { path: m.path, file: m.file };
  }
  const after = x.after ?? [];
  if (!isStringArray(after)) throw new ConfigError(`${where}: after must be an array of deployable names`);
  if (x.preDeploy != null && !Array.isArray(x.preDeploy)) throw new ConfigError(`${where}: preDeploy must be an array`);
  return {
    name: x.name, adapter: 'workers', worker: x.worker, cwd, paths: x.paths, ignore: x.ignore ?? [], mode: x.mode,
    install: x.install ?? null, build: x.build ?? null, env: x.env ?? {}, envFiles, bundleCheck,
    wrangler, wranglerConfig: x.wranglerConfig ?? null,
    preDeploy: (x.preDeploy ?? []).map((s) => normaliseDeployStep(s, `${where} preDeploy`)),
    probes, liveHost, warmup, liveMarker, after,
    timeoutMin: positive(x.timeoutMin, 30, `${where}: timeoutMin`),
    uploadTimeoutMin: positive(x.uploadTimeoutMin, 10, `${where}: uploadTimeoutMin`),
  };
}

// ship land's timing: when it starts a deploy (the line quiet for debounceSec, or a merge waiting
// deployAfterMin) and how long it waits for live after the merge. A land judges by the deploy
// records, which are kept a day, so it waits a day at most. `recheckGroups`: the check groups a land
// runs again, instead of the full check, when main moved in a way that cannot touch the pull request
// (docs/checks-and-merge.md); null runs the full check every time.
function normaliseLand(l, checks) {
  if (l == null) l = {};
  if (!isObject(l)) throw new ConfigError('land must be { deployAfterMin, debounceSec, liveWaitHours, recheckGroups }');
  onlyKeys(l, LAND_KEYS, 'land');
  const liveWaitHours = positive(l.liveWaitHours, 12, 'land: liveWaitHours');
  if (liveWaitHours > 24) throw new ConfigError('land: liveWaitHours must be at most 24 (deploy records are kept a day)');
  const deployAfterMin = positive(l.deployAfterMin, 60, 'land: deployAfterMin');
  if (!(deployAfterMin <= 24 * 60)) throw new ConfigError('land: deployAfterMin must be at most 1440 (a day)');
  let recheckGroups = null;
  if (l.recheckGroups != null) { // null: a config that was already normalised
    if (!isStringArray(l.recheckGroups) || l.recheckGroups.length === 0) throw new ConfigError('land: recheckGroups must be a non-empty array of check group names');
    const unknown = l.recheckGroups.filter((g) => !checks.some((c) => c.name === g));
    if (unknown.length > 0) throw new ConfigError(`land: recheckGroups names no check group: ${unknown.join(', ')}`);
    // The short re-check runs in the light lane: a heavy group there would run beside another heavy check.
    const heavy = l.recheckGroups.filter((g) => checks.find((c) => c.name === g).lane === 'heavy');
    if (heavy.length > 0) throw new ConfigError(`land: recheckGroups must be light-lane groups (the short re-check runs in the light lane): ${heavy.join(', ')}`);
    // Config order, as for any check: a group listed first (one that installs dependencies) runs first.
    recheckGroups = checks.map((c) => c.name).filter((n) => l.recheckGroups.includes(n));
  }
  return {
    deployAfterMin,
    debounceSec: positive(l.debounceSec, 120, 'land: debounceSec'),
    liveWaitHours,
    recheckGroups,
  };
}

// How ship tells the owner that a land waits on them (lib/notify.mjs). `command` is an argv array (no
// shell) that gets the message on stdin; `desktop` shows a macOS notification when there is no
// command or it fails. No block: ship tells nobody but its own output.
function normaliseNotify(n) {
  if (n == null) return null;
  if (!isObject(n)) throw new ConfigError('notify must be { command: [file, ...args], desktop, timeoutSec }');
  onlyKeys(n, NOTIFY_KEYS, 'notify');
  const command = n.command ?? null;
  if (command !== null && !(isStringArray(command) && command.length > 0 && command.every((a) => a.length > 0))) {
    throw new ConfigError('notify: command must be a non-empty array of strings (the file and its arguments; the message comes on stdin)');
  }
  if (n.desktop !== undefined && typeof n.desktop !== 'boolean') throw new ConfigError('notify: desktop must be true or false');
  const timeoutSec = positive(n.timeoutSec, 30, 'notify: timeoutSec');
  if (timeoutSec > 300) throw new ConfigError('notify: timeoutSec must be at most 300');
  return { command, desktop: n.desktop ?? true, timeoutSec };
}

// Running a check on GitHub's free minutes when the heavy lane's line is long. The three amounts have
// no defaults: what the account includes and what must stay free for its other work are not ship's
// to assume, and without a reserve the minutes could run out.
function normaliseOverflow(o, checks, repo) {
  if (!isObject(o)) throw new ConfigError('overflow must be an object');
  onlyKeys(o, OVERFLOW_KEYS, 'overflow');
  if (typeof o.workflow !== 'string' || !/^[\w.-]+\.ya?ml$/.test(o.workflow)) throw new ConfigError('overflow: workflow must be a file name in .github/workflows');
  for (const k of ['includedMinutes', 'reservePerDay', 'reserveFloor']) {
    if (typeof o[k] !== 'number' || !(o[k] > 0)) throw new ConfigError(`overflow: ${k} must be a positive number`);
  }
  const count = (v, dflt, what) => {
    const n = v ?? dflt;
    if (!Number.isInteger(n) || n < 1) throw new ConfigError(`overflow: ${what} must be a whole number of at least 1`);
    return n;
  };
  if (o.groups !== undefined && !isStringArray(o.groups)) throw new ConfigError('overflow: groups must be an array of check names');
  for (const g of o.groups ?? []) if (!checks.some((c) => c.name === g)) throw new ConfigError(`overflow: unknown check ${g}`);
  const cloudflare = o.cloudflare == null ? null : normaliseCloudflare(o.cloudflare, checks, repo);
  return {
    workflow: o.workflow,
    includedMinutes: o.includedMinutes,
    reservePerDay: o.reservePerDay,
    reserveFloor: o.reserveFloor,
    minAhead: count(o.minAhead, 4, 'minAhead'),
    maxRunning: count(o.maxRunning, 2, 'maxRunning'),
    runMinutes: positive(o.runMinutes, 20, 'overflow: runMinutes'),
    timeoutMin: positive(o.timeoutMin, 40, 'overflow: timeoutMin'),
    groups: o.groups ?? null,
    cloudflare,
  };
}

// One place on Cloudflare: a branch of the runner repository and the name of the check run that the Worker
// building it leaves.
function normalisePlace(p, where) {
  if (typeof p.branch !== 'string' || !/^[A-Za-z0-9][\w./-]*$/.test(p.branch) || /\.\.|\/\/|[./]$|\.lock$/.test(p.branch)) throw new ConfigError(`${where}: branch must be a plain branch name`);
  if (typeof p.checkName !== 'string' || p.checkName.trim() === '') throw new ConfigError(`${where}: checkName must be the name of the check run the build leaves (such as "Workers Builds: <worker name>")`);
  return { branch: p.branch, checkName: p.checkName };
}

// Running a check on Cloudflare Workers Builds when the heavy lane's line is long: ship pushes a commit
// to a branch of a private repository `repo`, which a Worker builds from, and reads the result off the
// check run the build leaves there. Nothing about Cloudflare's account is configured here: ship has no
// credential for it. `repo` must be another repository than this one: its branches are force-pushed.
// A Worker builds one commit of its branch at a time, and a newer push skips a build still waiting, so a
// branch is one place: `branch` and `checkName` for one, `places` for one per Worker.
function normaliseCloudflare(c, checks, repo) {
  const where = 'overflow.cloudflare';
  if (!isObject(c)) throw new ConfigError(`${where} must be an object`);
  onlyKeys(c, CLOUDFLARE_KEYS, where);
  if (typeof c.repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(c.repo)) throw new ConfigError(`${where}: repo must be "owner/name"`);
  if (c.repo.toLowerCase() === repo.toLowerCase()) throw new ConfigError(`${where}: repo must be another repository than ${repo}: ship force-pushes its branches`);
  let places;
  if (c.places !== undefined) {
    if (c.branch !== undefined || c.checkName !== undefined) throw new ConfigError(`${where}: give places, or branch and checkName, not both`);
    if (!Array.isArray(c.places) || c.places.length === 0) throw new ConfigError(`${where}: places must be a list of { branch, checkName }, one per Worker`);
    places = c.places.map((p, i) => {
      if (!isObject(p)) throw new ConfigError(`${where}.places[${i}] must be { branch, checkName }`);
      onlyKeys(p, PLACE_KEYS, `${where}.places[${i}]`);
      return normalisePlace(p, `${where}.places[${i}]`);
    });
    const twice = (k) => places.find((p, i) => places.findIndex((q) => q[k] === p[k]) !== i)?.[k];
    if (twice('branch')) throw new ConfigError(`${where}: places share the branch ${twice('branch')}: a branch builds one commit at a time`);
    if (twice('checkName')) throw new ConfigError(`${where}: places share the check name ${twice('checkName')}: each place is a Worker of its own`);
  } else {
    places = [normalisePlace(c, where)];
  }
  const count = (v, dflt, what) => {
    const n = v ?? dflt;
    if (!Number.isInteger(n) || n < 1) throw new ConfigError(`${where}: ${what} must be a whole number of at least 1`);
    return n;
  };
  if (c.groups !== undefined && !isStringArray(c.groups)) throw new ConfigError(`${where}: groups must be an array of check names`);
  for (const g of c.groups ?? []) if (!checks.some((k) => k.name === g)) throw new ConfigError(`${where}: unknown check ${g}`);
  if (c.setup != null && !isRelPath(c.setup)) throw new ConfigError(`${where}: setup must be a file in the repository, as a relative path`);
  const env = c.env ?? {};
  if (!isObject(env) || !Object.values(env).every((vars) => isStringMap(vars) && Object.keys(vars).every((k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)))) {
    throw new ConfigError(`${where}: env must map a check name to { NAME: "value" }`);
  }
  for (const g of Object.keys(env)) if (!checks.some((k) => k.name === g)) throw new ConfigError(`${where}: env names an unknown check ${g}`);
  return {
    repo: c.repo,
    places,
    minAhead: count(c.minAhead, 2, 'minAhead'),
    // No more builds at once than there are places: a second commit on a branch waits for the first build,
    // or is skipped. A larger number in an older config is read as all the places.
    maxRunning: Math.min(count(c.maxRunning, places.length, 'maxRunning'), places.length),
    timeoutMin: positive(c.timeoutMin, 25, `${where}: timeoutMin`),
    startMin: positive(c.startMin, 10, `${where}: startMin`),
    groups: c.groups ?? null,
    setup: c.setup ?? null,
    env,
  };
}

export function validateConfig(raw) {
  if (!raw || typeof raw !== 'object') throw new ConfigError('config must export an object');
  for (const k of Object.keys(raw)) if (!TOP_KEYS.has(k)) throw new ConfigError(`unknown key: ${k}`);
  if (typeof raw.repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(raw.repo)) throw new ConfigError('repo must be "owner/name"');
  if (raw.title !== undefined && !(typeof raw.title === 'string' && raw.title.length <= 24 && TITLE.test(raw.title))) {
    throw new ConfigError('title must be one or more words of the letters A-Z, at most 24 characters');
  }
  const docsOnly = raw.docsOnly ?? [];
  if (!isStringArray(docsOnly)) throw new ConfigError('docsOnly must be an array of globs');
  const recheckOnMainChange = raw.recheckOnMainChange ?? [];
  if (!isStringArray(recheckOnMainChange)) throw new ConfigError('recheckOnMainChange must be an array of globs');
  // Globs are anchored at the repository root and have no directory shorthand; a shape that can
  // never match would switch the gate off without a word.
  for (const g of recheckOnMainChange) {
    if (g === '' || g.startsWith('./') || g.startsWith('/') || g.endsWith('/')) {
      throw new ConfigError(`recheckOnMainChange: ${JSON.stringify(g)} can never match (globs are relative to the repository root: no leading ./ or /, no trailing /; use dir/**)`);
    }
  }
  if (!Array.isArray(raw.deployables ?? [])) throw new ConfigError('deployables must be an array');
  const deployables = (raw.deployables ?? []).map(normaliseDeployable);
  const seen = new Set();
  for (const d of deployables) {
    if (seen.has(d.name)) throw new ConfigError(`duplicate deployable name: ${d.name}`);
    seen.add(d.name);
  }
  try { deployOrder(deployables); } catch (e) { throw new ConfigError(e.message); }
  if (!Array.isArray(raw.deploySetup ?? [])) throw new ConfigError('deploySetup must be an array');
  const deploySetup = (raw.deploySetup ?? []).map((s) => normaliseDeployStep(s, 'deploySetup'));
  const migrations = raw.migrations ?? null;
  if (migrations !== null && !(isObject(migrations) && isStringArray(migrations.paths) && migrations.paths.length > 0)) {
    throw new ConfigError('migrations must be { paths: [globs] }');
  }
  if (migrations !== null) onlyKeys(migrations, MIGRATIONS_KEYS, 'migrations');
  const requires = raw.requires ?? [];
  if (!Array.isArray(requires) || !requires.every((r) => isObject(r) && /^[\w.-]+\/[\w.-]+$/.test(r.repo ?? '') && typeof r.deployable === 'string')) {
    throw new ConfigError('requires must be [{ repo: "owner/name", deployable }]');
  }
  for (const r of requires) onlyKeys(r, REQUIRES_KEYS, 'requires');
  const credentials = raw.credentials ?? null;
  if (credentials !== null && !(isObject(credentials) && typeof credentials.file === 'string' && isAbsolute(credentials.file) && isStringMap(credentials.map))) {
    throw new ConfigError('credentials must be { file: <absolute path>, map: { ENV_NAME: "FILE_KEY" } }');
  }
  if (credentials !== null) onlyKeys(credentials, CREDENTIALS_KEYS, 'credentials');
  const apply = migrations?.apply === undefined ? null : normaliseApply(migrations.apply);
  if (apply && !credentials) throw new ConfigError('migrations.apply needs credentials');
  if (apply && (Object.keys(credentials.map).includes(apply.tokenKey) || Object.values(credentials.map).includes(apply.tokenKey))) {
    throw new ConfigError(`migrations.apply: ${apply.tokenKey} is in credentials.map, which would hand the database token to every deploy step; remove it from the map (ship reads it by key when it applies a migration)`);
  }
  if (deployables.length > 0) {
    if (!credentials) throw new ConfigError('deployables need credentials');
    for (const k of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']) {
      if (!credentials.map[k]) throw new ConfigError(`credentials.map needs ${k}`);
    }
  }
  if (!Array.isArray(raw.checks) || raw.checks.length === 0) throw new ConfigError('checks must be a non-empty array');

  const names = new Set();
  const checks = raw.checks.map((c) => {
    if (!isObject(c)) throw new ConfigError('checks entries must be objects');
    for (const k of Object.keys(c)) if (!CHECK_KEYS.has(k)) throw new ConfigError(`check ${c.name ?? '?'}: unknown key ${k}`);
    if (typeof c.name !== 'string' || !c.name) throw new ConfigError('every check needs a name');
    if (names.has(c.name)) throw new ConfigError(`duplicate check name: ${c.name}`);
    names.add(c.name);
    const lane = c.lane ?? 'light';
    if (!LANES.has(lane)) throw new ConfigError(`check ${c.name}: lane must be "heavy" or "light"`);
    if (c.landRecheckOnly !== undefined && typeof c.landRecheckOnly !== 'boolean') throw new ConfigError(`check ${c.name}: landRecheckOnly must be true or false`);
    // A group only a land's re-check runs is never selected by the files a pull request changes.
    if (c.landRecheckOnly && (c.paths === undefined || (Array.isArray(c.paths) && c.paths.length === 0))) c = { ...c, paths: [] };
    else if (!isStringArray(c.paths) || c.paths.length === 0) throw new ConfigError(`check ${c.name}: paths must be a non-empty array of globs`);
    const steps = Array.isArray(c.steps) ? c.steps.map((s) => normaliseStep(s, `check ${c.name} steps`)) : [];
    if (steps.length === 0 || steps.includes(null)) throw new ConfigError(`check ${c.name}: steps must be a non-empty array of commands or { run, env }`);
    const timeoutMin = c.timeoutMin ?? 30;
    if (typeof timeoutMin !== 'number' || !(timeoutMin > 0)) throw new ConfigError(`check ${c.name}: timeoutMin must be a positive number`);
    return {
      name: c.name,
      lane,
      paths: c.paths,
      cwd: c.cwd ?? '.',
      install: c.install ?? null,
      env: c.env ?? {},
      stubEnv: c.stubEnv ?? {},
      steps,
      timeoutMin,
      onDeploy: Boolean(c.onDeploy),
      landRecheckOnly: Boolean(c.landRecheckOnly),
    };
  });

  if (checks.every((c) => c.landRecheckOnly)) throw new ConfigError('checks: at least one group must not be landRecheckOnly (an ordinary check runs only those)');

  return {
    repo: raw.repo,
    title: raw.title ?? DEFAULT_TITLE,
    mainBranch: raw.mainBranch ?? 'main',
    docsOnly,
    recheckOnMainChange,
    checks,
    deploySetup,
    deployables,
    migrations: migrations && (apply ? { paths: migrations.paths, apply } : { paths: migrations.paths }),
    requires,
    credentials,
    runtime: raw.runtime ?? {},
    overflow: raw.overflow == null ? null : normaliseOverflow(raw.overflow, checks, raw.repo),
    land: normaliseLand(raw.land, checks),
    notify: normaliseNotify(raw.notify),
  };
}

// `source` is the text of a ship.config.mjs (read from git, not from disk, so the gate comes
// from the base branch). It is written to a private temp file and imported from there. `root: null`
// reads it without a checkout: an object export loads, a function export (which may read files under
// its root) is not called and throws with `needsTree` set.
export async function loadConfigSource(source, { root }) {
  const dir = await mkdtemp(join(tmpdir(), 'ship-config-'));
  const file = join(dir, 'ship.config.mjs');
  try {
    await writeFile(file, source);
    const mod = await import(pathToFileURL(file).href);
    const exported = mod.default;
    if (typeof exported === 'function' && root === null) throw Object.assign(new Error('a function config needs a checkout'), { needsTree: true });
    const raw = typeof exported === 'function' ? await exported({ root }) : exported;
    return validateConfig(raw);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
