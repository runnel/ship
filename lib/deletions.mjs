// What a migration deletes, read from its SQL, so the person who is asked to apply it is told without
// reading it. This is a warning for an honest author, not a guard: it does not follow the functions
// and triggers a file sets off, and it says so for a function the file calls itself.

// The statements of `sql` as [{ code, strings, bodies }]: `code` without comments and with every
// quoted text emptied, `strings` the contents of its '…' literals, `bodies` those of its $…$ ones.
export function statements(sql) {
  const out = [];
  let st = { code: '', strings: [], bodies: [] };
  const end = () => {
    if (st.code.trim()) out.push({ ...st, code: st.code.trim().replace(/\s+/g, ' ') });
    st = { code: '', strings: [], bodies: [] };
  };
  for (let i = 0; i < sql.length;) {
    const two = sql.slice(i, i + 2);
    if (two === '--') {
      const eol = sql.indexOf('\n', i);
      i = eol === -1 ? sql.length : eol;
    } else if (two === '/*') {
      let depth = 1; // Postgres nests block comments
      for (i += 2; i < sql.length && depth > 0;) {
        const t = sql.slice(i, i + 2);
        if (t === '/*') depth++;
        else if (t === '*/') depth--;
        i += t === '/*' || t === '*/' ? 2 : 1;
      }
      st.code += ' ';
    } else if (sql[i] === "'") {
      const escapes = /(^|[^\w$])e$/i.test(sql.slice(Math.max(0, i - 2), i));
      let j = i + 1;
      while (j < sql.length && !(sql[j] === "'" && sql[j + 1] !== "'")) j += sql[j] === "'" || (escapes && sql[j] === '\\') ? 2 : 1;
      st.strings.push(sql.slice(i + 1, j).replaceAll("''", "'"));
      st.code += "''";
      i = j + 1;
    } else if (sql[i] === '"') {
      const close = sql.indexOf('"', i + 1);
      const j = close === -1 ? sql.length : close + 1;
      st.code += sql.slice(i, j);
      i = j;
    } else if (sql[i] === '$' && !/[\w$]/.test(sql[i - 1] ?? '')) {
      const tag = /^\$(?:[A-Za-z_]\w*)?\$/.exec(sql.slice(i, i + 66))?.[0];
      if (!tag) { st.code += sql[i++]; continue; }
      const close = sql.indexOf(tag, i + tag.length);
      const j = close === -1 ? sql.length : close;
      st.bodies.push(sql.slice(i + tag.length, j));
      st.code += '$$';
      i = j + tag.length;
    } else if (sql[i] === ';') {
      end();
      i++;
    } else {
      st.code += sql[i++];
    }
  }
  end();
  return out;
}

const NAME = '(?:"[^"]*"|[\\w%$]+)(?:\\.(?:"[^"]*"|[\\w%$]+))*';
const re = (text, flags = 'gi') => new RegExp(text.replaceAll('NAME', NAME), flags);
const DROP_TABLE = re('\\bdrop table (?:if exists )?(NAME(?: ?, ?NAME)*)');
const DROP_WITH_ALL = re('\\bdrop (schema|type|domain|extension) (?:if exists )?(NAME(?: ?, ?NAME)*) cascade\\b');
const ALTER_TABLE = re('\\balter table (?:if exists )?(?:only )?(NAME)', 'i');
// `drop constraint`, `drop not null`, `drop default` and the like take no data with them.
const DROP_COLUMN = re('\\bdrop (?!constraint\\b|not null\\b|default\\b|identity\\b|expression\\b)(?:column )?(?:if exists )?(NAME)');
const TRUNCATE = re('\\btruncate (?!on\\b)(?:table )?(?:only )?(NAME(?: ?, ?NAME)*)');
const DELETE = re('\\bdelete from (?:only )?(NAME)');
const MERGE = re('\\bmerge into (?:only )?(NAME).*\\bthen delete\\b', 'i');
const TEMP_TABLE = re('\\bcreate (?:local |global )?temp(?:orary)? table (?:if not exists )?(NAME)');
// A function of some schema that a query calls. `into s.t (…)` is a table with its columns.
const CALL = re('(?<!\\binto )(?<![\\w.])(?!pg_catalog\\.)([a-z_]\\w*\\.[a-z_]\\w*) ?\\(');
const DEFINES = re('^create (?:or replace )?(?:function|procedure) (NAME)', 'i');
// These change no row by themselves; what a policy calls runs later, for the one who reads the table.
const CHANGES_NO_ROW = /^(?:grant|revoke|comment|(?:create|alter) policy)\b/i;

const names = (list) => list.split(',').map((s) => s.trim());

// A function the file defines is read when the file calls it, once; any other is unknown.
function call(name, found) {
  const bodies = found.defined.get(name.toLowerCase());
  if (!bodies) found.unknown.push(name);
  else if (!found.called.has(name.toLowerCase())) {
    found.called.add(name.toLowerCase());
    for (const body of bodies) read(body, found);
  }
}

function read(sql, found) {
  for (const st of statements(sql)) {
    const defined = DEFINES.exec(st.code);
    if (defined) {
      found.defined.set(defined[1].toLowerCase(), [...st.bodies, ...st.strings]);
      continue;
    }
    if (CHANGES_NO_ROW.test(st.code)) continue;
    for (const m of st.code.matchAll(TEMP_TABLE)) found.temp.add(m[1].toLowerCase());
    for (const m of st.code.matchAll(DROP_TABLE)) for (const n of names(m[1])) found.deletes.push({ what: 'table', name: n });
    for (const m of st.code.matchAll(DROP_WITH_ALL)) for (const n of names(m[2])) found.deletes.push({ what: `all that depends on ${m[1].toLowerCase()}`, name: n });
    const table = ALTER_TABLE.exec(st.code);
    if (table) for (const m of st.code.slice(table.index).matchAll(DROP_COLUMN)) found.deletes.push({ what: 'column', name: `${table[1]}.${m[1]}`, table: table[1] });
    for (const m of st.code.matchAll(TRUNCATE)) for (const n of names(m[1])) found.deletes.push({ what: 'all rows of', name: n });
    for (const m of st.code.matchAll(DELETE)) found.deletes.push({ what: 'rows of', name: m[1] });
    const merge = MERGE.exec(st.code);
    if (merge) found.deletes.push({ what: 'rows of', name: merge[1] });
    if (/^do\b/i.test(st.code)) for (const body of [...st.bodies, ...st.strings]) read(body, found);
    // Dynamic SQL: its text is read where the file spells it out, and is unknown where it does not.
    const dynamic = /\bexecute (?!function\b|procedure\b|on\b)(.*)/i.exec(st.code);
    if (dynamic) {
      for (const text of [...st.strings, ...st.bodies]) read(text, found);
      if (!/^\(?(?:format ?\( ?)?(?:''|\$\$)/i.test(dynamic[1])) found.unknown.push('SQL it builds itself');
    }
    if (/\b(?:select|call|perform)\b/i.test(st.code) && !/^create\b/i.test(st.code)) for (const m of st.code.matchAll(CALL)) call(m[1], found);
  }
}

// { deletes: ['table s.t', 'column s.t.c', 'rows of s.t', …], unknown: ['s.f', …] }: what the file
// deletes when it runs, and what it runs that this cannot read. A function the file defines but does
// not call deletes nothing yet, and a temporary table of its own does not count.
export function deletionsOf(sql) {
  const found = { deletes: [], unknown: [], temp: new Set(), defined: new Map(), called: new Set() };
  read(sql, found);
  const own = (d) => found.temp.has((d.table ?? d.name).toLowerCase());
  return {
    deletes: [...new Set(found.deletes.filter((d) => !own(d)).map((d) => `${d.what} ${d.name}`))],
    unknown: [...new Set(found.unknown)],
  };
}
