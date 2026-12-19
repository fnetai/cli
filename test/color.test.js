import { test, expect, describe } from 'bun:test';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import color, { colorsEnabled, createColor } from '../src/utils/color.js';

const COLOR_MODULE_URL = new URL('../src/utils/color.js', import.meta.url).href;
const ROOT = path.resolve(import.meta.dir, '..');

function runSnippet(code, envOverrides = {}) {
  const env = { ...process.env };
  delete env.FORCE_COLOR;
  delete env.NO_COLOR;
  delete env.NODE_DISABLE_COLORS;
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return spawnSync(process.execPath, ['-e', code], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
  });
}

function runInPty(code, envOverrides = {}) {
  const env = { ...process.env, TERM: 'xterm-256color' };
  delete env.FORCE_COLOR;
  delete env.NO_COLOR;
  delete env.NODE_DISABLE_COLORS;
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }

  if (process.platform === 'darwin') {
    return spawnSync('script', ['-q', '/dev/null', process.execPath, '-e', code], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
    });
  }
  if (process.platform === 'linux') {
    const cmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(code)}`;
    return spawnSync('script', ['-q', '-e', '-c', cmd, '/dev/null'], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
    });
  }
  return null;
}

describe('colorsEnabled', () => {
  const ttyStream = { isTTY: true, hasColors: () => true };
  const plainTty = { isTTY: true, hasColors: () => false };
  const pipedStream = { isTTY: false };

  test('disables colors when stdout is not a TTY', () => {
    expect(colorsEnabled(pipedStream, { TERM: 'xterm-256color' })).toBe(false);
    expect(colorsEnabled(null, { TERM: 'xterm-256color' })).toBe(false);
  });

  test('enables colors on a color-capable TTY', () => {
    expect(colorsEnabled(ttyStream, { TERM: 'xterm-256color' })).toBe(true);
    expect(colorsEnabled({ isTTY: true }, { TERM: 'xterm-256color' })).toBe(true);
  });

  test('disables colors on dumb TERM or non-color TTY', () => {
    expect(colorsEnabled(ttyStream, { TERM: 'dumb' })).toBe(false);
    expect(colorsEnabled(plainTty, { TERM: 'xterm-256color' })).toBe(false);
  });

  test('respects NO_COLOR and NODE_DISABLE_COLORS', () => {
    expect(colorsEnabled(ttyStream, { TERM: 'xterm-256color', NO_COLOR: '1' })).toBe(false);
    expect(colorsEnabled(ttyStream, { TERM: 'xterm-256color', NO_COLOR: '' })).toBe(true);
    expect(colorsEnabled(ttyStream, { TERM: 'xterm-256color', NODE_DISABLE_COLORS: '1' })).toBe(false);
  });

  test('FORCE_COLOR overrides TTY and NO_COLOR', () => {
    expect(colorsEnabled(pipedStream, { FORCE_COLOR: '1' })).toBe(true);
    expect(colorsEnabled(pipedStream, { FORCE_COLOR: '3' })).toBe(true);
    expect(colorsEnabled(pipedStream, { FORCE_COLOR: 'true' })).toBe(true);
    expect(colorsEnabled(pipedStream, { FORCE_COLOR: '' })).toBe(true);
    expect(colorsEnabled(pipedStream, { FORCE_COLOR: '1', NO_COLOR: '1' })).toBe(true);

    expect(colorsEnabled(ttyStream, { TERM: 'xterm-256color', FORCE_COLOR: '0' })).toBe(false);
    expect(colorsEnabled(ttyStream, { TERM: 'xterm-256color', FORCE_COLOR: 'false' })).toBe(false);
  });
});

describe('color formatting', () => {
  const on = createColor({ stream: { isTTY: true, hasColors: () => true }, env: { TERM: 'xterm-256color' } });
  const off = createColor({ stream: { isTTY: false }, env: {} });

  test('emits exact ANSI codes for every style used in src/', () => {
    expect(on.blue('hi')).toBe('\x1b[34mhi\x1b[39m');
    expect(on.bold('hi')).toBe('\x1b[1mhi\x1b[22m');
    expect(on.cyan('hi')).toBe('\x1b[36mhi\x1b[39m');
    expect(on.dim('hi')).toBe('\x1b[2mhi\x1b[22m');
    expect(on.gray('hi')).toBe('\x1b[90mhi\x1b[39m');
    expect(on.green('hi')).toBe('\x1b[32mhi\x1b[39m');
    expect(on.red('hi')).toBe('\x1b[31mhi\x1b[39m');
    expect(on.white('hi')).toBe('\x1b[37mhi\x1b[39m');
    expect(on.yellow('hi')).toBe('\x1b[33mhi\x1b[39m');
  });

  test('supports chained modifiers and colors', () => {
    expect(on.bold.cyan('hi')).toBe('\x1b[1m\x1b[36mhi\x1b[39m\x1b[22m');
    expect(on.bold.underline.red('hi')).toBe('\x1b[1m\x1b[4m\x1b[31mhi\x1b[39m\x1b[24m\x1b[22m');
    // Chaining does not mutate intermediate stylers.
    const bold = on.bold;
    expect(bold.red('a')).toBe('\x1b[1m\x1b[31ma\x1b[39m\x1b[22m');
    expect(bold.green('b')).toBe('\x1b[1m\x1b[32mb\x1b[39m\x1b[22m');
  });

  test('returns plain text when color is disabled', () => {
    expect(off.red('hi')).toBe('hi');
    expect(off.bold.cyan('hi')).toBe('hi');
    expect(off.yellow(42)).toBe('42');
  });

  test('coerces non-string inputs and joins multiple arguments like chalk', () => {
    expect(on.yellow(42)).toBe('\x1b[33m42\x1b[39m');
    expect(on.red(0)).toBe('\x1b[31m0\x1b[39m');
    expect(on.green(false)).toBe('\x1b[32mfalse\x1b[39m');
    expect(on.blue(null)).toBe('\x1b[34mnull\x1b[39m');
    expect(on.cyan('a', 'b', 3)).toBe('\x1b[36ma b 3\x1b[39m');
    expect(on.red('')).toBe('');
    expect(on.red()).toBe('');
    expect(on('plain')).toBe('plain');
    expect(typeof color.red).toBe('function');
  });
});

describe('subprocess & real TTY behavior', () => {
  const snippet = `import c from ${JSON.stringify(COLOR_MODULE_URL)}; process.stdout.write(c.bold.cyan("hello"));`;

  test('piped stdout emits plain text with no ANSI codes', () => {
    const res = runSnippet(snippet);
    expect(res.status).toBe(0);
    expect(res.stdout).toBe('hello');
    expect(res.stderr).toBe('');
  }, 60_000);

  test('FORCE_COLOR=1 emits ANSI codes even when piped and suppresses NO_COLOR warning', () => {
    const res = runSnippet(snippet, { FORCE_COLOR: '1', NO_COLOR: '1' });
    expect(res.status).toBe(0);
    expect(res.stdout).toBe('\x1b[1m\x1b[36mhello\x1b[39m\x1b[22m');
    expect(res.stderr).toBe('');
  }, 60_000);

  test('FORCE_COLOR=0 disables colors', () => {
    const res = runSnippet(snippet, { FORCE_COLOR: '0' });
    expect(res.status).toBe(0);
    expect(res.stdout).toBe('hello');
  }, 60_000);

  test('real PTY emits ANSI colors by default and plain text with NO_COLOR=1', () => {
    if (process.platform !== 'darwin' && process.platform !== 'linux') return;

    const colored = runInPty(snippet);
    if (colored?.error) return; // `script` utility unavailable in minimal container
    expect(colored.status).toBe(0);
    expect(colored.stdout).toContain('\x1b[1m\x1b[36mhello\x1b[39m\x1b[22m');

    const disabled = runInPty(snippet, { NO_COLOR: '1' });
    expect(disabled.status).toBe(0);
    expect(disabled.stdout).toContain('hello');
    expect(disabled.stdout).not.toContain('\x1b[');
  }, 60_000);
});
