import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_WIDTH, PLAIN_SCREEN, TITLE, banner, lineOut, screenOf, styleLine, wrap } from '../lib/screen.mjs';

const terminal = (columns = 80) => {
  const written = [];
  return { isTTY: true, columns, write: (s) => written.push(s), text: () => written.join('') };
};
const bare = (s) => s.replace(/\x1b\[\d+m/g, '');

test('a pipe gets every line as it is', () => {
  const stream = { ...terminal(), isTTY: undefined };
  const out = lineOut(stream);
  const line = `✗ ${'a long line that no terminal would show on one row '.repeat(4)}`;
  out(line);
  assert.equal(stream.text(), `${line}\n`);
  assert.equal(out.screen, undefined);
});

test('a terminal gets a coloured mark and lines broken between words, never wider than the limit', () => {
  const stream = terminal(200);
  const out = lineOut(stream);
  out('  ✗ the dry run ran the migration, but these post-conditions do not hold after it (rolled back)');
  const lines = bare(stream.text()).trimEnd().split('\n');
  assert.deepEqual(lines, ['  ✗ the dry run ran the migration, but these', '    post-conditions do not hold after it (rolled', '    back)']);
  assert.ok(lines.every((l) => l.length <= MAX_WIDTH));
  assert.ok(stream.text().startsWith('  \x1b[31m✗\x1b[0m the'));
});

test('the width follows a window narrower than the limit, also after it is resized', () => {
  const stream = terminal(80);
  const screen = screenOf(stream, { env: {} });
  assert.equal(screen.width, MAX_WIDTH);
  stream.columns = 40;
  assert.equal(screen.width, 40);
  stream.columns = 3;
  assert.equal(screen.width, 24);
});

test('NO_COLOR keeps the line breaks and drops the colour; a dumb terminal is no screen', () => {
  assert.equal(styleLine('✓ done', screenOf(terminal(), { env: { NO_COLOR: '1' } })), '✓ done');
  assert.equal(styleLine('✓ done', screenOf(terminal(), { env: {} })), '\x1b[32m✓\x1b[0m done');
  assert.equal(screenOf(terminal(), { env: { TERM: 'dumb' } }), null);
});

test('a command is not broken over two lines, and a long word gets a line of its own', () => {
  assert.deepEqual(wrap('then look at it with ship deploy --dry-run app', 36), ['then look at it with', 'ship deploy --dry-run app']);
  assert.deepEqual(wrap('run ship migrations apply 002_a_rather_long_migration_name.sql now', 30), ['run', 'ship migrations apply 002_a_rather_long_migration_name.sql', 'now']);
  assert.deepEqual(wrap(`see ${'x'.repeat(40)} there`, 20, { first: '  ' }), ['  see', `  ${'x'.repeat(40)}`, '  there']);
});

test('columns, several lines in one and lines that are coloured already keep their shape', () => {
  assert.equal(styleLine('  file         db/1.sql', PLAIN_SCREEN), '  file         db/1.sql');
  assert.equal(styleLine('', PLAIN_SCREEN), '');
  assert.equal(styleLine('  | -- one two three four', { ...PLAIN_SCREEN, width: 16 }), '  | -- one two\n  | three four', 'SQL stays behind its bar');
  assert.equal(styleLine('✗ first\nDETAIL:  second', PLAIN_SCREEN), '✗ first\nDETAIL:  second');
  const painted = `\x1b[1m${'word '.repeat(30)}\x1b[0m`;
  assert.equal(styleLine(painted, PLAIN_SCREEN), painted);
});

test('the title is spelled in large letters where they fit, and on one line where they do not', () => {
  const rows = banner('Example App', { ...PLAIN_SCREEN, width: 80 });
  assert.equal(rows.length, 3);
  assert.deepEqual(banner('Ship', PLAIN_SCREEN), ['  ▄▀▀▀ █  █ █ █▀▀▄', '   ▀▀▄ █▀▀█ █ █▀▀', '  ▀▀▀  ▀  ▀ ▀ ▀']);
  assert.deepEqual(banner('Example App', { ...PLAIN_SCREEN, width: 24 }), ['  EXAMPLE APP']);
  const all = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  assert.match(all, TITLE);
  for (const c of all) assert.equal(new Set(banner(`${c}I`, PLAIN_SCREEN).map((r) => r.length)).size, 1, `${c}: rows of one width`);
});
