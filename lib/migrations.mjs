import { basename } from 'node:path';

// Numbered migrations run in prefix order, so two files with one prefix are a collision whatever
// their names. A file without a leading `<digits>_` is not numbered and never clashes.
export function migrationPrefix(path) {
  return basename(path).match(/^(\d+)_/)?.[1] ?? null;
}

export function prefixClashes({ ours, others }) {
  const wanted = new Set(ours.map(migrationPrefix).filter(Boolean));
  const out = [];
  for (const pr of others) {
    for (const file of pr.files) {
      const prefix = migrationPrefix(file);
      if (prefix && wanted.has(prefix)) out.push({ prefix, number: pr.number, file });
    }
  }
  return out.sort((a, b) => a.number - b.number);
}

// What a migration says about itself: the first paragraph of the comment it starts with, on one line,
// without the file's own name or number in front and cut after a sentence when it is long.
export function migrationDescription(path, sql, { max = 240 } = {}) {
  const lines = [];
  for (const raw of sql.split('\n')) {
    const text = /^\s*--+(.*)$/.exec(raw)?.[1].trim();
    if (text === undefined ? raw.trim() : /^ship:verify\b/.test(text) && lines.length > 0) break;
    if (!text || /^\W+$/.test(text)) {
      if (lines.length > 0) break;
    } else if (!/^ship:verify\b/.test(text) && text !== basename(path)) {
      lines.push(text);
    }
  }
  const number = migrationPrefix(path);
  const text = lines.join(' ').replace(/\s+/g, ' ').replace(new RegExp(`^(?:migration )?${number ?? '\\d+'} ?[—–:-] ?`, 'i'), '');
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const sentence = cut.lastIndexOf('. ');
  return `${sentence > max / 3 ? cut.slice(0, sentence + 1) : cut.slice(0, cut.lastIndexOf(' '))} …`;
}

// The sentence of a migration's comments that says the new code goes live before it, if there is one:
// `ship land` applies first and deploys after, which is the wrong way round for such a file.
const CODE_FIRST = /\b(?:code[- ]first|deploy first|(?<!\bbefore or )after (?:the |its |this )?(?:new code|deploy))\b/i;
export function codeFirstNote(sql) {
  const comments = sql.split('\n').map((l) => /^\s*--+(.*)$/.exec(l)?.[1].trim() ?? '').join(' ').replace(/\s+/g, ' ');
  const note = comments.split(/(?<=[.;]) /).find((sentence) => CODE_FIRST.test(sentence))?.trim().replace(/[.;]$/, '');
  if (!note || note.length <= 160) return note ?? null;
  const from = note.slice(CODE_FIRST.exec(note).index);
  return from.length <= 160 ? `… ${from}` : `… ${from.slice(0, from.lastIndexOf(' ', 160))} …`;
}

// Migration paths in number order; files without a number sort by name after the numbered ones.
export function byNumber(a, b) {
  const pa = migrationPrefix(a);
  const pb = migrationPrefix(b);
  if (pa !== null && pb !== null) {
    const [x, y] = [BigInt(pa), BigInt(pb)];
    return x < y ? -1 : x > y ? 1 : basename(a).localeCompare(basename(b));
  }
  return pa !== null ? -1 : pb !== null ? 1 : basename(a).localeCompare(basename(b));
}

// How the migrations on main stand in the ledger, for `ship status`: the ones ship applied and
// proved from the database, the ones it found already in place and recorded, and the ones that were
// only acked (the owner's word, never checked). `clearances` is state.readClearances; a file that is
// not in it is not cleared and not counted.
export function clearanceLines(migrations, clearances, { show = 3, time = String } = {}) {
  const cleared = migrations.filter((f) => clearances.has(f)).sort(byNumber);
  const of = (kind) => cleared.filter((f) => clearances.get(f).kind === kind);
  const [applied, verified, bare] = [of('applied'), of('verified'), of('ack')];
  const newest = (files, describe) => files.slice(-show).reverse().map(describe).join(', ');
  const proof = (f) => {
    const c = clearances.get(f);
    return `${basename(f)} (${c.checks} post-conditions, ${c.by ?? '?'}, ${time(c.at)})`;
  };
  const out = [`  proof: ${applied.length} applied and proven by ship, ${verified.length} found in place and recorded, ${bare.length} acked only (never checked against the database)`];
  if (applied.length > 0) out.push(`  newest applied: ${newest(applied, proof)}`);
  if (verified.length > 0) out.push(`  newest found in place: ${newest(verified, proof)}`);
  if (bare.length > 0) out.push(`  newest acked only: ${newest(bare, (f) => `${basename(f)} (acked ${time(clearances.get(f).at)})`)}`);
  return out;
}
