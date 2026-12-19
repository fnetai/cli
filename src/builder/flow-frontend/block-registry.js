import ifBlock from '../block/if/index.js';
import tryExceptBlock from '../block/try-except/index.js';
import assignBlock from '../block/assign/index.js';
import forBlock from '../block/for/index.js';
import switchBlock from '../block/switch/index.js';
import parallelBlock from '../block/parallel/index.js';
import raiseBlock from '../block/raise/index.js';
import returnBlock from '../block/return/index.js';
import callBlock from '../block/call/index.js';
import stepsBlock from '../block/steps/index.js';
import formBlock from '../block/form/index.js';
import signalBlock from '../block/signal/index.js';
import waitBlock from '../block/wait/index.js';
import receiveBlock from '../block/receive/index.js';
import nextBlock from '../block/next/index.js';
import modulesBlock from '../block/modules/index.js';
import npmBlock from '../block/npm-block/index.js';
import newBlock from '../block/new/index.js';
import outputBlock from '../block/output/index.js';
import pipelineBlock from '../block/pipeline/index.js';
import retryBlock from '../block/retry/index.js';
import scheduleBlock from '../block/schedule/index.js';
import httpBlock from '../block/http/index.js';

/**
 * Create the ordered registry of flow step block types and built-in npm shorthand blocks.
 *
 * The first entry whose key a step has is chosen as the type of the step:
 *   action  - what the step does. A step does one thing: a second action is ignored,
 *             and the build says so.
 *   wraps   - takes the rest of the step as its child (retry, schedule).
 *   neither - a key that is added to an action, and is a step of its own without one.
 *   modules - the type reads the `modules` of the step.
 *   takes   - a key of another type that this one reads as part of its own work:
 *             `call` with `new` makes an instance and calls a method of it.
 *   alone   - the type refuses the other keys of the step itself, by name (receive).
 */
export function createBlockRegistry() {
  const npmBlocks = [
    npmBlock({ key: 'config', npm: '@fnet/config', master: 'name' }),
    npmBlock({ key: 'yaml', npm: '@fnet/yaml', master: 'file' }),
    npmBlock({ key: 'prompt', npm: '@fnet/prompt', master: 'message' }),
    npmBlock({ key: 'html-link', npm: '@fnet/load-browser-link-url', master: 'src' }),
    npmBlock({ key: 'html-script', npm: '@fnet/load-browser-script-url', master: 'src' }),
    npmBlock({ key: 'http-server', npm: '@fnet/node-express', master: 'server_port' }),
    npmBlock({ key: 'shell', npm: '@fnet/shell-flow', master: 'commands', arrayToMaster: true }),
    npmBlock({ key: 'list-files', npm: '@fnet/list-files', master: 'pattern' }),
    npmBlock({ key: 'up-list-files', npm: '@fnet/up-list-files', master: 'pattern' }),
    npmBlock({ key: 'auto-conda-env', npm: '@fnet/auto-conda-env', master: 'envDir' }),
    npmBlock({ key: 'ollama-chat', npm: '@fnet/ollama-chat', master: 'model' }),
    npmBlock({ key: 'ai', npm: '@fnet/ai', master: 'prompt', extras: { subtype: 'flow' } }),
    npmBlock({ key: 'invoke', npm: '@fnet/invoke', master: 'method', extras: {} }),
    npmBlock({ key: 'fetch', npm: '@fnet/fetch', master: 'url', extras: {} }),
    npmBlock({ key: 'filemap', npm: '@fnet/filemap', master: 'target', extras: {} }),
  ];

  const blockTypes = [
    // receive: first, so that a step with it is always built as it: what else the step has is
    // refused by name (block/receive), never dropped beside a wait.
    { key: 'receive', type: 'receive', block: receiveBlock, action: true, alone: true },
    { key: 'try/except', type: 'tryexcept', block: tryExceptBlock, action: true, modules: true },
    { key: 'switch', type: 'switch', block: switchBlock, action: true, modules: true },
    { key: 'if', type: 'if', block: ifBlock, action: true, modules: true },
    { key: 'for', type: 'for', block: forBlock, action: true, modules: true },
    { key: 'retry', type: 'retry', block: retryBlock, wraps: true },
    { key: 'schedule', type: 'schedule', block: scheduleBlock, wraps: true },
    { key: 'parallel', type: 'parallel', block: parallelBlock, action: true },
    { key: 'pipeline', type: 'pipeline', block: pipelineBlock, action: true },
    { key: 'http', type: 'http', block: httpBlock, action: true, modules: true },
    { key: 'call', type: 'call', block: callBlock, action: true, modules: true, takes: ['new'] },
    { key: 'new', type: 'new', block: newBlock, action: true, modules: true },
    { key: 'raise', type: 'raise', block: raiseBlock, action: true },
    { key: 'form', type: 'form', block: formBlock, action: true, modules: true },
    { key: 'steps', type: 'steps', block: stepsBlock, action: true },
    // The built-in blocks (shell, config, ai ...) are calls. They stand before the keys below,
    // which are added to an action: `shell` with `next` runs the shell, then follows next.
    ...npmBlocks.map((block) => ({ key: block.key, type: 'npm-block', block, action: true, modules: true, takes: ['new'] })),
    { key: 'signal', type: 'signal', block: signalBlock },
    { key: 'wait', type: 'wait', block: waitBlock },
    { key: 'next', type: 'next', block: nextBlock },
    { key: 'modules', type: 'modules', block: modulesBlock, modules: true },
    { key: 'assign', type: 'assign', block: assignBlock, modules: true },
    { key: 'output', type: 'output', block: outputBlock, modules: true },
    { key: 'return', type: 'return', block: returnBlock, modules: true },
  ];

  return { npmBlocks, blockTypes };
}
