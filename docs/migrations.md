# Applying migrations

`ship migrations apply` and `plan`: applying a migration, proving it from the database, and clearing it for deploy. Back to the [README](../README.md).

`ship migrations ack` is the owner's word that a file may be deployed past; it checks nothing, so an
acked file can be missing from the database. `ship migrations apply <file>` replaces the word with a
proof, for a repository with `migrations.apply`. It reads the file as merged on main (the bytes that
are hashed, shown, dry-run and applied are those of one commit) and then:

1. refuses unless standard input and output are a terminal, before it reads or sends anything;
2. reads each declared post-condition from the database, one request each, in a read-only
   transaction that is always abandoned. Any condition that cannot be read stops the run: a probe
   that did not answer is not "does not hold";
3. if every post-condition already holds, the SQL is **not** run. Ship tells two cases apart. If it
   sent this exact file before and never recorded a result (a lost answer), a `y` records the proof
   as `applied`. Otherwise it cannot say who made the conditions hold, so it warns that it did not
   run the file, and a `y` records `verified` instead;
4. otherwise runs the file and the conditions as a dry run (below); a file that fails, or whose
   post-conditions do not hold at its end, stops here. The dry run is skipped, and the plan says
   why, for a file with `CONCURRENTLY`, `VACUUM`, `ALTER SYSTEM` or `CREATE DATABASE` (they cannot
   run in a transaction) and for one with effects that outlive a rollback: `setval`, a
   session-level advisory lock, `dblink`, `pg_terminate_backend`, or its own `lock_timeout` /
   `statement_timeout` (a lone `SET` of those is simply dropped from the dry run; a literal `SET` to
   a nonzero value in `ms` or `s` no longer than the dry run's own limit, such as a function's
   `set statement_timeout to '2s'`, only stops it sooner and does not count; a comment that names one still does).
   `nextval` leaves a gap in a sequence, which is harmless;
5. shows what the owner decides on and waits: the file's number and name and the database, what the
   migration is for (the first paragraph of the comment the file starts with), whether the dry run
   passed, whether a failure leaves the database as it was, what data it deletes or changes (below), and
   earlier migrations not yet cleared. `y` and Enter goes on; `v` shows the whole plan (commit, file,
   size and hash, project, post-conditions with their state now) and the SQL, and asks again;
   anything else cancels. When an earlier send of this file has no recorded result, `y` is not
   enough: the answer is `apply again`. Keys pressed before the question is shown are dropped;
6. takes the repository's deploy lock (only now, so an open prompt blocks nobody), reads the
   database and the attempts again and cancels if anything differs from the plan (a second terminal
   that sent the file meanwhile included), writes an *attempt* line with an id, and sends the file
   as one request;
7. reads the database again: the post-conditions, not the answer to the apply, decide. All hold: the
   file is cleared for deploy and the ledger line records `applied`, who (`user@host`), when, the
   file's sha256, main's commit and the number of post-conditions; the attempt is settled. One
   fails: the failed ones are named and nothing is cleared.

What the outcome of the request means:

- **Postgres refused it** (an HTTP error carrying the database's own error), for a file that is one
  transaction and was dry-run: nothing committed, the attempt is settled, and re-running is safe.
  If every condition holds anyway, ship does not record: someone else changed the database, or the
  file commits part of itself. A file that is **not** one transaction (several `begin;`/`commit;`
  blocks, `savepoint`, `CONCURRENTLY`, or no dry run) may have committed part of itself: the plan
  says so, a refusal keeps the attempt open and is never called safe.
- **Never sent** (no address, connection refused, a certificate that is not accepted): the attempt
  is settled and nothing is open.
- **No answer** (a timeout, a gateway error, Ctrl-C): the statement may still be running or may yet
  commit, so ship never says a re-run is safe. The attempt stays open; the next run warns about it,
  and applying that file again needs the typed answer `apply again`. If the conditions hold when
  the database is read, the file is recorded as `applied` (the attempt is the evidence).
- **Answered, but a condition fails**: committed and not cleared; the attempt stays open.

The dry run sends `begin;` and then runs the file as a string (`execute`) inside a `DO` block that
ends with an exception carrying the post-condition answers, so nothing can commit. A COMMIT,
ROLLBACK or END inside the file does not end the transaction: Postgres refuses it, the dry run
fails and says why. The file's own lone `begin;`/`commit;` lines and its `notify pgrst` are dropped.
The dry run takes the file's real locks while it runs, which is why `lock_timeout` (5 s) and
`statement_timeout` (120 s) are set for it.

What a migration **deletes** and **changes** is measured by the dry run, not read from the SQL: by then
the file has really run, so a function, a trigger, a cascade or SQL it builds itself counts like any
statement. Ship compares the tables and columns before and after it and reads the transaction's own
row counters (`pg_stat_xact_all_tables`): dropped tables and columns, truncated tables and deleted
rows are deletions; updated rows, rewritten tables and columns with another type are changes. Deferred
constraints and their triggers run at the end of the dry run, as they would at the commit. The numbers are those of
the moment of the dry run. A file without a dry run has no such answer, and the screen says so.

A comment in the file that says `code first`, `deploy first` or `after the deploy` is shown as a question: `ship land`
applies first and deploys after.

`ship status` tells the clearances apart, when its output is not a terminal (`proof: N applied and proven by ship, M found in place and
recorded, K acked only`, and the newest of each); `ship deploy` treats every kind as cleared. A file
already proven is not touched again, and if the file on main has changed since, ship says so. Keep
`ack` for a file that goes after the deploy.

**Post-conditions** are declared in the migration as comment lines, or one per line in a
`<name>.verify` file beside it (the `--` is optional there). A file that declares none cannot be
applied by ship. Names are lower-case and schema-qualified. A trailing `-- note` is ignored on every
form but `sql`.

```sql
-- ship:verify table public.things
-- ship:verify column public.things.owner_id
-- ship:verify function public.record_scan(uuid, text)
-- ship:verify rls public.things
-- ship:verify no-access anon,authenticated public.things
-- ship:verify no-execute anon public.record_scan(uuid, text)
-- ship:verify access service_role select,insert public.things
-- ship:verify execute service_role public.record_scan(uuid, text)
-- ship:verify absent table public.old_things
-- ship:verify sql (select count(*) from public.things) = 0
```

`table` means a relation (a table or a view) exists; `rls` that row level security is enabled;
`no-access` that none of the roles holds any privilege on the relation or on any of its columns;
`absent` also takes `column` and `function`. Each form becomes one boolean; an object that does not
exist reads as "does not hold". A `sql` condition is a single balanced expression (no `;`, `$` or
comments) and runs read-only: a condition that tries to write fails instead of persisting.

`ship migrations plan` stops after step 4 and prints the whole plan: no terminal needed, nothing applied
or recorded, so a session can check a migration and its declarations before asking the owner to
apply it. Without a terminal only the first line of a Postgres error is printed, since later lines
can quote row data.

`ship migrations verify-replay <file>` reads a file's post-conditions, with the parser and the
read-only probe that `apply` uses after its apply, from a local database that has just run the file
(a throwaway replay that `psql` reaches through the `PG*` variables). Run from a check step after the
replay applies the file, it fails on a declaration `apply` would refuse, on a condition that raises
an error and on one that does not hold: before the merge, not after the file has committed on
production. A replay usually holds no rows, so a condition about table rows should also hold on an
empty table.

What the terminal check does and does not do: it stops a script that merely runs the command or
pipes an answer into it. It does **not** stop a process that allocates a pseudo-terminal of its own
(`script`, `expect`, a language's `pty` module) or one that is handed the owner's keystrokes; to
those it is only a speed bump. The boundary is the permission rule: allow `ship migrations plan` for
agents, never `ship migrations apply`. The ledger is a file in ship's state directory on this
machine, next to the acks (attempts are in a sibling file, and clear nothing), not a table in the
database.
