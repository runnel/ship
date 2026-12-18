// Post-conditions: what a migration declares about the database it leaves behind. They are written
// as `-- ship:verify <condition>` comment lines in the migration file (or, one per line with the
// `--` optional, in a `<name>.verify` file next to it), so they are reviewed with the migration and
// read from the same commit. ship turns each into one read-only SELECT; it never runs SQL that the
// declaration supplies except in the `sql` form, which is a single boolean expression.
//
//   table S.N                    a table, view or other relation exists
//   column S.T.C                 the column exists
//   function S.N(argtypes)       the function exists
//   rls S.T                      row level security is enabled on the table
//   no-access ROLES S.R          none of the roles holds any privilege on the relation or its columns
//   no-execute ROLES S.N(args)   none of the roles may execute the function
//   access ROLES PRIVS S.R       every role holds every listed privilege (SELECT,INSERT,...)
//   execute ROLES S.N(args)      every role may execute the function
//   absent table|column|function <target as above>   it must no longer exist
//   sql <boolean expression>     one balanced expression, no `;`, comments or `$`
//
// A trailing `-- note` is ignored on every form except `sql`.
//
// ROLES is a comma-separated list. Names are lower-case and schema-qualified: a condition that
// depended on the search path would prove nothing.

const IDENT = '[a-z_][a-z0-9_]*';
const RELATION = new RegExp(`^(${IDENT})\\.(${IDENT})$`);
const COLUMN = new RegExp(`^(${IDENT})\\.(${IDENT})\\.(${IDENT})$`);
const FUNCTION = new RegExp(`^(${IDENT})\\.(${IDENT})\\(([a-z0-9_ ,.\\[\\]]*)\\)$`);
const ROLE = new RegExp(`^${IDENT}$`);
const TABLE_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
const COLUMN_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'];

const DIRECTIVE = /^\s*(--\s*)?ship:verify(?:\s+(.*?))?\s*$/;
const SIDECAR_SUFFIX = '.verify';

const lit = (s) => `'${String(s).replaceAll("'", "''")}'`;
const roleList = (text) => {
  const roles = text.split(',');
  return roles.length > 0 && roles.every((r) => ROLE.test(r)) ? roles : null;
};

function parseTarget(kind, text) {
  if (kind === 'table' && RELATION.test(text)) return { kind, ref: text };
  if (kind === 'column' && COLUMN.test(text)) return { kind, ref: text };
  if (kind === 'function' && FUNCTION.test(text)) return { kind, ref: text };
  return null;
}

// Parentheses balance outside quoted text, and no quote is left open: an expression that closes the
// wrapper's own parenthesis early could add columns or conditions of its own. This guards against
// accidents, not against an author: it does not read E'…' backslash escapes, and an author can
// always write `sql true`.
function balanced(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < text.length && !(text[j] === c && text[j + 1] !== c)) j += text[j] === c ? 2 : 1;
      if (j >= text.length) return false;
      i = j;
    } else if (c === '(') {
      depth++;
    } else if (c === ')' && --depth < 0) {
      return false;
    }
  }
  return depth === 0;
}

// One condition from the text after `ship:verify`, or { error }.
function parseCondition(text) {
  const words = text.split(/\s+/);
  const [kind, ...rest] = words;
  const bad = (why) => ({ error: `${why}: ${text}` });
  const want = (n, usage) => (rest.length === n ? null : bad(`expected ${usage}`));
  switch (kind) {
    // A function target holds spaces (`public.f(uuid, text)`), so it is the rest of the line.
    case 'table': case 'column': case 'function': {
      const e = kind === 'function' ? (rest.length > 0 ? null : bad('expected function <target>')) : want(1, `${kind} <target>`);
      if (e) return e;
      return parseTarget(kind, rest.join(' ')) ?? bad(`not a valid ${kind} target`);
    }
    case 'absent': {
      const e = rest.length >= 2 ? null : bad('expected absent table|column|function <target>');
      if (e) return e;
      const target = parseTarget(rest[0], rest.slice(1).join(' '));
      return target ? { kind: 'absent', target } : bad(`not a valid ${rest[0]} target`);
    }
    case 'rls': {
      const e = want(1, 'rls <schema.table>');
      if (e) return e;
      return RELATION.test(rest[0]) ? { kind, ref: rest[0] } : bad('not a schema-qualified table');
    }
    case 'no-access': {
      const e = want(2, 'no-access <roles> <schema.relation>');
      if (e) return e;
      const roles = roleList(rest[0]);
      if (!roles) return bad('not a list of role names');
      return RELATION.test(rest[1]) ? { kind, roles, ref: rest[1] } : bad('not a schema-qualified relation');
    }
    case 'no-execute': case 'execute': {
      if (rest.length < 2) return bad(`expected ${kind} <roles> <schema.function(args)>`);
      const roles = roleList(rest[0]);
      if (!roles) return bad('not a list of role names');
      const ref = rest.slice(1).join(' ');
      return FUNCTION.test(ref) ? { kind, roles, ref: ref.replace(/\s+/g, ' ') } : bad('not a schema-qualified function with its argument types');
    }
    case 'access': {
      const e = want(3, 'access <roles> <privileges> <schema.relation>');
      if (e) return e;
      const roles = roleList(rest[0]);
      if (!roles) return bad('not a list of role names');
      const privileges = rest[1].toUpperCase().split(',');
      if (!privileges.every((p) => TABLE_PRIVILEGES.includes(p))) return bad(`privileges must come from ${TABLE_PRIVILEGES.join(',')}`);
      return RELATION.test(rest[2]) ? { kind, roles, privileges, ref: rest[2] } : bad('not a schema-qualified relation');
    }
    case 'sql': {
      const expression = text.slice(text.indexOf('sql') + 3).trim();
      if (!expression) return bad('expected sql <boolean expression>');
      if (/[;$]|--|\/\*/.test(expression)) return bad('a sql condition is one expression: no ";", "$" or comments');
      if (!balanced(expression)) return bad('a sql condition needs balanced parentheses and closed quotes');
      return { kind, expression };
    }
    default:
      return bad('unknown condition');
  }
}

// { conditions: [{ ...condition, label, at }], errors: [message] } from the text of a migration
// (comment lines only) or of its `.verify` file (`sidecar`: the leading `--` is optional). `at` is
// `<source> line <n>`, as in the errors.
export function parseConditions(text, { sidecar = false, source = 'migration' } = {}) {
  const conditions = [];
  const errors = [];
  for (const [i, line] of String(text).split('\n').entries()) {
    const m = DIRECTIVE.exec(line);
    if (!m || (!sidecar && !m[1])) continue;
    let body = (m[2] ?? '').trim();
    if (!/^sql\b/.test(body)) body = body.replace(/\s+--.*$/, '');
    const parsed = body ? parseCondition(body) : { error: 'empty ship:verify line' };
    const at = `${source} line ${i + 1}`;
    if (parsed.error) errors.push(`${at}: ${parsed.error}`);
    else conditions.push({ ...parsed, label: body.replace(/\s+/g, ' '), at });
  }
  return { conditions, errors };
}

export const sidecarPathOf = (path) => `${path.replace(/\.[^./]+$/, '')}${SIDECAR_SUFFIX}`;

// What a migration declares: its own lines and those of its `.verify` file (`sidecar` is that file's
// text, or null when there is none), each label once. `ship migrations apply` and `verify-replay`
// both read a file through this, so they cannot disagree about what it declares.
export function declaredConditions({ path, sql, sidecar }) {
  const own = parseConditions(sql, { source: path });
  const next = sidecar === null ? { conditions: [], errors: [] } : parseConditions(sidecar, { sidecar: true, source: sidecarPathOf(path) });
  const seen = new Set();
  return {
    conditions: [...own.conditions, ...next.conditions].filter((c) => !seen.has(c.label) && seen.add(c.label)),
    errors: [...own.errors, ...next.errors],
  };
}

const functionOid = (sig) => `to_regprocedure(${lit(sig)})`;

function existsSql({ kind, ref }) {
  if (kind === 'table') return `to_regclass(${lit(ref)}) is not null`;
  if (kind === 'function') return `${functionOid(ref)} is not null`;
  const [schema, table, column] = ref.split('.');
  return `exists (select 1 from pg_attribute where attrelid = to_regclass(${lit(`${schema}.${table}`)}) and attname = ${lit(column)} and attnum > 0 and not attisdropped)`;
}

const tablePrivilege = (role, ref, privileges) => `has_table_privilege(${lit(role)}, to_regclass(${lit(ref)}), ${lit(privileges.join(','))})`;
const anyColumnPrivilege = (role, ref) => `has_any_column_privilege(${lit(role)}, to_regclass(${lit(ref)}), ${lit(COLUMN_PRIVILEGES.join(','))})`;
const executes = (role, ref) => `has_function_privilege(${lit(role)}, ${functionOid(ref)}, 'EXECUTE')`;

// The boolean SQL expression for a condition. Where the thing a privilege check names does not
// exist the expression is null, which the callers read as "does not hold".
export function conditionExpression(c) {
  switch (c.kind) {
    case 'table': case 'column': case 'function':
      return existsSql(c);
    case 'absent':
      return `not (${existsSql(c.target)})`;
    case 'rls':
      return `coalesce((select relrowsecurity from pg_class where oid = to_regclass(${lit(c.ref)})), false)`;
    case 'no-access':
      return c.roles.map((r) => `not (${tablePrivilege(r, c.ref, TABLE_PRIVILEGES)} or ${anyColumnPrivilege(r, c.ref)})`).join(' and ');
    case 'access':
      return c.roles.flatMap((r) => c.privileges.map((p) => tablePrivilege(r, c.ref, [p]))).join(' and ');
    case 'no-execute':
      return c.roles.map((r) => `not ${executes(r, c.ref)}`).join(' and ');
    case 'execute':
      return c.roles.map((r) => executes(r, c.ref)).join(' and ');
    case 'sql':
      return c.expression;
    default:
      throw new Error(`unknown condition kind ${c.kind}`);
  }
}

// The same conditions as one jsonb array [{ label, ok }, …], for evaluating them inside the dry run.
export const conditionsJson = (conditions) => `jsonb_build_array(${conditions.map((c) => `jsonb_build_object('label', ${lit(c.label)}, 'ok', coalesce((${conditionExpression(c)}), false))`).join(', ')})`;

// Statements a transaction cannot contain: a dry run that wraps the file in one would fail for a
// reason that has nothing to do with the file being wrong.
const NON_TRANSACTIONAL = [
  [/\bconcurrently\b/i, 'CONCURRENTLY'],
  [/^\s*vacuum\b/im, 'VACUUM'],
  [/\balter\s+system\b/i, 'ALTER SYSTEM'],
  [/\bcreate\s+(database|tablespace)\b/i, 'CREATE DATABASE/TABLESPACE'],
];
export function nonTransactional(sql) {
  return NON_TRANSACTIONAL.find(([re]) => re.test(sql))?.[1] ?? null;
}

// The file's own top-level begin;/commit; lines, the PostgREST notify and any lone SET of a timeout
// are dropped for the dry run: it owns the transaction and the time limits.
const TX_LINE = /^\s*(begin|commit)\s*;\s*$/i;
const NOTIFY_LINE = /^\s*notify\s+pgrst\b.*;\s*$/i;
const TIMEOUT_SET_LINE = /^\s*set\s+(local\s+|session\s+)?(lock_timeout|statement_timeout|idle_in_transaction_session_timeout)\b[^;]*;\s*$/i;
export const stripTransaction = (sql) => sql.split('\n').filter((l) => !TX_LINE.test(l) && !NOTIFY_LINE.test(l) && !TIMEOUT_SET_LINE.test(l)).join('\n');

// Effects that survive the abandoned transaction of a dry run, so the dry run is skipped for a
// file that has them: a sequence value, a session-level advisory lock, another connection, a
// backend killed, or a change to the very time limits the dry run sets for itself.
const DRY_RUN_UNSAFE = [
  [/\bsetval\s*\(/i, 'setval (a sequence value is not rolled back)'],
  [/\bpg_(try_)?advisory_lock(_shared)?\s*\(/i, 'a session-level advisory lock (it outlives the rollback)'],
  [/\bdblink\w*\s*\(/i, 'dblink (it acts on another connection)'],
  [/\bpg_(terminate|cancel)_backend\b/i, 'pg_terminate_backend/pg_cancel_backend'],
  [/\b(lock_timeout|statement_timeout)\b/i, 'a change to lock_timeout/statement_timeout (the dry run sets its own)'],
];
// The dry run's own time limits (dryRunSql). A literal SET of one of them to a nonzero value no
// longer than the dry run's (a function's `set statement_timeout to '2s'`, say) can only stop the
// dry run sooner, so it does not make it unsafe. `0`, a longer value, other units, set_config and
// anything that is not a literal still do. A comment is read as SQL too: a line that starts with
// -- can continue a string literal, and dropping it would hide what follows the literal's close.
const DRY_RUN_LIMITS = { lock_timeout: '5s', statement_timeout: '120s' };
const millis = (value) => {
  const m = /^(\d+)(ms|s)$/.exec(value);
  return m ? Number(m[1]) * (m[2] === 's' ? 1000 : 1) : null;
};
const LITERAL_TIMEOUT = /\bset\s+(?:local\s+|session\s+)?(lock_timeout|statement_timeout)\s*(?:=|\bto\b)\s*'([^']*)'/gi;
export function dryRunUnsafe(sql) {
  const body = stripTransaction(sql).replace(LITERAL_TIMEOUT, (all, name, value) => {
    const ms = millis(value);
    return ms > 0 && ms <= millis(DRY_RUN_LIMITS[name.toLowerCase()]) ? '' : all;
  });
  return DRY_RUN_UNSAFE.find(([re]) => re.test(body))?.[1] ?? null;
}

// Whether the file runs as ONE transaction when it is sent as one request: no transaction control
// of its own, or exactly one `begin;` first and one `commit;` last (a PostgREST notify may follow),
// and nothing that cannot run in a transaction. Only then does an error from Postgres mean that
// nothing was committed.
const OTHER_TX = /^\s*(commit|rollback|abort|savepoint|release|start\s+transaction|begin\s+(transaction|work|isolation|read)|end\s+(transaction|work))\b/im;
export function isSingleTransaction(sql) {
  if (nonTransactional(sql)) return false;
  const lines = sql.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('--') && !NOTIFY_LINE.test(l));
  const tx = lines.map((l, i) => [l, i]).filter(([l]) => TX_LINE.test(l));
  if (OTHER_TX.test(lines.filter((l) => !TX_LINE.test(l)).join('\n'))) return false;
  if (tx.length === 0) return true;
  return tx.length === 2 && /^begin\s*;/i.test(tx[0][0]) && tx[0][1] === 0 && /^commit\s*;/i.test(tx[1][0]) && tx[1][1] === lines.length - 1;
}

const EFFECTS = ['tables', 'columns', 'emptied', 'deleted', 'updated', 'rewritten', 'retyped'];
export const DRY_RUN_MARKER = 'DRY_RUN_OK';
export const PROBE_MARKER = 'CHECK_OK';

const marked = (marker, json) => `raise exception '${marker} %', (${json})::text`;

// What the file does to the data that was there, measured inside the dry run: by then the file has
// really run, so a function, a trigger, a cascade or SQL built on the fly counts like any statement.
// The state before it is read first: every table with its columns, its storage, about how many rows
// it has (0 only when it holds nothing at all, -1 when Postgres cannot say) and the session's row
// counters, which can hold what an earlier transaction on the same connection did.
const OURS = (schema) => `${schema} !~ '^pg_' and ${schema} <> 'information_schema'`;
const COUNTERS = ['inserted', 'deleted', 'updated'];
const counter = (what, oid) => `pg_catalog.pg_stat_get_xact_tuples_${what}(${oid})`;
const COLUMN_TYPE = `a.atttypid || ' ' || a.atttypmod`; // by id: a type's name depends on the search path
const ROWS = `case when c.reltuples > 0 then c.reltuples when pg_catalog.pg_stat_get_live_tuples(c.oid) > 0 then pg_catalog.pg_stat_get_live_tuples(c.oid) when c.relkind = 'p' or pg_catalog.pg_relation_size(c.oid) > 0 then -1 else 0 end`;
const COLUMNS = `(select coalesce(jsonb_object_agg(a.attnum::text, jsonb_build_array(a.attname, ${COLUMN_TYPE})), '{}') from pg_catalog.pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped)`;
const BEFORE = `(select coalesce(jsonb_object_agg(c.oid::text, jsonb_build_object('name', n.nspname || '.' || c.relname, 'file', c.relfilenode::text, 'rows', ${ROWS}, ${COUNTERS.map((k) => `'${k}', ${counter(k, 'c.oid')}`).join(', ')}, 'columns', ${COLUMNS})), '{}') from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r', 'p') and ${OURS('n.nspname')})`;
const list = (value, from) => `(select coalesce(jsonb_agg(${value}), '[]') from ${from})`;

// After the file: a table or column that is missing was dropped; a table with other storage was
// truncated when nothing is in it but what the file inserted, and rewritten otherwise; and the
// counters hold the rows deleted and updated, in tables the file creates too.
function effectsJson(before) {
  const tables = `jsonb_each(${before}) t(id, was)`;
  const still = `${tables} join pg_catalog.pg_class c on c.oid = t.id::oid`;
  const columns = `${still} cross join jsonb_each(t.was -> 'columns') k(num, was) left join pg_catalog.pg_attribute a on a.attrelid = c.oid and a.attnum = k.num::int and not a.attisdropped`;
  const column = `(t.was ->> 'name') || '.' || (k.was ->> 0)`;
  // `case` looks at the size (which takes a lock) only of a table the file has rewritten itself.
  const replaced = (emptied) => list(`t.was ->> 'name'`, `${still} where case when c.relkind = 'r' and (t.was ->> 'rows')::float8 <> 0 and c.relfilenode::text <> (t.was ->> 'file') then (pg_catalog.pg_relation_size(c.oid) = 0 or ${counter('inserted', 'c.oid')} > (t.was ->> 'inserted')::bigint) = ${emptied} else false end`);
  const since = (what) => `${counter(what, 'c.oid')} - coalesce((${before} -> c.oid::text ->> '${what}')::bigint, 0)`;
  const counted = (what) => list(`jsonb_build_object('name', n.nspname || '.' || c.relname, 'rows', ${since(what)})`, `pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace where c.relkind = 'r' and ${OURS('n.nspname')} and ${since(what)} > 0`);
  return `jsonb_build_object(${[
    `'tables', ${list(`jsonb_build_object('name', t.was ->> 'name', 'rows', t.was -> 'rows')`, `${tables} where not exists (select 1 from pg_catalog.pg_class c where c.oid = t.id::oid)`)}`,
    `'columns', ${list(column, `${columns} where a.attnum is null`)}`,
    `'emptied', ${replaced(true)}`,
    `'deleted', ${counted('deleted')}`,
    `'updated', ${counted('updated')}`,
    `'rewritten', ${replaced(false)}`,
    `'retyped', ${list(column, `${columns} where ${COLUMN_TYPE} <> (k.was ->> 1)`)}`,
  ].join(', ')})`;
}

// { deletes, changes } in words, from the effects a dry run measured: what is gone afterwards, and
// what is overwritten. Both empty: the file takes nothing away from the data that is there.
export function effectsText(e) {
  const rows = (n) => `${n} ${n === 1 ? 'row' : 'rows'}`;
  return {
    deletes: [
      ...e.tables.map((t) => `table ${t.name}${t.rows > 0 ? ` (about ${rows(t.rows)})` : t.rows === 0 ? ' (empty)' : ''}`),
      ...e.columns.map((name) => `column ${name}`),
      ...e.emptied.map((name) => `all rows of ${name}`),
      ...e.deleted.map((t) => `${rows(t.rows)} of ${t.name}`),
    ],
    changes: [...e.updated.map((t) => `${rows(t.rows)} of ${t.name}`), ...e.rewritten.map((name) => `${name} is rewritten`), ...e.retyped.map((name) => `the type of ${name}`)],
  };
}

// The dry run: the file runs as a string inside a DO block, which is inside the transaction that
// `begin;` opens and the exception at the end of the block always abandons. Run that way, nothing
// in the file can end the transaction early: a COMMIT, ROLLBACK or END anywhere in it, however it is
// written, is refused by Postgres ("EXECUTE of transaction commands is not implemented") and the
// dry run fails closed. The file's lock waits and run time are capped so that a dry run on
// production cannot queue every other query behind it. Deferred constraints are checked before the
// end, as the commit would. `tag` names the dollar quotes; no condition
// can contain a `$`, and the file must not contain the tag.
export function dryRunSql(migration, conditions, tag, { lockTimeout = DRY_RUN_LIMITS.lock_timeout, statementTimeout = DRY_RUN_LIMITS.statement_timeout } = {}) {
  const body = stripTransaction(migration);
  if (body.includes(`$${tag}`)) throw new Error('the file contains the dry run\'s own quoting tag; run it again');
  return [
    'begin;',
    `set local lock_timeout = '${lockTimeout}';`,
    `set local statement_timeout = '${statementTimeout}';`,
    `do $${tag}$ declare ${tag}was jsonb := ${BEFORE}; begin execute $${tag}b$${body}$${tag}b$; set constraints all immediate; ${marked(DRY_RUN_MARKER, `jsonb_build_object('results', ${conditionsJson(conditions)}, 'effects', ${effectsJson(`${tag}was`)})`)}; end $${tag}$;`,
  ].join('\n');
}

// One condition read in a read-only transaction that is abandoned like the dry run's: a `sql`
// condition that tries to write fails instead of persisting anything.
export const probeSql = (condition, tag) => `begin read only;\ndo $${tag}$ begin ${marked(PROBE_MARKER, conditionsJson([condition]))}; end $${tag}$;`;

// { passed, results } from the answer to a probe, and `effects` too from a dry run's. Only the first line of the message
// counts: a syntax error quotes the SQL we sent, which contains the marker's name.
export function parseMarked({ status, body }, marker = DRY_RUN_MARKER) {
  if (status < 300) return { passed: false, detail: 'the request reported success, so its final marker did not fire; treated as not verified' };
  const message = typeof body?.message === 'string' ? body.message : JSON.stringify(body);
  const first = message.split('\n')[0] ?? '';
  const m = new RegExp(`ERROR:\\s+(?:P0001:\\s+)?${marker}\\b`).exec(first);
  if (!m) return { passed: false, detail: message };
  try {
    const answer = JSON.parse(first.slice(m.index + m[0].length).trim());
    const { results, effects } = marker === DRY_RUN_MARKER ? answer : { results: answer };
    const read = marker !== DRY_RUN_MARKER || EFFECTS.every((k) => Array.isArray(effects?.[k]));
    if (read && Array.isArray(results) && results.every((r) => r && typeof r.label === 'string')) return { passed: true, results, ...(effects && { effects }) };
  } catch { /* falls through */ }
  return { passed: false, detail: `the answer could not be read: ${first}` };
}
export const parseDryRun = (answer) => parseMarked(answer, DRY_RUN_MARKER);
export const parseProbe = (answer) => parseMarked(answer, PROBE_MARKER);
