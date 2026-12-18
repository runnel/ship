// What a person at a terminal sees. Every command prints plain lines; a pipe, a file and an agent's
// transcript get them unchanged, because other code reads them. On a terminal the same lines get a
// coloured mark and are broken between words, and a few commands draw a shorter screen of their own.

// A terminal pane can report its default 80 columns when a command starts and be narrower on screen,
// and text already printed does not flow again when it is resized. So the reported width can only make
// the text narrower than this, never wider.
export const MAX_WIDTH = 52;
const MIN_WIDTH = 24;

const CODES = { bold: 1, dim: 2, red: 31, green: 32, yellow: 33, cyan: 36 };
const painter = (on) => Object.fromEntries(Object.entries(CODES).map(([name, code]) => [name, (s) => (on ? `\x1b[${code}m${s}\x1b[0m` : s)]));

// A screen is { width, paint }. `width` is read at each use: the window may have changed since.
export function screenOf(stream, { env = process.env } = {}) {
  if (!stream.isTTY || env.TERM === 'dumb') return null;
  return {
    get width() { return Math.max(MIN_WIDTH, Math.min(stream.columns || MAX_WIDTH, MAX_WIDTH)); },
    paint: painter(!env.NO_COLOR),
  };
}
// For a command whose output always has the shape of a screen but whose `out` is not a terminal's.
export const PLAIN_SCREEN = { width: MAX_WIDTH, paint: painter(false) };

const length = (s) => [...s].length;

// A command is never broken over two lines: its first half, pasted, could be another command.
const COMMAND = /\bship [a-z][a-z-]*(?: (?:apply|ack|plan|verify-replay|--[a-z-]+|<[^<>]+>|[\w./-]+\.sql…?))*/g;
const GLUE = '\ue000';

// Breaks between words; a word longer than the width gets a line of its own, and runs of spaces
// inside a line are kept. `first` starts the first line and `rest` every other one.
export function wrap(text, width, { first = '', rest = first } = {}) {
  const lines = [];
  let line = first;
  let empty = true;
  for (const token of text.replace(COMMAND, (m) => m.replaceAll(' ', GLUE)).match(/\s*\S+/g) ?? []) {
    if (!empty && length(line) + length(token) > width) {
      lines.push(line);
      line = rest + token.trimStart();
    } else {
      line += empty ? token.trimStart() : token;
    }
    empty = false;
  }
  lines.push(line);
  return lines.map((l) => l.replaceAll(GLUE, ' '));
}

const MARKS = { '✓': 'green', '✗': 'red', '!': 'yellow', '⏸': 'yellow', '▸': 'cyan', '·': 'dim', '…': 'dim', '|': 'dim' };
const MARKED = /^(\s*)([✓✗!⏸▸·…|]) +(?=\S)/;

// One plain line as the terminal shows it. A line that is already coloured is left alone.
export function styleLine(line, { width, paint }) {
  if (line.includes('\x1b')) return line;
  if (line.includes('\n')) return line.split('\n').map((l) => styleLine(l, { width, paint })).join('\n');
  const m = MARKED.exec(line);
  const indent = m ? m[0] : /^\s*/.exec(line)[0];
  const lines = wrap(line.slice(indent.length), width, { first: indent, rest: !m ? indent : m[2] === '|' ? `${m[1]}| ` : `${m[1]}  ` }); // SQL stays behind its bar
  if (m) lines[0] = `${m[1]}${paint[MARKS[m[2]]](m[2])}${lines[0].slice(m[1].length + m[2].length)}`;
  return lines.join('\n');
}

// The function a command prints its lines with. `out.screen` is there only when the lines go straight
// to a terminal: a caller that replaces or records `out` gets the plain lines.
export function lineOut(stream = process.stdout) {
  const screen = screenOf(stream);
  const out = (line) => stream.write(`${screen ? styleLine(line, screen) : line}\n`);
  if (screen) out.screen = screen;
  return out;
}

// --- the title ----------------------------------------------------------------------------------

const LETTERS = {
  A: ['▄▀▀▄', '█▀▀█', '▀  ▀'], B: ['█▀▀▄', '█▀▀▄', '▀▀▀ '], C: ['▄▀▀▀', '█   ', ' ▀▀▀'], D: ['█▀▀▄', '█  █', '▀▀▀ '],
  E: ['█▀▀▀', '█▀▀ ', '▀▀▀▀'], F: ['█▀▀▀', '█▀▀ ', '▀   '], G: ['▄▀▀▀', '█ ▀█', ' ▀▀▀'], H: ['█  █', '█▀▀█', '▀  ▀'],
  I: ['█', '█', '▀'], J: ['   █', '▄  █', ' ▀▀ '], K: ['█ ▄▀', '█▀▄ ', '▀  ▀'], L: ['█   ', '█   ', '▀▀▀▀'],
  M: ['█▄ ▄█', '█ ▀ █', '▀   ▀'], N: ['█▄ █', '█ ▀█', '▀  ▀'], O: ['▄▀▀▄', '█  █', ' ▀▀ '], P: ['█▀▀▄', '█▀▀ ', '▀   '],
  Q: ['▄▀▀▄', '█  █', ' ▀▀▄'], R: ['█▀▀▄', '█▀▀▄', '▀  ▀'], S: ['▄▀▀▀', ' ▀▀▄', '▀▀▀ '], T: ['▀▀█▀▀', '  █  ', '  ▀  '],
  U: ['█  █', '█  █', ' ▀▀ '], V: ['█   █', '▀▄ ▄▀', '  ▀  '], W: ['█   █', '█ █ █', ' ▀ ▀ '], X: ['▀▄ ▄▀', ' ▄▀▄ ', '▀   ▀'],
  Y: ['█   █', ' ▀▄▀ ', '  ▀  '], Z: ['▀▀▀█', ' ▄▀ ', '▀▀▀▀'], ' ': [' ', ' ', ' '],
};
export const DEFAULT_TITLE = 'SHIP';
export const TITLE = /^[A-Za-z]+(?: [A-Za-z]+)*$/; // what the letters above can spell

// The title in large letters, or on one line where they do not fit.
export function banner(title, { width, paint }) {
  const letters = [...title.toUpperCase()];
  const rows = [0, 1, 2].map((r) => `  ${letters.map((c) => LETTERS[c][r]).join(' ')}`.trimEnd());
  if (rows.some((l) => length(l) > width)) return [`  ${paint.bold(paint.cyan(title.toUpperCase()))}`];
  return rows.map((l) => paint.cyan(l));
}
