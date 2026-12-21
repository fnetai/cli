/**
 * Auto-tag utilities
 * Automatically adds system platform and architecture tags
 */
import os from 'os';

/**
 * Ensure system tags (platform + arch) are included in the tags array
 * @param {Array|string} [tags=[]] - Existing tags: a list, or one tag (a command that does not
 *   declare --ftag gets it from yargs as a string, #482)
 * @returns {Array} Tags array with platform and arch added
 */
export function withSystemTags(tags = []) {
  const list = tags == null ? [] : Array.isArray(tags) ? tags : [tags];
  const result = list.filter(tag => tag !== '' && tag != null).map(String);
  const platform = os.platform();  // darwin, linux, win32
  const arch = os.arch();          // arm64, x64
  if (!result.includes(platform)) result.push(platform);
  if (!result.includes(arch)) result.push(arch);
  return result;
}
