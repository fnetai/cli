/**
 * What a step that contains steps (a `steps` group, `if`/`switch`, `try`/`except`) does itself
 * when its steps are done: `assign`, `output`, `print`, `assert`, `signal` and `wait`.
 *
 * When the last step inside goes on to a step outside, the block it hands on passes the end of
 * the step that contains it. If that step has one of these keys, the block names it
 * (resolve-next-block, `context.ends`), and the step runs them before it hands the block on.
 * With `wait: next` it holds the block until the signal comes.
 * Without them the block is handed on at once, as it always was. `return` is kept apart as
 * `hasReturn`: there the last step inside ends without a next.
 *
 * @param {Object} definition - The definition of a step
 * @returns {boolean} Whether the step has something of its own to do when its steps are done
 */
const AT_THE_END = ['assign', 'output', 'print', 'assert', 'signal', 'wait'];

export default function hasEndModifiers(definition) {
  if (!definition || typeof definition !== 'object') return false;
  return AT_THE_END.some(key => Object.prototype.hasOwnProperty.call(definition, key));
}
