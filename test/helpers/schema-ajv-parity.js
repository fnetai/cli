/**
 * Strip `forbidden` (added beside `params` on simple `not` faults for human-readable lines)
 * before comparing validator faults strictly against Ajv.
 *
 * @param {Array<object>} faults
 * @returns {Array<object>}
 */
export function stripForbiddenForAjv(faults) {
  if (!Array.isArray(faults)) return faults;
  return faults.map((f) => {
    if (!Object.hasOwn(f, 'forbidden')) return f;
    const { forbidden, ...rest } = f;
    return rest;
  });
}
