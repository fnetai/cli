// The keys that say where a step stands in its list, not what it does. They stay on the step
// when its work moves into `try`:
// - enabled: the list that holds the step reads it;
// - next: where the flow goes when the step is done, also after a handled error;
// - export: the name under which a module is given to the other steps;
// - condition: the branch of `switch` that the step is;
// - dynamic: how the block of the step is loaded.
const STAYS_ON_STEP = ['enabled', 'next', 'export', 'condition', 'dynamic'];

/**
 * `onerror` is the short form of `try`/`except` for one step. Rewrites the definition of a
 * step in place:
 *
 *   { call, args, next, onerror }  ->  { try: { call, args }, except: onerror, next }
 *
 * `onerror` holds what to do on an error, as `except` does, or the name of the step to go to:
 *
 *   { call, args, onerror: 'report' }  ->  { try: { call, args }, except: { next: 'report' } }
 *
 * It is called for every node before its block type is chosen, so `onerror` works wherever a
 * step can be written: in a flow, a `steps` group, a `for` body, a branch of `if`, `switch` or
 * `parallel`, inside `try` or `except`, and in a module.
 *
 * @param {Object} definition - The definition of a step
 * @returns {boolean} Whether the definition was rewritten
 */
export default function rewriteOnError(definition) {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) return false;
  if (!Object.prototype.hasOwnProperty.call(definition, 'onerror')) return false;

  const { onerror: handler, ...rest } = definition;

  // `onerror: <name>` names the step to go to when this one fails
  const onerror = typeof handler === 'string' ? { next: handler } : handler;
  const stays = {};
  for (const key of STAYS_ON_STEP) {
    if (Object.prototype.hasOwnProperty.call(rest, key)) {
      stays[key] = rest[key];
      delete rest[key];
    }
  }

  for (const key of Object.keys(definition)) delete definition[key];
  Object.assign(definition, { try: rest, except: onerror }, stays);

  return true;
}
