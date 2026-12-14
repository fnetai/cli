import { treeLogger, isLogEnabled } from '../../common/logger.js';

const ENDS = ['end', 'stop', 'none'];

// FIND A STEP BY NAME: among the children of `from`, then among the children
// of each step that contains it, up to the flow. So next can reach a sibling or
// a sibling of a containing step, never a step inside another group and never
// another flow.
function findByName(from, name) {
  let current = from;
  while (current.parent) {
    // A branch of if:: or switch is not a step next: can name (its name, then or case-1, comes
    // from where it stands).
    const found = current.childs.find(w => w.name === name && !w.branch);
    if (found) return found;
    current = current.parent;
  }
}

// A NAME THAT CANNOT BE REACHED: a warning, not an error, so that a flow that
// builds today keeps building. The behaviour stays what it was: see the callers.
// Each step is reported once, although several children may climb out of it.
const warned = new WeakSet();

function warnNotReachable(node, name, outcome) {
  if (warned.has(node)) return;
  warned.add(node);
  console.warn(
    `Warning: step ${node.indexKey} has next: "${name}", but no step with that name can be reached; ${outcome}. ` +
    `next goes to a step in the same list as this step, or in the list of a step that contains it; ` +
    `it cannot go into another group or another flow. To end here, use next: end.`
  );
}

// A RESERVED WORD THAT IS ALSO THE NAME OF A STEP: end, stop and none are words of next,
// not names. next: end ends the path at the step that says it, also when a step within
// reach is named end. The flow builds as it did; the build says which of the two it took,
// because the flow looks right until that branch is taken.
function warnReservedWord(node, word) {
  if (warned.has(node)) return;
  const named = findByName(node.parent, word);
  if (!named) return;
  // The step that says it, or a step that contains it, has that name: nobody means a jump
  // to where they already are
  for (let within = node; within; within = within.parent) if (within === named) return;
  warned.add(node);
  console.warn(
    `Warning: step ${node.indexKey} has next: "${word}". That ends the path at this step; ` +
    `it does not go to the step named "${word}" (${named.indexKey}). ` +
    `${ENDS.join(', ').replace(/, ([^,]*)$/, ' and $1')} are words of next and cannot be reached as names. ` +
    `To go to that step, give it another name.`
  );
}

// THE END OF A STEP THAT CONTAINS OTHER STEPS: when its last child ends, the
// child falls off the end of `parent`. If `parent` has its own return or next,
// that is where the child goes, not to the step after `parent`.
//   returns true  - the way on is decided (node.context.next set, or no next)
//   returns false - parent has neither, keep climbing
//
// Either way the child has reached the end of `parent`. If the way goes on and
// `parent` has modifiers of its own (assign, output, print, assert, signal), it
// is noted in node.context.ends: the block handed on names these steps, and each
// of them runs its modifiers before it hands the block on (see passEnd below).
function endOfParent({ node, parent, step }) {
  if (parent.hasReturn) {
    if (isLogEnabled('tree')) treeLogger.info(`${step}. [BLOCKED] parent has its own return: ${parent.indexKey}`);
    return true;
  }

  const next = parent.definition?.next;
  if (!next) return false;

  if (ENDS.includes(next)) {
    if (isLogEnabled('tree')) treeLogger.info(`${step}. [BLOCKED] parent ends with next: ${next}: ${parent.indexKey}`);
    warnReservedWord(parent, next);
    return true;
  }

  const found = findByName(parent.parent, next);
  if (!found) {
    // As before this next was read: the flow goes on with the step after parent.
    warnNotReachable(parent, next, 'the flow goes on with the step after it');
    return false;
  }

  passEnd({ node, parent });
  node.context.next = found;
  if (isLogEnabled('tree')) treeLogger.info(`${step}. [PARENT-NEXT] ${parent.indexKey} goes on to ${found.indexKey}`);
  return true;
}

// THE WAY ON PASSES THE END OF `parent`: its last child, or a step further in,
// has ended and the flow goes on outside. A parent with modifiers of its own is
// kept in node.context.ends, in the order the way passes them.
function passEnd({ node, parent }) {
  if (!parent.hasEndModifiers) return;
  node.context.ends = node.context.ends || [];
  node.context.ends.push(parent);
}

export default function resolveNextBlock({ node }) {
  const definition = node.definition;

  if (node.hasReturn) {
    if (isLogEnabled('tree')) treeLogger.info(`[RETURN] no next: ${node.indexKey}`);
    return;
  }

  if (definition.next === 'end') {
    if (isLogEnabled('tree')) treeLogger.info(`[EXPLICIT-END] ${node.indexKey}`);
    warnReservedWord(node, definition.next);
  }
  else if (definition.next === 'stop') {
    if (isLogEnabled('tree')) treeLogger.info(`[EXPLICIT-STOP] ${node.indexKey}`);
    warnReservedWord(node, definition.next);
  }
  else if (definition.next === 'none') {
    if (isLogEnabled('tree')) treeLogger.info(`[EXPLICIT-NONE] ${node.indexKey}`);
    warnReservedWord(node, definition.next);
  }
  else if (definition.next) {

    // FIND NEXT BLOCK BY NAME
    // TRY SIBLINGS UNTIL ROOT
    if (isLogEnabled('tree')) treeLogger.info(`[EXPLICIT-NEXT] "${definition.next}" from ${node.indexKey}`);

    const found = findByName(node.parent, definition.next);

    if (!found) {
      if (isLogEnabled('tree')) treeLogger.warn(`    [NOT-FOUND] "${definition.next}"`);
      // As it always did, the step ends its path here, as with next: end.
      warnNotReachable(node, definition.next, 'the path ends at this step');
      return;
    }

    node.context.next = found;
    if (isLogEnabled('tree')) treeLogger.info(`[FOUND] ${found.indexKey}`);
  }
  else {

    // AUTO NEXT BLOCK IS DISABLED FOR MODULE ROOT
    if (node.module === true) {
      if (isLogEnabled('tree')) treeLogger.info(`[MODULE-ROOT] no auto next: ${node.indexKey}`);
      return;
    }

    // AUTO FINDING NEXT BLOCK
    if (isLogEnabled('tree')) treeLogger.info(`[AUTO-NEXT] from ${node.indexKey}`);


    let parent = node.parent;
    let targetIndex = node.index + 1;
    let step = 0;

    while (parent.parent) {
      step++;

      // NEITHER JUMP TO PARENT NOR SIBLING ENABLED
      if (parent.block_child_auto_jump_to_parent && parent.block_child_auto_jump_to_sibling) {
        if (isLogEnabled('tree')) treeLogger.info(`${step}. [BLOCKED] both jumps disabled at ${parent.indexKey}`);
        break;
      }
      else if (!Reflect.has(parent, 'block_child_auto_jump_to_parent') && !Reflect.has(parent, 'block_child_auto_jump_to_sibling')) {

        const found = parent.childs.find(w => w.index === targetIndex);
        if (found) {
          // JUMP TO SIBLING
          node.context.next = found;
          if (isLogEnabled('tree')) treeLogger.info(`${step}. [SIBLING-FOUND] ${found.indexKey}`);
          break;
        } else {
          // NO SIBLING: the end of parent. Its own return or next decides.
          if (endOfParent({ node, parent, step })) break;
          // JUMP TO PARENT
          passEnd({ node, parent });
          if (isLogEnabled('tree')) treeLogger.info(`${step}. [CLIMB] no sibling, climbing to parent: ${parent.parent?.indexKey}`);
          targetIndex = parent.index + 1;
          parent = parent.parent;
          continue;
        }
      }
      else if (parent.block_child_auto_jump_to_parent) {
        // JUMP TO PARENT DISABLED
        // SIBLING ENABLED
        const found = parent.childs.find(w => w.index === targetIndex);
        if (found) {
          node.context.next = found;
          if (isLogEnabled('tree')) treeLogger.info(`${step}. [SIBLING-FOUND] parent jump disabled: ${found.indexKey}`);
        } else {
          if (isLogEnabled('tree')) treeLogger.info(`${step}. [BLOCKED] no sibling, parent jump disabled`);
        }
        break;
      }
      else if (!parent.block_child_auto_jump_to_parent) {
        // JUMP TO PARENT ENABLED
        // SIBLING DISABLED
        // A branch of switch, or try/except: its end is the end of parent.
        if (endOfParent({ node, parent, step })) break;
        passEnd({ node, parent });
        if (isLogEnabled('tree')) treeLogger.info(`${step}. [CLIMB] sibling disabled, climbing to parent: ${parent.parent?.indexKey}`);
        targetIndex = parent.index + 1;
        parent = parent.parent;
        continue;
      }
    }

    // The climb found no step to go on with: no block is handed on, so no end
    // is passed either.
    if (!node.context.next) delete node.context.ends;

    // A step whose end the way on passes has something to hold there: with
    // wait: next it keeps the block until the signal came. A step that no way
    // passes hands nothing on, so it does not wait.
    for (const parent of node.context.ends || []) parent.endIsPassed = true;

    if (node.context.next && isLogEnabled('tree')) {
      treeLogger.info(`[RESOLVED] auto next: ${node.context.next.indexKey} (${step} steps)`);
    } else if (isLogEnabled('tree')) {
      treeLogger.info(`[NO-NEXT] end of flow (${step} steps)`);
    }
  }
}