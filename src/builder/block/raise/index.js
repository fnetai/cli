import cloneDeep from 'lodash.clonedeep';

async function hits({ node }) {
    return node.definition.hasOwnProperty('raise');
}

async function init({ node, initNode }) {
    node.type = "raise";

    node.resolve = resolve;
}

async function resolve({ node, resolveTypeCommon, transformExpression }) {
    node.context.transform = node.context.transform || cloneDeep(node.definition);
    const transform = node.context.transform;

    // Written in the step as a map (raise: { message, name, code, status }), not given by an
    // expression: its name, code and status are those of the error.
    transform.raiseWritten = node.definition.raise !== null && typeof node.definition.raise === 'object' && !Array.isArray(node.definition.raise);
    transform.raise = await transformExpression(transform.raise);

    await resolveTypeCommon({ node });
}

export default {
    hits,
    init,
    resolve
};