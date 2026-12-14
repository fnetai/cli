/**
 * The node runtime's builder of a node project (fnode). Deprecated (#196): the node runtime
 * shares bun's JavaScript builder and differs only where that builder asks the runtime
 * (Rollup instead of build.js, the MCP SDK v1). 2.0 removes this folder.
 */
import BunNodeBuilder from '../bun/node-builder.js';
import { warnNodeRuntimeDeprecated } from './deprecation.js';

export default class NodeRuntimeNodeBuilder extends BunNodeBuilder {
  constructor(context) {
    super(context);
    warnNodeRuntimeDeprecated('fnode');
  }
}
