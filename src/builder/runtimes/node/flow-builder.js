/**
 * The node runtime's builder of a flow project (fnet). Deprecated (#196): the node runtime
 * shares bun's flow builder and differs only where that builder asks the runtime (Rollup
 * instead of build.js, the MCP SDK v1). 2.0 removes this folder.
 */
import BunFlowBuilder from '../bun/flow-builder.js';
import { warnNodeRuntimeDeprecated } from './deprecation.js';

export default class NodeRuntimeFlowBuilder extends BunFlowBuilder {
  constructor(context) {
    super(context);
    warnNodeRuntimeDeprecated('fnet');
  }
}
