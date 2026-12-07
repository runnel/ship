// Which commit is live on a Worker, read from the `sha:` annotations ship writes on every deploy,
// adopt and rollback.
export const SHA_MESSAGE = /^sha:([0-9a-f]{40})(?![0-9a-f])/;

export const parseSha = (message) => (typeof message === 'string' ? message.match(SHA_MESSAGE)?.[1] ?? null : null);
const messageOf = (x) => x?.annotations?.['workers/message'];
const newestFirst = (deployments) => [...deployments].sort((a, b) => Date.parse(b.created_on) - Date.parse(a.created_on));
const single = (d) => d.versions.length === 1 && d.versions[0].percentage === 100;
const MAX_SECRET_CHAIN = 50;

// A version that changed only secrets on the version below it: one Cloudflare marks so (`wrangler
// secret put`), or one readLive proved to be such a copy (`history.copies`).
export const isSecretChange = (v, history) => v.annotations?.['workers/triggered_by'] === 'secret' || Boolean(history.copies?.has(v.id));

// `history` is { deployments, versions, copies? }. A version made outside ship ends the search with
// its id as `outside`.
export function codeSha(versionId, history, depth = 0) {
  if (depth > MAX_SECRET_CHAIN) return { sha: null, reason: 'too many secret changes in a row to follow' };
  const { deployments, versions } = history;
  for (const d of newestFirst(deployments)) {
    if (single(d) && d.versions[0].version_id === versionId) {
      const s = parseSha(messageOf(d));
      if (s) return { sha: s };
    }
  }
  const v = versions.find((x) => x.id === versionId);
  if (!v) return { sha: null, reason: `version ${versionId.slice(0, 8)} is older than the history ship reads` };
  const own = parseSha(messageOf(v));
  if (own) return { sha: own };
  if (isSecretChange(v, history)) {
    const before = versions.find((x) => x.number === v.number - 1);
    if (!before) return { sha: null, reason: `version ${versionId.slice(0, 8)} is a secret change on a version older than the history ship reads` };
    return codeSha(before.id, history, depth + 1);
  }
  const m = messageOf(v);
  return { sha: null, outside: v.id, reason: `version ${versionId.slice(0, 8)} was made outside ship (${m ? JSON.stringify(m.slice(0, 40)) : 'no message'})` };
}

export const SPLIT_TEXT = 'the current deployment splits traffic between versions';

export function resolveLive(history) {
  const current = newestFirst(history.deployments)[0];
  if (!current) return { state: 'none' };
  if (!single(current)) return { state: 'unknown', reason: SPLIT_TEXT };
  const versionId = current.versions[0].version_id;
  const own = parseSha(messageOf(current));
  if (own) return { state: 'known', sha: own, versionId };
  const code = codeSha(versionId, history);
  if (code.sha) return { state: 'known', sha: code.sha, versionId };
  return { state: 'unknown', reason: code.reason, versionId, ...(code.outside ? { outside: code.outside } : {}) };
}

// Bindings whose values are secrets: a secret change replaces these and nothing else.
const SECRET_BINDINGS = new Set(['secret_text', 'secret_key']);
// JSON with every object's keys sorted, so two answers compare by content, not by key order.
const canonical = (x) => JSON.stringify(x, (_, v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  : v));
const byName = (a, b) => (a?.name < b?.name ? -1 : a?.name > b?.name ? 1 : 0);
const codeAndSettings = (detail) => {
  const res = detail?.resources;
  const etag = res?.script?.etag;
  if (typeof etag !== 'string' || etag === '' || !res.script_runtime || !Array.isArray(res.bindings)) return null;
  return canonical({
    etag, placement: res.script.placement_mode ?? null, cache: detail.cache_options ?? null, runtime: res.script_runtime,
    bindings: res.bindings.filter((b) => !SECRET_BINDINGS.has(b?.type)).sort(byName),
  });
};

// Whether two version details (cf.version) have the same code and settings: the same script etag,
// placement and cache options, the same runtime settings (compatibility date and flags, usage model)
// and the same bindings once secrets are left out. A detail without an etag, runtime or bindings
// proves nothing. Static assets are not compared: the answer carries no hash of them, so a hand
// deploy that changes only assets over a byte-identical script reads as a copy.
export function sameCode(a, b) {
  const x = codeAndSettings(a);
  return x !== null && x === codeAndSettings(b);
}

// A version wrangler copies for a secret change (`versions secret put`, `secret bulk`, `secret
// delete`): its upload time is when the secret changed, not when its code was uploaded.
export const madeBySecretCopy = (version) => /^(Updated secret|Bulk updated \d+ secrets?|Deleted secret)\b/.test(messageOf(version) ?? '');

// How many versions made outside ship, one on top of the other, readLive tries to prove copies.
const MAX_COPIES = 5;

// Reads a Worker's history and resolves what is live, as { history, live }. Cloudflare marks only
// `wrangler secret put` as a secret change; `wrangler secret bulk`, `wrangler versions secret put`
// and the dashboard make versions that read as made outside ship. Such a version whose code and
// settings are those of the version below it (sameCode) is a copy, and is followed like a marked
// secret change. Whatever is not proven so (other code, a changed var or compatibility setting, an
// answer without an etag, a read that fails) leaves live unknown.
export async function readLive(cf, worker) {
  const [deployments, versions] = await Promise.all([cf.deployments(worker), cf.versions(worker)]);
  const history = { deployments, versions, copies: new Set() };
  let live = resolveLive(history);
  for (let i = 0; i < MAX_COPIES && live.outside; i++) {
    const v = versions.find((x) => x.id === live.outside);
    const below = versions.find((x) => x.number === v.number - 1);
    if (!below) break;
    let copy;
    try {
      copy = sameCode(...(await Promise.all([cf.version(worker, v.id), cf.version(worker, below.id)])));
    } catch (e) {
      return { history, live: { ...live, readFailed: true, reason: `${live.reason}; reading it in full failed: ${String(e.message).split('\n')[0]}` } };
    }
    if (!copy) break;
    history.copies.add(v.id);
    live = resolveLive(history);
  }
  return { history, live };
}

// The current version, for comparing one read of the deployments with another: the version id
// when the newest deployment sends all traffic to one version, SPLIT when it splits traffic, null
// when there is none. A split is never the version ship promoted, nor a rollback's target, even
// when that version is one of its versions.
export const SPLIT = 'split';
export function currentOf(deployments) {
  const current = newestFirst(deployments)[0];
  if (!current) return null;
  return single(current) ? current.versions[0].version_id : SPLIT;
}
export const describeCurrent = (current) => (current === SPLIT ? SPLIT_TEXT : current ? `version ${current.slice(0, 8)} is live` : 'no version is live');

export const newestVersion = (versions) => [...versions].sort((a, b) => b.number - a.number)[0] ?? null;

// The rollback target: the newest earlier deployment whose code is known and differs from live;
// failing that, the newest older version with such code.
export function previousCode(history, live) {
  const { deployments, versions } = history;
  for (const d of newestFirst(deployments).slice(1)) {
    if (!single(d) || d.versions[0].version_id === live.versionId) continue;
    const sha = parseSha(messageOf(d)) ?? codeSha(d.versions[0].version_id, history).sha;
    if (sha && sha !== live.sha) return { versionId: d.versions[0].version_id, sha, created_on: d.created_on, deployed: true };
  }
  // A target need not have been deployed through a recorded deployment: the history pages end, or
  // it was only ever reached through secret changes. Older versions whose code is known count too.
  const liveNumber = versions.find((v) => v.id === live.versionId)?.number ?? Infinity;
  for (const v of [...versions].sort((a, b) => b.number - a.number)) {
    if (v.number >= liveNumber || isSecretChange(v, history)) continue;
    const sha = codeSha(v.id, history).sha;
    if (sha && sha !== live.sha) {
      const deployed = deployments.some((d) => d.versions.some((x) => x.version_id === v.id));
      return { versionId: v.id, sha, created_on: v.metadata.created_on, deployed };
    }
  }
  return null;
}

// Secret changes a rollback from `fromVersionId` to `toVersionId` would undo; null when either
// version is outside the history that was read, so they cannot be counted.
export function secretChangesBetween(history, fromVersionId, toVersionId) {
  const { versions } = history;
  const from = versions.find((v) => v.id === fromVersionId);
  const to = versions.find((v) => v.id === toVersionId);
  if (!from || !to) return null;
  return versions.filter((v) => isSecretChange(v, history) && v.number > to.number && v.number <= from.number);
}
