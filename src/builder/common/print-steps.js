/**
 * Normalize `features.print_steps` across Bun and Rust flow builders (#452).
 *
 * Accepted shapes:
 *   - `false` / omitted -> `{ enabled: false, timestamp: false }`
 *   - `true`            -> `{ enabled: true,  timestamp: false }`
 *   - `{ timestamp: true }` (or `{ enabled?: boolean, timestamp?: boolean }`)
 *                       -> `{ enabled: raw.enabled !== false, timestamp: enabled && raw.timestamp === true }`
 */
export function resolvePrintSteps(raw) {
  if (raw === true) {
    return { enabled: true, timestamp: false };
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const enabled = raw.enabled !== false;
    return { enabled, timestamp: enabled && raw.timestamp === true };
  }
  return { enabled: false, timestamp: false };
}
