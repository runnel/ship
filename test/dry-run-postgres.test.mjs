// What a migration takes away, measured by the dry run on a real Postgres: a throwaway cluster on a
// local socket. Skipped where no Postgres is installed.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { dryRunSql, effectsText, parseConditions, parseDryRun } from '../lib/postconditions.mjs';
import { psqlQuery } from '../lib/migrate.mjs';
import { tempDir } from './helpers.mjs';

const ls = (dir) => { try { return readdirSync(dir); } catch { return []; } };
const bin = [
  ...ls('/opt/homebrew/opt').filter((d) => /^postgresql/.test(d)).map((d) => `/opt/homebrew/opt/${d}/bin`),
  ...ls('/usr/lib/postgresql').map((v) => `/usr/lib/postgresql/${v}/bin`),
].filter((d) => existsSync(join(d, 'initdb')) && existsSync(join(d, 'psql'))).at(-1);
const skip = bin ? false : 'no Postgres here';

let root;
let env;
before(async () => {
  if (skip) return;
  root = await tempDir('pg-');
  const data = join(root, 'data');
  env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, LC_ALL: 'C', PGHOST: root, PGPORT: '54399', PGUSER: 'owner', PGDATABASE: 'postgres' };
  execFileSync(join(bin, 'initdb'), ['-D', data, '-U', 'owner', '-A', 'trust', '-E', 'UTF8', '--no-sync'], { env, stdio: 'ignore' });
  execFileSync(join(bin, 'pg_ctl'), ['-D', data, '-w', '-l', join(root, 'log'), '-o', `-k ${root} -c listen_addresses='' -p 54399 -c fsync=off`, 'start'], { env, stdio: 'ignore' });
  const seeded = await psqlQuery(`
    create table public.a (id int primary key, note text, phone text);
    insert into public.a select i, 'n' || i, '5' || i from generate_series(1, 5) i;
    create table public.b (id int primary key, a_id int references public.a (id) on delete cascade);
    insert into public.b select i, i from generate_series(1, 5) i;
    create table public.none (id int);
    create table public."Odd ü" (id int);
    insert into public."Odd ü" values (1);
    create table public.logged (id int);
    create type public.kind as enum ('x');
    alter table public.b add column kind public.kind;
    create function public.purge() returns void language sql as 'delete from public.a where id <= 2';
    create function public.forget() returns trigger language plpgsql as 'begin delete from public."Odd ü"; return new; end';
    create trigger forgets after insert on public.logged for each row execute function public.forget();
    analyze;`, { env });
  assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
});
after(async () => {
  if (skip) return;
  execFileSync(join(bin, 'pg_ctl'), ['-D', join(root, 'data'), '-m', 'immediate', 'stop'], { env, stdio: 'ignore' });
  await rm(root, { recursive: true, force: true });
});

const { conditions } = parseConditions('-- ship:verify table public.a');
const measure = async (sql) => {
  const parsed = parseDryRun(await psqlQuery(dryRunSql(sql, conditions, 'dabc'), { env }));
  assert.equal(parsed.passed, true, `${sql}: ${parsed.detail}`);
  return effectsText(parsed.effects);
};
const sorted = (m) => ({ deletes: m.deletes.sort(), changes: m.changes.sort() });
const cases = async (list) => { for (const [sql, deletes, changes = []] of list) assert.deepEqual(sorted(await measure(sql)), { deletes, changes }, sql); };

test('what is dropped, emptied or deleted, however the file does it', { skip }, async () => {
  await cases([
    ['drop table public.b;', ['table public.b (about 5 rows)']],
    ['drop table public.none;', ['table public.none (empty)']],
    ['alter table public.a drop column note, drop phone;', ['column public.a.note', 'column public.a.phone']],
    ['drop type public.kind cascade;', ['column public.b.kind']],
    ['drop schema public cascade; create schema public; create table public.a ();', ['table public.Odd ü (about 1 row)', 'table public.a (about 5 rows)', 'table public.b (about 5 rows)', 'table public.logged (empty)', 'table public.none (empty)']],
    ['truncate only public.b;', ['all rows of public.b']],
    ['delete from public.b where id = 1;', ['1 row of public.b']],
    ['delete from public.a where id = 1;', ['1 row of public.a', '1 row of public.b']],
    ['with gone as (delete from public.b returning id) insert into public.none select id from gone;', ['5 rows of public.b']],
    ['merge into public.b t using public.a s on t.id = s.id when matched then delete;', ['5 rows of public.b']],
    [`do $$ declare r record; begin for r in select 'none' as t loop execute 'drop table public.' || quote_ident(r.t); end loop; end $$;`, ['table public.none (empty)']],
    ['select purge();', ['2 rows of public.a', '2 rows of public.b']],
    ['do $$ begin if public.purge() is null then null; end if; end $$;', ['2 rows of public.a', '2 rows of public.b']],
    ['insert into public.logged values (1);', ['1 row of public.Odd ü']],
    ['drop table public.none; create temp table none (id int);', ['table public.none (empty)']],
  ].map(([sql, deletes]) => [sql, deletes.sort()]));
});

test('what is overwritten is a change, not a deletion', { skip }, async () => {
  await cases([
    ['update public.a set phone = null;', [], ['5 rows of public.a']],
    ['alter table public.a alter column note type varchar(1) using left(note, 1);', [], ['the type of public.a.note']],
  ]);
});

test('what takes nothing away measures as nothing', { skip }, async () => {
  await cases([
    [`alter table public.a add column added boolean not null default false; comment on column public.a.added is 'drop table public.a';`, []],
    ['create table public.c (id int primary key); insert into public.c values (1); create index on public.c (id);', []],
    ['alter table public.a add column stamp timestamptz default clock_timestamp();', []], // rewrites the table
    ['alter table public.none add column stamp timestamptz default clock_timestamp();', []],
    ['create function public.later() returns void language sql as $f$ delete from public.a $f$;', []],
    ['drop trigger forgets on public.logged; drop function public.forget(); alter table public.b drop constraint b_a_id_fkey;', []],
    ['create temp table mine (id int); drop table mine;', []],
    ['alter table public.a rename to renamed; create view public.a as select * from public.renamed;', []],
  ]);
});

test('the dry run leaves everything as it was', { skip }, async () => {
  await measure('drop table public.b; delete from public.a;');
  const left = await psqlQuery(`do $$ begin raise exception '%', (select count(*) from public.a) || ' ' || (select count(*) from public.b); end $$;`, { env });
  assert.match(left.body.message, /5 5/);
});
