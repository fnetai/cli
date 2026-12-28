/**
 * Format metadata aligned with `ajv-formats` `fullFormats`.
 *
 * Unknown format names return `null` so they are ignored, matching Ajv `strict: false`.
 */
const FORMAT_INFO = Object.freeze({
  date: Object.freeze({ type: 'string', needsRegex: true, alwaysValid: false }),
  time: Object.freeze({ type: 'string', needsRegex: true, alwaysValid: false }),
  'date-time': Object.freeze({ type: 'string', needsRegex: true, alwaysValid: false }),
  'iso-time': Object.freeze({ type: 'string', needsRegex: true, alwaysValid: false }),
  'iso-date-time': Object.freeze({ type: 'string', needsRegex: true, alwaysValid: false }),
  duration: Object.freeze({ type: 'string', needsRegex: true, alwaysValid: false }),
  uri: Object.freeze({ type: 'string', needsRegex: true, alwaysValid: false }),
  'uri-reference': Object.freeze({ type: 'string', needsRegex: true, alwaysValid: false }),
  'uri-template': Object.freeze({ type: 'string', needsRegex: true, alwaysValid: false }),
  url: Object.freeze({ type: 'string', needsRegex: true, alwaysValid: false }),
  email: Object.freeze({ type: 'string', needsRegex: true, alwaysValid: false }),
  hostname: Object.freeze({ type: 'string', needsRegex: true, alwaysValid: false }),
  ipv4: Object.freeze({ type: 'string', needsRegex: true, alwaysValid: false }),
  ipv6: Object.freeze({ type: 'string', needsRegex: true, alwaysValid: false }),
  regex: Object.freeze({ type: 'string', needsRegex: true, alwaysValid: false }),
  uuid: Object.freeze({ type: 'string', needsRegex: true, alwaysValid: false }),
  'json-pointer': Object.freeze({ type: 'string', needsRegex: true, alwaysValid: false }),
  'json-pointer-uri-fragment': Object.freeze({ type: 'string', needsRegex: true, alwaysValid: false }),
  'relative-json-pointer': Object.freeze({ type: 'string', needsRegex: true, alwaysValid: false }),
  byte: Object.freeze({ type: 'string', needsRegex: true, alwaysValid: false }),
  int32: Object.freeze({ type: 'number', needsRegex: false, alwaysValid: false }),
  int64: Object.freeze({ type: 'number', needsRegex: false, alwaysValid: false }),
  float: Object.freeze({ type: 'number', needsRegex: false, alwaysValid: true }),
  double: Object.freeze({ type: 'number', needsRegex: false, alwaysValid: true }),
  password: Object.freeze({ type: 'string', needsRegex: false, alwaysValid: true }),
  binary: Object.freeze({ type: 'string', needsRegex: false, alwaysValid: true }),
});

/**
 * Return metadata for a known format name, or `null` if unknown.
 * @param {unknown} name
 * @returns {{ type: 'string'|'number', needsRegex: boolean, alwaysValid: boolean } | null}
 */
export function getFormatInfo(name) {
  if (typeof name !== 'string' || !Object.hasOwn(FORMAT_INFO, name)) return null;
  return FORMAT_INFO[name];
}

export { FORMAT_INFO };
