import { parseArgs } from 'node:util';
import { runCheck } from './check.mjs';
import { isInterrupted } from './interrupt.mjs';
import { UsageError } from './shared.mjs';
import { lineOut } from './screen.mjs';

// One row per command: the syntax padded to a common width, then what it does.
const WIDTH = 65;
const row = (syntax, what) => `  ${syntax.padEnd(WIDTH)}${what}`;
const CHECK_USAGE = row('ship check [--pr <number>] [--github | --cloudflare]', 'check a pull request and post the local-ci commit status');
const RUN_GROUPS_USAGE = row('ship run-groups --groups <a,b> --main <sha> --head <sha>', 'run check groups of main\'s config on the tree here (what a remote run does; --config <f> --files <f> in place of --main and --head, --env <f> adds variables)');
const MERGE_USAGE = row('ship merge --pr <number> [--keep-branch]', 'merge a checked pull request unless main changed under its check');
const LAND_USAGE = row('ship land [--pr <number>] [--keep-branch]', 'check, merge and deploy a pull request through the repository\'s serial line; ends when it is live');
const DEPLOY_USAGE = row('ship deploy [<deployable>…] [--dry-run] [--redeploy]', 'deploy what changed on main since it went live');
const STATUS_USAGE = row('ship status', 'live commit, pending changes, holds per deployable');
const QUEUE_USAGE = row('ship queue', 'who holds each lane, who waits in which order, and for how long');
const ADOPT_USAGE = row('ship adopt --at <sha> (<deployable>…|--all) | --plan', 'record what is live as a main commit (--plan suggests it)');
const ROLLBACK_USAGE = row('ship rollback <deployable> [--to <version> [--revert-secrets]]', 'show the rollback target; with --to, hold and promote it');
const UNHOLD_USAGE = row('ship unhold <deployable>', 'clear the hold of a deployable');
const APPLY_USAGE = row('ship migrations apply <file>', 'apply to the database, prove it, clear for deploy (owner, in a terminal)');
const PLAN_USAGE = row('ship migrations plan <file>', 'dry-run a migration and show the plan; changes nothing');
const ACK_USAGE = row('ship migrations ack <file>…', 'mark migration files as cleared for deploy');
const VERIFY_REPLAY_USAGE = row('ship migrations verify-replay <file>', 'read a migration\'s post-conditions from a local replay that ran it (psql, PG*), as apply would');
const LEAK_USAGE = row('ship leak <mode>', 'leak guard for this repository (see CONTRIBUTING.md)');
const USAGE = `usage:
${[CHECK_USAGE, RUN_GROUPS_USAGE, MERGE_USAGE, LAND_USAGE, QUEUE_USAGE, DEPLOY_USAGE, STATUS_USAGE, ADOPT_USAGE, ROLLBACK_USAGE, UNHOLD_USAGE, PLAN_USAGE, APPLY_USAGE, ACK_USAGE, VERIFY_REPLAY_USAGE, LEAK_USAGE].join('\n')}`;

// On a terminal what a command does goes under its syntax: side by side the rows are too long for one.
export function usageLines(usage, screen) {
  const lines = usage.split('\n');
  if (!screen) return lines;
  return lines.flatMap((line) => {
    const m = /^\s*(ship .*?)\s{2,}(\S.*)$/.exec(line);
    return m ? ['', `  ${screen.paint.bold(m[1])}`, `    ${m[2]}`] : [line];
  });
}
function printUsage(usage) {
  const out = lineOut();
  for (const line of usageLines(usage, out.screen)) out(line);
}
const printError = (message) => lineOut(process.stderr)(`✗ ship ${message}`);

// A bad flag or argument is a usage error, not a failed command: say which, then how it is used.
function usageError(cmd, usage, message) {
  printError(`${cmd}: ${message}`);
  printUsage(usage.trimStart());
  return 2;
}

// A command that refuses its arguments after it has started (a name it cannot know before it has
// read the repository) reports it like the parser does.
const withUsage = async (cmd, usage, run) => {
  try {
    return await run();
  } catch (e) {
    if (e instanceof UsageError) return usageError(cmd, usage, e.message);
    throw e;
  }
};

// { parsed } or { code: 2 } once the usage error has been printed.
function parseOrUsage(cmd, usage, args, options, { allowPositionals = false, positionals = null } = {}) {
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals, options });
  } catch (e) {
    return { code: usageError(cmd, usage, e.message) };
  }
  if (positionals !== null && parsed.positionals.length > positionals) {
    return { code: usageError(cmd, usage, `unexpected argument: ${parsed.positionals[positionals]}`) };
  }
  return { parsed };
}

export async function main(argv) {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === 'check') {
      const { parsed, code } = parseOrUsage(cmd, CHECK_USAGE, rest, { pr: { type: 'string' }, github: { type: 'boolean' }, cloudflare: { type: 'boolean' } });
      if (!parsed) return code;
      if (parsed.values.github && parsed.values.cloudflare) return usageError(cmd, CHECK_USAGE, '--github and --cloudflare cannot go together: a check is sent to one place at a time');
      return await runCheck({ cwd: process.cwd(), pr: parsed.values.pr ?? null, github: Boolean(parsed.values.github), cloudflare: Boolean(parsed.values.cloudflare) });
    }
    if (cmd === 'run-groups') {
      const { parsed, code } = parseOrUsage(cmd, RUN_GROUPS_USAGE, rest, { groups: { type: 'string' }, main: { type: 'string' }, head: { type: 'string' }, config: { type: 'string' }, files: { type: 'string' }, env: { type: 'string' } });
      if (!parsed) return code;
      const { groups, main: mainSha, head: headSha, config, files, env } = parsed.values;
      // main and the head name what the caller did not hand over: the config on main, the changed files.
      const needsMain = !config || !files;
      if (!groups || (needsMain && !mainSha) || (!files && !headSha)) return usageError(cmd, RUN_GROUPS_USAGE, 'needs --groups, and --main and --head (or --config and --files in their place)');
      const { runGroupsHere } = await import('./run-groups.mjs');
      return await runGroupsHere({ cwd: process.cwd(), groups: groups.split(','), mainSha, headSha, configFile: config ?? null, filesFile: files ?? null, envFile: env ?? null });
    }
    if (cmd === 'merge') {
      const { parsed, code } = parseOrUsage(cmd, MERGE_USAGE, rest, { pr: { type: 'string' }, 'keep-branch': { type: 'boolean' } });
      if (!parsed) return code;
      const pr = parsed.values.pr;
      if (pr === undefined) return usageError(cmd, MERGE_USAGE, 'missing --pr <number>');
      if (!/^\d+$/.test(pr)) return usageError(cmd, MERGE_USAGE, `--pr ${pr}: give a pull request number`);
      const { runMerge } = await import('./merge.mjs');
      return await runMerge({ cwd: process.cwd(), pr, keepBranch: Boolean(parsed.values['keep-branch']) });
    }
    if (cmd === 'land') {
      const { parsed, code } = parseOrUsage(cmd, LAND_USAGE, rest, { pr: { type: 'string' }, 'keep-branch': { type: 'boolean' } });
      if (!parsed) return code;
      const pr = parsed.values.pr;
      if (pr !== undefined && !/^\d+$/.test(pr)) return usageError(cmd, LAND_USAGE, `--pr ${pr}: give a pull request number`);
      const { runLand } = await import('./land.mjs');
      return await runLand({ cwd: process.cwd(), pr: pr ?? null, keepBranch: Boolean(parsed.values['keep-branch']) });
    }
    if (cmd === 'queue') {
      const { parsed, code } = parseOrUsage(cmd, QUEUE_USAGE, rest, {});
      if (!parsed) return code;
      const { runQueue } = await import('./queue.mjs');
      return await runQueue();
    }
    if (cmd === 'deploy') {
      const { parsed, code } = parseOrUsage(cmd, DEPLOY_USAGE, rest, { 'dry-run': { type: 'boolean' }, redeploy: { type: 'boolean' } }, { allowPositionals: true });
      if (!parsed) return code;
      const { runDeploy } = await import('./deploy.mjs');
      return await withUsage(cmd, DEPLOY_USAGE, () => runDeploy({ cwd: process.cwd(), names: parsed.positionals, dryRun: Boolean(parsed.values['dry-run']), redeploy: Boolean(parsed.values.redeploy) }));
    }
    if (cmd === 'status') {
      const { parsed, code } = parseOrUsage(cmd, STATUS_USAGE, rest, {});
      if (!parsed) return code;
      const { runStatus } = await import('./status.mjs');
      return await runStatus({ cwd: process.cwd() });
    }
    if (cmd === 'adopt') {
      const { parsed, code } = parseOrUsage(cmd, ADOPT_USAGE, rest, { at: { type: 'string' }, all: { type: 'boolean' }, plan: { type: 'boolean' } }, { allowPositionals: true });
      if (!parsed) return code;
      const { runAdopt } = await import('./admin.mjs');
      return await withUsage(cmd, ADOPT_USAGE, () => runAdopt({ cwd: process.cwd(), at: parsed.values.at ?? null, names: parsed.positionals, all: Boolean(parsed.values.all), plan: Boolean(parsed.values.plan) }));
    }
    if (cmd === 'rollback') {
      const { parsed, code } = parseOrUsage(cmd, ROLLBACK_USAGE, rest, { to: { type: 'string' }, 'revert-secrets': { type: 'boolean' } }, { allowPositionals: true, positionals: 1 });
      if (!parsed) return code;
      const { runRollback } = await import('./admin.mjs');
      return await withUsage(cmd, ROLLBACK_USAGE, () => runRollback({ cwd: process.cwd(), name: parsed.positionals[0] ?? null, to: parsed.values.to ?? null, revertSecrets: Boolean(parsed.values['revert-secrets']) }));
    }
    if (cmd === 'unhold') {
      const { parsed, code } = parseOrUsage(cmd, UNHOLD_USAGE, rest, {}, { allowPositionals: true, positionals: 1 });
      if (!parsed) return code;
      const { runUnhold } = await import('./admin.mjs');
      return await withUsage(cmd, UNHOLD_USAGE, () => runUnhold({ cwd: process.cwd(), name: parsed.positionals[0] ?? null }));
    }
    if (cmd === 'migrations') {
      const MIGRATIONS_USAGE = `${PLAN_USAGE}\n${APPLY_USAGE}\n${ACK_USAGE}\n${VERIFY_REPLAY_USAGE}`;
      if (rest[0] === 'apply' || rest[0] === 'plan') {
        const usage = rest[0] === 'apply' ? APPLY_USAGE : PLAN_USAGE;
        const { parsed, code } = parseOrUsage(`${cmd} ${rest[0]}`, usage, rest.slice(1), {}, { allowPositionals: true, positionals: 1 });
        if (!parsed) return code;
        const { runMigrationsApply } = await import('./migrate.mjs');
        return await withUsage(`migrations ${rest[0]}`, usage, () => runMigrationsApply({ cwd: process.cwd(), file: parsed.positionals[0] ?? null, planOnly: rest[0] === 'plan' }));
      }
      if (rest[0] === 'verify-replay') {
        const { parsed, code } = parseOrUsage(`${cmd} verify-replay`, VERIFY_REPLAY_USAGE, rest.slice(1), {}, { allowPositionals: true, positionals: 1 });
        if (!parsed) return code;
        const { runVerifyReplay } = await import('./migrate.mjs');
        return await withUsage('migrations verify-replay', VERIFY_REPLAY_USAGE, () => runVerifyReplay({ cwd: process.cwd(), file: parsed.positionals[0] ?? null }));
      }
      const expected = 'expected: plan <file>, apply <file>, ack <file>… or verify-replay <file>';
      if (rest[0] !== 'ack') return usageError(cmd, MIGRATIONS_USAGE, rest[0] === undefined ? expected : `unknown subcommand: ${rest[0]} (${expected})`);
      const { parsed, code } = parseOrUsage(`${cmd} ack`, ACK_USAGE, rest.slice(1), {}, { allowPositionals: true });
      if (!parsed) return code;
      const { runAck } = await import('./admin.mjs');
      return await withUsage('migrations ack', ACK_USAGE, () => runAck({ cwd: process.cwd(), files: parsed.positionals }));
    }
    if (cmd === 'leak') {
      const { runLeak } = await import('./leak.mjs');
      return await runLeak(rest);
    }
    if (cmd && !['--help', '-h', 'help'].includes(cmd)) printError(`${cmd}: unknown command`);
    printUsage(USAGE);
    return cmd ? 2 : 0;
  } catch (e) {
    if (e?.aborted || isInterrupted()) return 130; // an interrupt made this fail; the unwind reports it
    printError(`${cmd}: ${e.message}`);
    return 1;
  }
}
