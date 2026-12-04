import cloneDeep from 'lodash.clonedeep';
import initCommonResolve from '../common/init-common-resolve.js';
import initModules from '../common/init-modules.js';

async function hits({ node }) {
    return node.definition.hasOwnProperty('return');
}

async function init({ node, initNode }) {
    node.type = "return";

    await initModules({ node, initNode });

    node.resolve = resolve;
}

async function resolve({ node, resolveTypeCommon, transformExpression }) {
    node.context.transform = node.context.transform || cloneDeep(node.definition);
    // Same common keys as every other block: return, and export when the
    // step is the body of a module.
    await initCommonResolve({ node, transformExpression });
    await resolveTypeCommon({ node });
}

export default {
    hits,
    init,
    resolve
};