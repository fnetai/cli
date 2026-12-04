import { warn, warnExtraKeys } from '../../report.js';

export default async function initCommonResolve({ node, transformExpression }) {
  const transform = node.context.transform;

  if (Reflect.has(transform, 'export'))
    transform.export = await transformExpression(transform.export);

  if (Reflect.has(transform, 'return')) {
    node.hasReturn = true;
    transform.return = await transformExpression(transform.return);
  }

  if (Reflect.has(transform, 'output')) {
    transform.output = await transformExpression(transform.output);
  }

  if (Reflect.has(transform, 'assign')) {
    // Only a list is read. A mapping (`assign:` with `a: 1` under it, no "- ") sets nothing.
    if (!Array.isArray(transform.assign))
      warn(`step ${node.indexKey} has an assign that is not a list, so it sets nothing. Write each variable as an item: "- name: value".`);

    for (let i = 0; i < transform.assign?.length; i++) {
      let assign = transform.assign[i];
      if(Object.keys(assign).length === 0) {
        transform.assign.splice(i, 1);
        i--;
        continue;
      }
      warnExtraKeys({ item: assign, what: 'an assign item', where: `step ${node.indexKey}`, advice: 'Write one variable per item.' });

      let assignKey = Object.keys(assign)[0];
      let assingValue = assign[assignKey];

      let assignTransform = {
        key: await transformExpression(assignKey),
        value: await transformExpression(assingValue)
      }

      transform.assign[i] = assignTransform;
    }
  }

  if (Reflect.has(transform, 'result')) {
    if (typeof transform.result === 'string') {
      transform.result = [{ [transform.result]: "e::result" }];
    }

    for (let i = 0; i < transform.result?.length; i++) {
      let assign = transform.result[i];
      let assignKey = Object.keys(assign)[0];
      let assingValue = assign[assignKey];

      let assignTransform = {
        key: await transformExpression(assignKey),
        value: await transformExpression(assingValue)
      }

      transform.result[i] = assignTransform;
    }
  }
};