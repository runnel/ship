# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Unreleased

### Added

- A screen for a person at a terminal. Every command's lines get a coloured mark and are broken between words, at most 52 columns wide (a narrow terminal pane can report 80); `NO_COLOR` is respected, and a command in the text is never split over two lines. `ship queue`, `ship status` and the usage text have a shorter layout there. Output that goes to a pipe or a file is unchanged, so `ship queue | cat` still prints every detail.
- The optional config key `title` ([Configuration](docs/configuration.md)): the name shown in large letters at the top of `ship migrations apply`, `ship status` and `ship queue`. An older ship refuses a config with it, so install this one first.
- `ship migrations apply` and `plan` say what data a migration deletes and changes, measured in the dry run ([Applying migrations](docs/migrations.md#applying-migrations)).
- A land's pre-check takes a red step on GitHub as its verdict ([Overflow](docs/overflow.md)): a run red at a step of one of its groups (not a step that ran out of time) ends the land at once with exit 1, naming the step and the run, instead of going back in line for the heavy lane here to find the same failure. The ledger has `pre.where` `github` and `pre.state` `failure`. Any other remote end still goes back in line, including a red Cloudflare build (ship cannot read its log, so cannot tell a red step from a failure of the build itself); `ship check` never takes a remote red, not even one a pre-check left in the results it waited for.
- `ship migrations verify-replay <file>` ([Applying migrations](docs/migrations.md#applying-migrations)): reads a migration's post-conditions from a local replay database that has just run the file, with the parser and probe `ship migrations apply` uses after its apply, so a declaration apply would refuse, a condition that raises an error and one that does not hold fail a check step before the merge.
- `ship` is on every check step's `PATH`: ship's own `bin/` comes first, so a step calls the ship that runs it, on an overflow runner too.
- The optional `notify` config block ([Notify](docs/configuration.md#notify)): when a land merges and then waits for a migration nobody has cleared, ship tells the owner once per file (the file, the command that clears it, and the merged pull requests waiting behind it) through a command that gets the message on stdin, with a macOS notification as a fallback, and once more when it is cleared and live.

- `land.recheckGroups` and the check-group flag `landRecheckOnly` ([Land](docs/checks-and-merge.md#land)): when main moved after a land's head was green against it, and the move touches no file of the pull request and none in `recheckOnMainChange`, the land runs only those groups against the new main (a short re-check, light lane, never on a remote) instead of the full check. Its `local-ci` reads `<groups> · vs main@<new> · re-check of main@<earlier> green · <time>`. A `landRecheckOnly` group is never selected by an ordinary check. Without the key nothing changes. The land ledger gains `recheck` (`none`, `short` or `full`) and `recheckMs`. An older ship refuses a config with either key, so install this one first.

### Changed

- Check steps, deploys and the notify command get `NODE_COMPILE_CACHE` from your shell when it is set ([Configuration](docs/configuration.md)). Without it Node tools keep their compile cache in `$TMPDIR`, where it grows with every new worktree. Unset, nothing changes.
- `ship migrations apply` shows what the migration is for, what could go wrong and one question, answered with `y`; the full plan and the SQL are behind `v`. `yes` still works. The word `record` is gone: a `y` records a file that was found in place, under a warning that ship did not run it. A file that was sent before without an answer still needs `apply again`. Keys pressed before the question is shown no longer answer it.
- A place on Cloudflare is a branch of the runner repository and the Worker that builds it ([Overflow](docs/overflow.md#overflow-to-cloudflare-workers-builds)). `overflow.cloudflare.places: [{ branch, checkName }]` gives one per Worker; `branch` and `checkName` are still one place. A Worker builds one commit of its branch at a time and skips a build still waiting when a newer commit reaches the branch, so several checks on one branch mostly waited behind each other or were skipped: `maxRunning` is now at most the number of places (an older config's larger number is read as all of them), and a place whose Worker is still building an earlier commit (one a check gave up on) is not taken until that build ends. A place's lock is named after its runner repository and branch (`cloudflare-<owner>_<name>_<branch>`), no longer `cloudflare-<n>`, so runners of two repositories never take each other's places; a check started by an older ship still uses the old names until it ends.
- `overflow.cloudflare.startMin` (default 10): a build with no check run after this long is given up. It was a fixed 5 minutes, shorter than a build that waits for a machine. An older ship refuses a config with `places` or `startMin`, so install this one first.
- A check goes to each remote at most once and to one at a time, no longer to one remote in all: anything but green from Cloudflare (whose red ship cannot tell from a failure of the build machine) sends it back in line, where GitHub may still take it on its own rules, and the other way round.
- GitHub minutes are counted in minutes of the standard Linux runner at each row's own price, when the usage report gives prices (a macOS minute is 10.3, a Windows one 1.7), and a runner whose name carries a size (`Actions macOS 3-core`) is known by its kind otherwise.
- `ship land` checks while it waits in line ([Land](docs/checks-and-merge.md#land)): a land that has to wait for the slot checks its head against the main of that moment beside the wait, at the optional checks' priority, and that pre-check may overflow to Cloudflare or GitHub. A red pre-check ends the land at once (exit 1) without taking the slot; one that ends in an error keeps its place, and the slot checks itself; a green one against a main that has not moved merges as soon as the slot is won, with no second run. A land that wins the slot while its pre-check runs waits for it; if main moved, the slot checks again against the new main as before. The check in the slot still never overflows.
- Check results are kept per head and main (`$SHIP_TMP/checks/<repo>__<head>__<main>.json`), so a land's pre-check and its check in the slot do not overwrite each other. Results written by an earlier ship are not read.
- The land ledger gains `reason` (the last `✓`/`✗` line, `interrupted` for 130), `pre` (`where`, `main`, `ms`, `state` of the pre-check) and `rechecks`.
- `ship adopt --plan` names, for a Worker whose live commit is unknown, the last commit ship knew live there as a lower bound (later commits become pending) instead of the main commit at the time the live version was made, which for a secret change was too late. The upload-time guess is left only for a Worker with no commit ship knows.
- The dry run before an apply is no longer skipped for a literal `SET` of `lock_timeout` or `statement_timeout` to a nonzero value in `ms` or `s` no longer than the dry run's own limit (a function's `set statement_timeout to '2s'`, say). `0`, a longer value, other units, `set_config` and a comment that names one still skip it.
- A land ends with exit 3 at once, naming the block, when a deployable it touches is blocked for a reason that does not clear by itself (imports outside its paths, a live commit not in the repository or not on main). It no longer waits for the debounce and a deploy that fails. `live unknown` still goes to the deploy, which reads live again.
- A land reads an object `ship.config.mjs` for its floors straight from the mirror; only a function config is evaluated in a checkout.
- One helper writes ship's state files atomically; a write that fails no longer leaves a `.tmp` file beside its target.

### Fixed

- A version that only changed secrets no longer makes the live commit unknown when Cloudflare does not mark it as a secret change (`wrangler secret bulk`, `wrangler versions secret put`, the dashboard). Ship reads it and the version before it in full and follows it when the script etag, runtime settings and bindings other than secrets are the same; anything not proven so stays live unknown. `ship rollback` counts such copies among the secret changes it would undo.
- A versioned deploy no longer refuses to promote because Cloudflare's versions list is late: it waits (up to 90 s) until its own upload is listed and refuses only when a version with a higher number than ours exists. An upload that never shows ends with `our upload … is not in the versions list`, not `was made after ours`.
- `ship queue | head` and other early-closing readers no longer end ship with an unhandled `EPIPE`; the command runs to its own end.
- A land that waits out `liveWaitHours` names the hold on a deployable it touches in its last line.
- A land records its floors under the head before the merge, so a deploy in the moments before GitHub names the merge commit is held to them too.
- A git killed outright no longer leaves the shared mirror locked: ref, `packed-refs`, `HEAD` and `config` locks older than a minute are removed before the next fetch.
- A short GitHub outage no longer ends a deploy (or a check, merge or land) at a fetch of the mirror: a fetch that fails with a 5xx answer, a name that does not resolve, a broken connection or a time-out is tried again up to five times over a little more than a minute, within the fetch's time limit where it has one, with a line before each wait. A refused login or a missing repository still fails at once. The wait after a merge does not retry inside a tick: its next tick is the retry. The first clone of a mirror is not retried.

## 0.2 - 2026-11-11

### Added

- `ship land --pr N`, a merge queue per repository ([Land](docs/checks-and-merge.md#land)). It checks the pull request against the main it merges onto, one at a time, merges it, starts the deploy when one is due (120 s after the line goes quiet, or within an hour) and ends when the change is live. Exit codes: 0 live, 1 a check failed, 2 refused, 3 merged but not live, 4 error before the merge, 5 merge outcome unknown.
- The deploy a land starts runs detached from the session that started it, and finishes even if that session is closed ([Deploys that ship land starts](docs/deploy.md#deploys-that-ship-land-starts)).
- `requires` floors for lands: a deploy waits until what it requires is live at least where it was when each merge it carries was made.
- One ledger line per land in `~/.ship/land/<owner>__<repo>.jsonl`, for measuring waits.
- The optional `land` config block: `deployAfterMin`, `debounceSec`, `liveWaitHours` ([Configure a repository](docs/configuration.md#land)).

### Changed

- The heavy lane serves deploy work first, then land checks, then other checks. `ship queue` labels each waiter and shows the land lines.
- With `ship land`, `ship check` is optional early feedback; the land is the gate.

### Fixed

- `ship check` exits 1 with `✗ local-ci not started: …` when GitHub does not take the first status, instead of an unhandled error.
- `ship check` re-checks a head whose stored result file is torn.
- A Cloudflare Workers Builds check whose build has not started after 5 minutes goes back in line instead of waiting out `timeoutMin`.
- A timed-out `git fetch` kills its whole process tree. Git calls on a mirror no longer depend on the current directory, and `SHIP_HOME`/`SHIP_TMP` are made absolute.

## 0.1 - 2026-11-03

### Added

- The gate: `ship check` checks a pull request merged with current main in a fresh worktree, with the config read from main, and posts the commit status `local-ci`. A diff entirely in `docsOnly` passes at once.
- Lanes and queue: a heavy and a light lane, first come first served, with `ship queue` to read them. A check whose result can no longer be used (the pull request closed or pushed to, or main gained a file that voids it) stops without a verdict.
- `ship merge` squash-merges a pull request only on a successful `local-ci` for its current head that no bot posted, and refuses when main gained a file matching `recheckOnMainChange`.
- Overflow: when the heavy lane's line is long, a check can run on Cloudflare Workers Builds or GitHub Actions; only green is taken from there, anything else is checked here.
- Deploys: `ship deploy`, `ship status`, `ship adopt`, `ship rollback` and `ship unhold` ship Cloudflare Workers from main, with probes, holds, and one deploy at a time per repository.
- Migrations: `ship migrations plan`, `apply` and `ack` clear migration files for deploy; `apply` proves declared post-conditions from the database before it clears a file.
- The leak guard: `ship leak` scans commits, messages and pushes for shapes that must not be published; it runs from `.githooks`.
