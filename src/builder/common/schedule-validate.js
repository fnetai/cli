import { warn as reportWarn } from './report.js';
import { isExprIR } from '../flow-frontend/expr-ir.js';

const NICKNAMES = Object.freeze({
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
});

const ALLOWED_CHARS_REGEX = /^[a-zA-Z0-9\-*/,#? ]+$/;
const PLAIN_INT_REGEX = /^\d+$/;
const RANGE_REGEX = /^(\d+)-(\d+)(?:\/(\d+))?$/;
const DAY_OF_MONTH_W_TOKEN = /^(\d{1,2}|L)W$/i;
const DAY_OF_MONTH_OFFSET_TOKEN = /^L-(\d{1,2})$/i;
const LAST_WEEKDAY_REGEX = /^([0-7])L$/i;
const NTH_WEEKDAY_REGEX = /^([0-7])#([1-5])$/;

const LONG_MONTHS = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];
const SHORT_MONTHS = [
  'jan', 'feb', 'mar', 'apr', 'may', 'jun',
  'jul', 'aug', 'sep', 'oct', 'nov', 'dec',
];
const LONG_WEEKDAYS = [
  'sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday',
];
const SHORT_WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

const FIELD_BOUNDS = [
  { key: 'second', label: 'second', min: 0, max: 59, inputMax: 59 },
  { key: 'minute', label: 'minute', min: 0, max: 59, inputMax: 59 },
  { key: 'hour', label: 'hour', min: 0, max: 23, inputMax: 23 },
  { key: 'dayOfMonth', label: 'day of month', min: 1, max: 31, inputMax: 31 },
  { key: 'month', label: 'month', min: 1, max: 12, inputMax: 12 },
  { key: 'dayOfWeek', label: 'week day', min: 0, max: 6, inputMax: 7 },
];

const MAX_DAYS_IN_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function resolveNickname(expression) {
  const key = expression.trim().toLowerCase();
  return Object.hasOwn(NICKNAMES, key) ? NICKNAMES[key] : expression;
}

function replaceNames(expr, items, offset) {
  let out = expr;
  for (let i = 0; i < items.length; i++) {
    out = out.replace(new RegExp(items[i], 'gi'), String(i + offset));
  }
  return out;
}

function expandAsterisks(expr, range) {
  return expr
    .split(',')
    .map((token) => (token.indexOf('*') !== -1 ? token.replace('*', range) : token))
    .join(',');
}

function expandRanges(expr, bounds, { allowNodeCronOobWrap = false } = {}) {
  return expr
    .split(',')
    .map((token) => {
      const trimmed = token.trim();
      const match = RANGE_REGEX.exec(trimmed);
      if (!match) return trimmed;
      const first = Number.parseInt(match[1], 10);
      const last = Number.parseInt(match[2], 10);
      const step = match[3] ? Number.parseInt(match[3], 10) : 1;
      if (!(step >= 1)) return trimmed;
      const nums = [];
      if (first <= last) {
        if (first < bounds.min || last > bounds.inputMax) {
          return trimmed;
        }
        for (let i = first; i <= last; i += step) nums.push(i);
        return nums.join(',');
      }
      if (!allowNodeCronOobWrap && (first < bounds.min || first > bounds.inputMax || last < bounds.min || last > bounds.inputMax)) {
        return trimmed;
      }
      const size = bounds.max - bounds.min + 1;
      const span = ((last - first) % size + size) % size;
      for (let offset = 0; offset <= span; offset += step) {
        let value = first + offset;
        if (value > bounds.max) value -= size;
        nums.push(value);
      }
      return nums.join(',');
    })
    .join(',');
}

function hasInvalidWModifier(rawDayOfMonth) {
  if (!/w/i.test(rawDayOfMonth)) return false;
  return rawDayOfMonth.split(',').some((token) => {
    const value = token.trim();
    if (!/w/i.test(value)) return false;
    return !DAY_OF_MONTH_W_TOKEN.test(value);
  });
}

function isValidPlainInt(token, min, max) {
  if (!PLAIN_INT_REGEX.test(token)) return false;
  const n = Number.parseInt(token, 10);
  return n >= min && n <= max;
}

/**
 * Validate a cron expression using the shared Flownet (`node-cron@4.6.2`-compatible) rules.
 * Accepts 5-field, 6-field (seconds first), and `@yearly`..`@hourly` nicknames.
 * Refuses out-of-range wrap-around values such as `8-1` or `65-1` as well as `1/5`, star-slash-0,
 * `@reboot`, impossible dates (`0 0 31 2 *`), tabs, `+1`, `1,,2`, `1.5`, `-1`, `H`, and 4/7 fields.
 *
 * @param {string} pattern
 * @returns {{ valid: boolean, error: string | null }}
 */
function validateCronInternal(pattern, allowNodeCronOobWrap) {
  if (typeof pattern !== 'string') {
    return { valid: false, error: 'pattern must be a string' };
  }
  const resolved = resolveNickname(pattern);
  if (!ALLOWED_CHARS_REGEX.test(resolved)) {
    return { valid: false, error: `pattern '${pattern}' includes illegal characters` };
  }
  const raw = resolved.replace(/\s{2,}/g, ' ').trim().split(' ').filter(Boolean);
  if (raw.length !== 5 && raw.length !== 6) {
    return { valid: false, error: `expected 5 or 6 fields but got ${raw.length}` };
  }
  const patterns = raw.length === 5 ? ['0', ...raw] : [...raw];
  const rawDom = patterns[3];
  const fields = [...patterns];

  if (fields[3] === '?') fields[3] = '*';
  if (fields[5] === '?') fields[5] = '*';

  fields[4] = replaceNames(replaceNames(fields[4], LONG_MONTHS, 1), SHORT_MONTHS, 1);
  fields[5] = replaceNames(replaceNames(fields[5], LONG_WEEKDAYS, 0), SHORT_WEEKDAYS, 0);

  fields[0] = expandAsterisks(fields[0], '0-59');
  fields[1] = expandAsterisks(fields[1], '0-59');
  fields[2] = expandAsterisks(fields[2], '0-23');
  fields[3] = expandAsterisks(fields[3], '1-31');
  fields[4] = expandAsterisks(fields[4], '1-12');
  fields[5] = expandAsterisks(fields[5], '0-6');

  const parsed = fields.map((expr, i) => {
    const bounds = FIELD_BOUNDS[i];
    const expanded = expandRanges(expr, bounds, { allowNodeCronOobWrap });
    return expanded.split(',').map((token) => token.trim());
  });

  // Normalize weekday 7 -> 0 after validation check for plain ints
  for (let i = 0; i < 6; i++) {
    const bounds = FIELD_BOUNDS[i];
    const tokens = parsed[i];
    if (i === 3) {
      if (hasInvalidWModifier(rawDom)) {
        return { valid: false, error: `${rawDom} is an invalid expression for day of month` };
      }
      for (const t of tokens) {
        if (/^l$/i.test(t)) continue;
        const w = DAY_OF_MONTH_W_TOKEN.exec(t);
        if (w) {
          if (w[1].toUpperCase() === 'L') continue;
          const n = Number.parseInt(w[1], 10);
          if (n >= 1 && n <= 31) continue;
          return { valid: false, error: `${rawDom} is an invalid expression for day of month` };
        }
        const off = DAY_OF_MONTH_OFFSET_TOKEN.exec(t);
        if (off) {
          const n = Number.parseInt(off[1], 10);
          if (n >= 1 && n <= 30) continue;
          return { valid: false, error: `${rawDom} is an invalid expression for day of month` };
        }
        if (!isValidPlainInt(t, bounds.min, bounds.max)) {
          return { valid: false, error: `${rawDom} is an invalid expression for day of month` };
        }
      }
    } else if (i === 5) {
      for (const t of tokens) {
        if (NTH_WEEKDAY_REGEX.test(t) || LAST_WEEKDAY_REGEX.test(t)) continue;
        if (!isValidPlainInt(t, bounds.min, bounds.inputMax)) {
          return { valid: false, error: `${patterns[i]} is an invalid expression for week day` };
        }
      }
    } else {
      for (const t of tokens) {
        if (!isValidPlainInt(t, bounds.min, bounds.max)) {
          return { valid: false, error: `${patterns[i]} is an invalid expression for ${bounds.label}` };
        }
      }
    }
  }

  // Impossible day-of-month check when all day-of-month tokens are plain integers
  const domTokens = parsed[3];
  if (domTokens.every((t) => PLAIN_INT_REGEX.test(t))) {
    const days = domTokens.map((t) => Number.parseInt(t, 10));
    const months = parsed[4].map((t) => Number.parseInt(t, 10));
    const possible = months.some((month) => days.some((day) => day <= MAX_DAYS_IN_MONTH[month]));
    if (!possible) {
      return {
        valid: false,
        error: `${rawDom} ${patterns[4]} is an impossible day of month for the given month`,
      };
    }
  }

  return { valid: true, error: null };
}

/**
 * Validate a cron expression using the shared Flownet (`node-cron@4.6.2`-compatible) rules.
 * Accepts 5-field, 6-field (seconds first), and `@yearly`..`@hourly` nicknames.
 * Sets `oobWrap: true` when strict validation fails only due to an out-of-bounds wrap-around
 * range that `node-cron@4.6.2` accepts (e.g. `* * * * 8-1`), so Bun can warn while Rust refuses.
 *
 * @param {string} pattern
 * @returns {{ valid: boolean, oobWrap: boolean, error: string | null }}
 */
export function validateCronExpression(pattern) {
  const strict = validateCronInternal(pattern, false);
  if (strict.valid) {
    return { valid: true, oobWrap: false, error: null };
  }
  const compat = validateCronInternal(pattern, true);
  return {
    valid: false,
    oobWrap: Boolean(compat.valid),
    error: strict.error,
  };
}

/**
 * Apply runtime-aware build-time validation rules for a `schedule:` step:
 * - `enabled: ""` / `null` / `undefined` means `true` on both runtimes.
 * - Non-boolean, non-string, non-null literal `enabled:` (e.g. `0`, `1`) warns and schedules on Bun,
 *   and is refused on Rust.
 * - `timezone: ""` / `null` / `undefined` uses the local system timezone on both runtimes.
 * - Non-string, non-null literal `timezone:` warns and uses local zone if `enabled: false` (both runtimes);
 *   when enabled, falsy literals (`false`, `0`) warn and use local zone on Bun while Rust refuses all
 *   non-string literals.
 * - Literal `enabled: false` warns (instead of failing) for invalid literal `cron` or `timezone` on both runtimes.
 * - Out-of-bounds wrap-around cron accepted by `node-cron@4.6.2` warns on Bun and is refused on Rust.
 * - Fixed-offset timezones (e.g. `"+03:00"`) work on Bun but are refused on Rust (use an IANA zone name).
 * - Cron or timezone refused by `node-cron@4.6.2` fails the build on both runtimes when enabled.
 *
 * @returns {{ normalizedEnabled: any, normalizedTimezone: any }}
 */
export function validateScheduleStep({ runtime, stepLabel, cron, timezone, enabled, warnFn = reportWarn }) {
  let normalizedEnabled = enabled;
  if (normalizedEnabled === undefined || normalizedEnabled === null || normalizedEnabled === '') {
    normalizedEnabled = true;
  } else if (
    typeof normalizedEnabled !== 'boolean' &&
    typeof normalizedEnabled !== 'string' &&
    !isExprIR(normalizedEnabled)
  ) {
    if (runtime === 'bun') {
      warnFn(
        `Schedule step ${stepLabel} has non-boolean enabled value ${JSON.stringify(normalizedEnabled)}; ` +
        `scheduling as enabled (write true or false explicitly).`
      );
      normalizedEnabled = true;
    } else {
      throw new Error(`Schedule step ${stepLabel} enabled must be a boolean or expression string`);
    }
  }

  const literallyDisabled = normalizedEnabled === false;

  if (typeof cron === 'string') {
    const res = validateCronExpression(cron);
    if (!res.valid) {
      if (literallyDisabled) {
        warnFn(`Schedule step ${stepLabel} is disabled (enabled: false) and has invalid cron expression '${cron}': ${res.error}`);
      } else if (runtime === 'bun' && res.oobWrap) {
        warnFn(`Schedule step ${stepLabel} has out-of-bounds wrap-around cron expression '${cron}' (accepted by node-cron, refused on Rust).`);
      } else {
        throw new Error(`Schedule step ${stepLabel} has invalid cron expression '${cron}': ${res.error}`);
      }
    }
  }

  let normalizedTimezone = timezone;
  if (normalizedTimezone === undefined || normalizedTimezone === null || normalizedTimezone === '') {
    normalizedTimezone = null;
  } else if (typeof normalizedTimezone !== 'string' && !isExprIR(normalizedTimezone)) {
    if (literallyDisabled) {
      warnFn(`Schedule step ${stepLabel} is disabled (enabled: false) and has non-string timezone ${JSON.stringify(normalizedTimezone)}.`);
      normalizedTimezone = null;
    } else if (runtime === 'bun' && !normalizedTimezone) {
      warnFn(
        `Schedule step ${stepLabel} has non-string timezone ${JSON.stringify(normalizedTimezone)}; ` +
        `using the local system timezone (write an IANA zone name or omit timezone).`
      );
      normalizedTimezone = null;
    } else {
      throw new Error(`Schedule step ${stepLabel} timezone must be a string or null`);
    }
  } else if (typeof normalizedTimezone === 'string') {
    if (runtime === 'rust' && isFixedOffsetTimezone(normalizedTimezone)) {
      const msg =
        `Schedule step ${stepLabel} timezone '${normalizedTimezone}' is a fixed offset; ` +
        `Rust flows require an IANA timezone name (such as 'Europe/Istanbul' or 'Etc/GMT-3').`;
      if (literallyDisabled) {
        warnFn(`Schedule step ${stepLabel} is disabled (enabled: false): ${msg}`);
      } else {
        throw new Error(msg);
      }
    } else {
      const res = validateTimezone(normalizedTimezone);
      if (!res.valid) {
        if (literallyDisabled) {
          warnFn(`Schedule step ${stepLabel} is disabled (enabled: false) and has invalid timezone '${normalizedTimezone}': ${res.error}`);
        } else {
          throw new Error(`Schedule step ${stepLabel} has invalid timezone '${normalizedTimezone}': ${res.error}`);
        }
      }
    }
  }

  return { normalizedEnabled, normalizedTimezone };
}

const FIXED_OFFSET_TZ_REGEX = /^[+-]\d{2}(?::?\d{2})?$/;

export function isFixedOffsetTimezone(tz) {
  return typeof tz === 'string' && FIXED_OFFSET_TZ_REGEX.test(tz);
}

/**
 * Validate an IANA timezone name using `Intl.DateTimeFormat`.
 *
 * @param {string} tz
 * @returns {{ valid: boolean, error: string | null }}
 */
export function validateTimezone(tz) {
  if (typeof tz !== 'string') {
    return { valid: false, error: 'timezone must be a string' };
  }
  if (!tz || tz.trim() !== tz) {
    return { valid: false, error: `invalid timezone '${tz}'` };
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return { valid: true, error: null };
  } catch {
    return { valid: false, error: `invalid timezone '${tz}'` };
  }
}

export function assertValidScheduleCron(pattern, stepLabel) {
  const res = validateCronExpression(pattern);
  if (!res.valid) {
    throw new Error(`Schedule step ${stepLabel} has invalid cron expression '${pattern}': ${res.error}`);
  }
}

export function assertValidScheduleTimezone(tz, stepLabel) {
  const res = validateTimezone(tz);
  if (!res.valid) {
    throw new Error(`Schedule step ${stepLabel} has invalid timezone '${tz}': ${res.error}`);
  }
}
