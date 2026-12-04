/**
 * Whether a step of a list takes part in the flow. A step with `enabled: false` is left out
 * when the list is read: it gets no block, and nothing can jump to it. Every builder that
 * reads a list of steps asks here, so the rule is the same in a flow, a `steps` group, a `for`
 * body and the branches of `parallel`.
 *
 * @param {Object} definition - The definition of the step, the value under its name
 * @returns {boolean}
 */
export default function stepEnabled(definition) {
  return definition?.enabled !== false;
}
