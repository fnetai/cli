/**
 * Lightweight terminal color wrapper over `node:util`'s `styleText`,
 * replacing `chalk` with the same chainable API (`color.red(...)`, `color.bold.cyan(...)`).
 *
 * Color enablement follows Node / `no-color.org` / `chalk` conventions:
 * - `FORCE_COLOR` overrides everything (`0` / `false` disables; any other value enables).
 * - Non-empty `NO_COLOR` or `NODE_DISABLE_COLORS` disables color.
 * - Otherwise color is enabled only when stdout is a TTY that supports colors (and `TERM !== 'dumb'`).
 * - Non-string arguments are coerced to strings and multiple arguments are joined with spaces.
 */

import { styleText } from 'node:util';

const STYLES = new Set([
  'reset', 'bold', 'dim', 'italic', 'underline', 'inverse', 'hidden', 'strikethrough',
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white', 'gray', 'grey',
  'blackBright', 'redBright', 'greenBright', 'yellowBright', 'blueBright', 'magentaBright', 'cyanBright', 'whiteBright',
  'bgBlack', 'bgRed', 'bgGreen', 'bgYellow', 'bgBlue', 'bgMagenta', 'bgCyan', 'bgWhite', 'bgGray', 'bgGrey',
  'bgBlackBright', 'bgRedBright', 'bgGreenBright', 'bgYellowBright', 'bgBlueBright', 'bgMagentaBright', 'bgCyanBright', 'bgWhiteBright',
]);

export function colorsEnabled(stream = process.stdout, env = process.env) {
  if (env.FORCE_COLOR !== undefined) {
    const value = String(env.FORCE_COLOR).trim().toLowerCase();
    return value !== '0' && value !== 'false';
  }
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') {
    return false;
  }
  if (env.NODE_DISABLE_COLORS !== undefined && env.NODE_DISABLE_COLORS !== '') {
    return false;
  }
  if (!stream || !stream.isTTY) {
    return false;
  }
  if (env.TERM === 'dumb') {
    return false;
  }
  if (typeof stream.hasColors === 'function') {
    return env === process.env ? stream.hasColors() : stream.hasColors(env);
  }
  return true;
}

function formatArgs(args) {
  if (args.length === 0) return '';
  if (args.length === 1) return String(args[0]);
  return args.map(String).join(' ');
}

export function createColor({ stream, env } = {}) {
  const make = (styles) => {
    const fn = (...args) => {
      const text = formatArgs(args);
      if (!text || styles.length === 0) return text;
      if (!colorsEnabled(stream ?? process.stdout, env ?? process.env)) return text;
      return styleText(styles.length === 1 ? styles[0] : styles, text, { validateStream: false });
    };
    return new Proxy(fn, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && STYLES.has(prop)) {
          return make([...styles, prop]);
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  };
  return make([]);
}

const color = createColor();

export default color;
