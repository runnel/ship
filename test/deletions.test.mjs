import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deletionsOf, statements } from '../lib/deletions.mjs';

const NOTHING = { deletes: [], unknown: [] };
const deletes = (sql) => deletionsOf(sql).deletes;
const unknown = (sql) => deletionsOf(sql).unknown;

test('statements are split outside comments and quoted text', () => {
  const sql = `-- drop table a;\n/* x /* y; */ ; */ insert into t values ('it''s; fine', E'a\\';b', "odd;name", $q$ in; side $q$); select 1`;
  assert.deepEqual(statements(sql).map((s) => s.code), [`insert into t values ('', E'', "odd;name", $$)`, 'select 1']);
  assert.deepEqual(statements(sql)[0].strings, ["it's; fine", "a\\';b"]);
  assert.deepEqual(statements(sql)[0].bodies, [' in; side ']);
});

test('what deletes data is named', () => {
  for (const [sql, want] of [
    ['drop table if exists public.a, public.b cascade;', ['table public.a', 'table public.b']],
    ['alter table only public.a drop column x, drop column if exists y, drop z;', ['column public.a.x', 'column public.a.y', 'column public.a.z']],
    ['alter table public.a add column n int,\n  drop column old;', ['column public.a.old']],
    ['DELETE FROM public.a WHERE id = 1;', ['rows of public.a']],
    ['with gone as (delete from public.a returning *) insert into public.b select * from gone;', ['rows of public.a']],
    ['truncate public.a, public.b;', ['all rows of public.a', 'all rows of public.b']],
    ['truncate table "Odd Name" restart identity;', ['all rows of "Odd Name"']],
    ['merge into public.a t using public.b s on t.id = s.id when matched then delete;', ['rows of public.a']],
    ['drop type public.kind cascade;', ['all that depends on type public.kind']],
    ['drop schema old cascade;', ['all that depends on schema old']],
    ['delete from public.a where id = 1; delete from public.a where id = 2;', ['rows of public.a']],
  ]) assert.deepEqual(deletes(sql), want, sql);
});

test('what takes no data with it is not called a deletion', () => {
  for (const sql of [
    '-- drop table a;\n/* delete from b; */',
    `comment on table public.a is 'delete from here; drop table there';`,
    `insert into public.notes (text) values ('please drop table x');`,
    'alter table public.a drop constraint a_pkey, alter column b drop not null, alter column c drop default;',
    'drop index public.i; drop policy p on public.a; drop trigger t on public.a; drop function public.f(uuid); drop view public.v;',
    'grant select, delete on public.a to service_role; revoke insert, delete, truncate on public.a from anon;',
    'create table public.a (b uuid references public.c (id) on delete cascade);',
    'create policy p on public.a for delete using (owner = (select public.me()));',
    'create trigger t before delete or truncate on public.a for each statement execute function public.f();',
    'insert into public.a (id) select id from public.b;',
    'create index i on public.a (b);',
    'create temp table mine (id int); delete from mine; drop table mine;',
  ]) assert.deepEqual(deletionsOf(sql), NOTHING, sql);
});

test('a function is read when the file calls it, not when it only defines it', () => {
  const define = 'create or replace function public.tidy() returns void language plpgsql as $f$ begin delete from public.a; end $f$;';
  assert.deepEqual(deletionsOf(define), NOTHING);
  assert.deepEqual(deletionsOf(`${define} select public.tidy();`), { deletes: ['rows of public.a'], unknown: [] });
  assert.deepEqual(deletionsOf('create function public.f() returns int language sql as $$ select public.f() $$; select public.f();'), NOTHING, 'one that calls itself ends');
  assert.deepEqual(unknown('select public.tidy(); perform_x;'), ['public.tidy'], 'any other function is unknown');
  assert.deepEqual(unknown('select pg_catalog.now(), count(*), coalesce(a, b) from public.a;'), []);
});

test('a DO block runs, and so does the SQL it builds', () => {
  assert.deepEqual(deletes('do $$ begin if true then delete from public.a; end if; end $$;'), ['rows of public.a']);
  assert.deepEqual(deletes(`do $$ begin execute 'drop table public.a'; end $$;`), ['table public.a']);
  assert.deepEqual(deletes(`do $x$ begin execute format('alter table public.%I drop column old', t); end $x$;`), ['column public.%I.old']);
  assert.deepEqual(unknown('do $$ begin execute statement; end $$;'), ['SQL it builds itself']);
  assert.deepEqual(deletionsOf('do $$ begin grant execute on function public.f() to anon; end $$;'), NOTHING);
  assert.deepEqual(unknown('do $$ begin perform public.tidy(); end $$;'), ['public.tidy']);
});

test('text that is never closed ends with the file', () => {
  for (const sql of [`select 'open`, 'select "open', 'do $$ begin', '/* open', 'select $1']) assert.doesNotThrow(() => deletionsOf(sql), sql);
});
