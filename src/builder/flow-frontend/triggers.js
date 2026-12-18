import { createHash } from 'node:crypto';
import Ajv from 'ajv';
import Ajv2019 from 'ajv/dist/2019.js';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { warn, stepPath, closestName } from '../common/report.js';
import { warnProjectResourcesOnSdk1 } from '../api/project-resources/index.js';

// The input schema of a tool whose flow does not write one: its params. A param with a
// default is that kind of value and has it as its default; a param without one is asked for
// (required) and may be anything.
const inputOfParams = (params) => {
  const properties = {};
  const required = [];
  for (const param of Array.isArray(params) ? params : []) {
    if (typeof param === 'string') {
      properties[param] = {};
      required.push(param);
    }
    else if (param !== null && typeof param === 'object' && !Array.isArray(param)) {
      const key = Object.keys(param)[0];
      if (key === undefined) continue;
      const value = param[key];
      const type = Array.isArray(value) ? 'array'
        : value === null ? undefined
          : typeof value === 'number' ? 'number'
            : ['string', 'boolean', 'object'].includes(typeof value) ? typeof value : undefined;
      properties[key] = { ...(type ? { type } : {}), default: value };
    }
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}) };
};

// What completes the arguments of a prompt or the variables of a resource template (fnetai/cli#121):
// for each name, a list of values, or the name of a flow that gives them. Unknown names are
// warned about and left out.
const readComplete = ({ said, names, what, of }) => {
  if (said === undefined || said === null) return {};
  if (typeof said !== 'object' || Array.isArray(said)) {
    warn(`${what} has complete: ${JSON.stringify(said)}, which is not read; complete is a map of a ${of} to its values (a list) or to the flow that gives them.`);
    return {};
  }
  const complete = {};
  for (const [name, value] of Object.entries(said)) {
    if (!names.includes(name)) {
      warn(`${what} completes '${name}', which is not one of its ${of}s (${names.join(', ') || 'none'}).`);
      continue;
    }
    if (Array.isArray(value)) complete[name] = { values: value.map(String) };
    else if (typeof value === 'string' && value) complete[name] = { flow: value };
    else warn(`${what} completes '${name}' with ${JSON.stringify(value)}, which is not read; it is a list of values or the name of a flow.`);
  }
  return complete;
};

/**
 * The flows that wait for a message (receive:, fnetai/cli#212). Each keeps its steps that
 * receive (flow.receives) and a fingerprint of its definition as written: the next leg of a
 * run goes on at the place the leg before kept only in the same build of the flow. A flow
 * that receives is only run, never called: only the flow that was run can return a wait
 * (Atom's RN2), so the build refuses a call: (or new:) of it.
 */
export function initReceives({ root, flowsAsWritten, atom }) {
  for (const flow of root.childs) {
    const receives = flow.childs.filter(step => step.type === 'receive');
    if (receives.length === 0) continue;
    // The place a leg goes on at is a step of the flow by its name: two steps of one name would
    // be one place.
    const names = flow.childs.map(step => step.name);
    const twice = names.find((name, index) => names.indexOf(name) !== index);
    if (twice !== undefined)
      throw new Error(`The flow ${flow.name} has two steps named ${twice}, and a step that receives (${receives[0].indexKey}). The next leg of a run goes on at a step by its name: give each step of the flow a name of its own.`);
    flow.receives = receives;
    const written = flowsAsWritten[flow.name] ?? flow.definition;
    flow.fingerprint = createHash('sha256').update(JSON.stringify(written)).digest('hex');
    // The steps of the flow before each receive that export functions (modules with export:):
    // the next leg defines them again before it goes on, without doing anything else of them,
    // so that m::name is there after the wait as it was before it.
    // Only these are defined again: a function exported from a step inside another (a branch,
    // a try, a steps group, a function) is refused before a receive, and so is a name exported
    // twice, which the next leg could not tell apart.
    const exportsOf = (step) => step.childs.filter(child => child.module === true && child.definition?.export !== undefined);
    const nestedExports = (step) => step.childs.flatMap(child => [
      ...child.childs.filter(one => one.module === true && one.definition?.export !== undefined),
      ...nestedExports(child),
    ]);
    for (const receive of receives) {
      const before = flow.childs.filter(step => step.index < receive.index);
      for (const step of before) {
        const nested = nestedExports(step)[0];
        if (nested)
          throw new Error(`Step ${nested.indexKey} exports the function ${nested.definition.export} from inside step ${step.indexKey}, before the step that receives (${receive.indexKey}). The next leg of a run defines again only the functions that steps of the flow itself export (modules with export: on a step of the flow): move the modules to a step of the flow before ${receive.indexKey}.`);
      }
      receive.defines = before.filter(step => exportsOf(step).length > 0);
      const seen = new Map();
      for (const step of receive.defines) {
        for (const one of exportsOf(step)) {
          const name = JSON.stringify(one.definition.export);
          if (seen.has(name))
            throw new Error(`Steps ${seen.get(name)} and ${step.indexKey} both export the function ${one.definition.export} before the step that receives (${receive.indexKey}). The next leg of a run defines them again and cannot tell which one the leg before had: before a receive, a function name is exported once.`);
          seen.set(name, step.indexKey);
        }
      }
      for (const step of receive.defines) step.definesAfterWait = true;
    }
    flow.receiveDefines = [...new Set(receives.flatMap(receive => receive.defines))];
    // receive: { ask } answered without an Atom (terminal / MCP, fnetai/cli#221).
    if (receives.some(receive => receive.definition?.receive?.ask !== undefined)) {
      atom.doc.features = atom.doc.features || {};
      atom.doc.features.receive_ask_enabled = true;
    }
  }
  // A flow that receives is run, never called: a call: of it (not a method of an object that
  // new: makes, and not a name in a module that from: or import: names), and a form: that
  // shows it.
  const flowOf = (target) => (target?.type === 'subworkflow' || target?.type === 'workflow') && target.receives ? target : undefined;
  for (const node of root.context.calls || []) {
    if (node.type !== 'call') continue;
    if (['new', 'from', 'import'].some(key => Reflect.has(node.definition, key))) continue;
    const target = flowOf(node.target);
    if (!target) continue;
    throw new Error(`Step ${node.indexKey} calls the flow ${target.name}, which waits for a message (receive: at step ${target.receives[0].indexKey}). A flow that receives is run, and never called by another flow: only the flow that was run can make its run wait. Call a flow that does not wait, or make ${target.name} the flow that is run.`);
  }
  for (const node of root.context.forms || []) {
    const target = flowOf(node.target);
    if (!target) continue;
    throw new Error(`Step ${node.indexKey} shows the flow ${target.name} in a form, and it waits for a message (receive: at step ${target.receives[0].indexKey}). A flow that receives is run, and never shown or called by another flow.`);
  }
}

/**
 * host: true. Which flows of the build an Atom can run from the one file, and whether the
 * file is built at all. The file holds the library's engine, which is that of main: when main
 * can show forms, the engine asks for a page before any flow runs, so nothing of the file
 * runs in an Atom, and it is not built. A flow with a form step has no page there either,
 * and one with a schedule step would leave its task behind: they are in the file, as they
 * are in the library, and are not named among the flows to run.
 * @param {Object} root - The tree of the flows.
 * @param {Object} features - The features of the project, after initFeatures.
 */
export function initHost({ root, features, apiContext }) {
  if (features.host_enabled !== true) return;

  const main = root.childs.find(flow => flow.name === 'main');
  if (features.form_enabled === true && main?.definition?.features?.server !== true) {
    console.warn("Warning: host: a flow of this project shows forms and 'main' does not say features: server: true, so the engine of the project asks for a page and no flow of it runs in an Atom. The one file an Atom runs is not built; give main that line (the forms stay with the app flow).");
    features.host_enabled = false;
    return;
  }

  // A flow is not one to run there when a step of it shows a form (no page), or sets a task
  // on a schedule (the task would outlive the run, in a process the runs share), or when it
  // calls a flow of the file that does.
  const byName = new Map(root.childs.map(flow => [flow.name, flow]));
  const stepsOf = (node) => (node.childs || []).flatMap(child => [child, ...stepsOf(child)]);
  const unfit = new Set(root.childs.filter(flow => stepsOf(flow).some(step => step.type === 'form' || step.type === 'schedule')).map(flow => flow.name));
  const calls = (flow) => stepsOf(flow).map(step => step.definition?.call).filter(name => typeof name === 'string' && byName.has(name));
  for (let grew = true; grew;) {
    grew = false;
    for (const flow of root.childs) {
      if (!unfit.has(flow.name) && calls(flow).some(name => unfit.has(name))) { unfit.add(flow.name); grew = true; }
    }
  }
  // The atom target names the others in its doc (entries.host.flows).
  const hostFlows = root.childs.filter(flow => !unfit.has(flow.name)).map(flow => flow.name);
  if (apiContext) apiContext.hostFlows = hostFlows;
  // ... and the build says them.
  features.host_flows = hostFlows;
  return hostFlows;
}

export async function initFeaturesFromNodes({ childs, features }) {

  for await (const child of childs) {

    if (child.type === 'form' && !Reflect.has(features, 'form')) features.form = true;

    await initFeaturesFromNodes({ childs: child.childs, features });
  }
}

export async function initEntryFiles({ root, features }) {

  for await (const flow of root.childs) {

    let fileName;

    if (flow.name === 'main') fileName = `index.js`;
    else if (flow.name === 'cli') fileName = `cli.js`;
    else if (flow.name === 'app') fileName = `app.js`;
    else if (flow.name === 'api') fileName = `api.js`;
    else continue;

    // main has two entries: index.js is the library of the package, which also gives the
    // other flows by name (engine.flow(name), fnetai/cli#146); main.js is main alone, and is
    // what the page and the command line program import.
    features[`${flow.name}_default_entry_file`] = flow.name === 'main' ? 'main.js' : fileName;

    flow.entryFile = fileName;
  }
}

/**
 * The flows that are tools of the MCP server of the project: every flow that says `tool:`.
 *
 *   tool: true                       the flow is a tool, named after it
 *   tool: Adds a task to the list.   ... and this is what it does
 *   tool:                            ... or all that can be said of it:
 *     name: add_task                 its name (the name of the flow when not given)
 *     title: Add a task              a name for people
 *     description: Adds a task ...   what it does, for the one who chooses the tool
 *     input: { type: object, ... }   what it takes (JSON schema; from params when not given)
 *     output: { type: object, ... }  what it gives (JSON schema); the result is then also
 *                                    given as structured content
 *     annotations: { readOnlyHint: true }   hints for the client, as MCP names them
 *
 * A flow that is a tool gets an entry of its own (src/default/tool_<flow>.js) that runs it
 * with the arguments of the call as its params. When any flow is a tool, the MCP mode of the
 * command line program is switched on, as play lists switch the player on; `cli.mcp:
 * false` in the project file keeps it off. When no flow is a tool, the server has one tool,
 * the project, as it always had.
 * @param {Object} root - The tree of the flows.
 * @param {Object} features - The features of the project file.
 */
export function initTools({ root, features }) {
  const KEYS = ['name', 'title', 'description', 'input', 'output', 'annotations'];
  const tools = [];

  for (const flow of root.childs) {
    const said = flow.definition?.tool;
    if (said === undefined || said === null || said === false) continue;

    let tool;
    if (said === true) tool = {};
    else if (typeof said === 'string') tool = { description: said };
    else if (typeof said === 'object' && !Array.isArray(said)) tool = { ...said };
    else {
      warn(`flow '${flow.name}' has tool: ${JSON.stringify(said)}, which is not read. tool: is true, what the tool does, or a map of ${KEYS.join(', ')}.`);
      continue;
    }

    const unknown = Object.keys(tool).filter(key => !KEYS.includes(key));
    if (unknown.length) {
      const near = unknown.map(key => closestName(key, KEYS)).filter(Boolean);
      warn(`the tool of flow '${flow.name}' has ${unknown.map(key => `'${key}'`).join(', ')}, which is not read; a tool has ${KEYS.join(', ')}.${near.length ? ` Did you mean ${near.map(key => `'${key}'`).join(', ')}?` : ''}`);
    }

    const name = tool.name === undefined ? flow.name : String(tool.name);
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(name)) {
      warn(`the tool of flow '${flow.name}' is named '${name}'. A tool name of MCP is letters, digits, '_', '-' and '.', at most 128; some clients do not take other names.`);
    }
    const same = tools.find(other => other.name === name);
    if (same) {
      throw new Error(`Flows '${same.flow}' and '${flow.name}' are both the tool '${name}'; give one of them another name (tool: name: ...).`);
    }

    for (const key of ['input', 'output']) {
      const schema = tool[key];
      if (schema === undefined) continue;
      if (schema === null || typeof schema !== 'object' || Array.isArray(schema) || schema.type !== 'object') {
        throw new Error(`The ${key} of the tool of flow '${flow.name}' must be a JSON schema of an object (type: object), as MCP takes it.`);
      }
    }
    if (tool.annotations !== undefined && (tool.annotations === null || typeof tool.annotations !== 'object' || Array.isArray(tool.annotations))) {
      throw new Error(`The annotations of the tool of flow '${flow.name}' must be a map, such as readOnlyHint: true.`);
    }

    // A tool runs in the program, without a page: a form step has nowhere to show.
    const forms = [];
    const findForms = (node) => { for (const child of node.childs || []) { if (child.type === 'form') forms.push(stepPath(child)); findForms(child); } };
    findForms(flow);
    // A question inside parallel: the tool runs the flow again for each answer, and the other
    // branches go on each time.
    const parallelQuestions = [];
    const findParallelQuestions = (node, inParallel) => {
      for (const child of node.childs || []) {
        const asks = child.type === 'call' && typeof child.definition?.call === 'string' && /^npm:@fnet\/prompt(@[^/]+)?$/.test(child.definition.call);
        if (asks && inParallel) parallelQuestions.push(stepPath(child));
        findParallelQuestions(child, inParallel || child.type === 'parallel');
      }
    };
    findParallelQuestions(flow, false);
    if (parallelQuestions.length) {
      warn(`flow '${flow.name}' is a tool and asks inside parallel (${parallelQuestions.map(name => `'${name}'`).join(', ')}). A tool runs its flow again with each answer, and the other branches of the parallel run again each time.`);
    }
    if (forms.length) {
      warn(`flow '${flow.name}' is a tool and has a form step (${forms.map(form => `'${form}'`).join(', ')}). A tool runs in the program, without a page, so a call fails when it reaches the form.`);
    }

    flow.tool = {
      flow: flow.name,
      // The flow the command line program runs: with cli/index.js of the project, its
      // calls go through it, as the program's own runs do.
      entry: flow.name === 'cli' || (flow.name === 'main' && !root.childs.some(other => other.name === 'cli')),
      name,
      title: tool.title === undefined ? undefined : String(tool.title),
      description: tool.description === undefined ? '' : String(tool.description),
      input: tool.input || inputOfParams(flow.definition.params),
      output: tool.output,
      annotations: tool.annotations,
      entryFile: `tool_${flow.codeKey}.js`,
      module: `Tool_${tools.length}`,
    };
    // What tools/list gives for it, as MCP names it.
    flow.tool.definition = {
      name: flow.tool.name,
      title: flow.tool.title,
      description: flow.tool.description,
      inputSchema: flow.tool.input,
      outputSchema: flow.tool.output,
      annotations: flow.tool.annotations,
    };
    tools.push(flow.tool);
  }

  features.mcp_tools = tools;
  if (tools.length === 0) return;

  const project = features.cli?.mcp?.tool;
  if (project !== undefined && project !== null) {
    warn(`the project file names the one tool of the project (cli.mcp.tool), and ${tools.length > 1 ? 'flows say' : 'a flow says'} tool:, so the server lists the flows (${tools.map(tool => tool.name).join(', ')}) and not that tool. Say tool: on the flow it runs instead.`);
  }

  const cli = features.cli;
  if (cli === false || cli?.enabled === false) {
    warn(`${tools.map(tool => `'${tool.flow}'`).join(', ')} ${tools.length > 1 ? 'are tools' : 'is a tool'} of an MCP server, and the project has no command line program (features: cli is off), which is the server; nothing serves ${tools.length > 1 ? 'them' : 'it'}.`);
    return;
  }
  const mcp = cli?.mcp;
  if (mcp === false || mcp?.enabled === false) return;

  features.cli = cli !== null && typeof cli === 'object' ? cli : { enabled: true };
  features.cli.mcp = { ...(mcp !== null && typeof mcp === 'object' ? mcp : {}), enabled: true };
}

/**
 * The flows that are resources of the MCP server: `resource:` on a flow (fnetai/cli#119).
 *
 *   resource: cafe://menu                  the URI
 *   resource:
 *     uri: cafe://orders/{id}              a URI template: each variable is a param of the flow
 *     name: order                          the name in the list (default: the name of the flow)
 *     title: An order
 *     description: The state of an order.
 *     mimeType: application/json           of what the flow returns, when it is not JSON or text
 *     annotations: { audience: [user] }    as MCP names them
 *
 * A client that reads the resource runs the flow, with the variables of the URI as its params,
 * and what the flow returns is the content. A flow that is a resource gets the entry a tool
 * gets (the same file when it is both). A resource switches the MCP mode on, as a tool does.
 * @param {Object} root - The tree of the flows.
 * @param {Object} features - The features of the project file.
 */
export function initResources({ root, features }) {
  const KEYS = ['uri', 'name', 'title', 'description', 'mimeType', 'annotations', 'complete', 'list', 'updates'];
  const resources = [];

  for (const flow of root.childs) {
    const said = flow.definition?.resource;
    if (said === undefined || said === null || said === false) continue;

    let resource;
    if (typeof said === 'string') resource = { uri: said };
    else if (typeof said === 'object' && !Array.isArray(said)) resource = { ...said };
    else {
      warn(`flow '${flow.name}' has resource: ${JSON.stringify(said)}, which is not read. resource: is the URI of the resource, or a map of ${KEYS.join(', ')}.`);
      continue;
    }

    const unknown = Object.keys(resource).filter(key => !KEYS.includes(key));
    if (unknown.length) {
      const near = unknown.map(key => closestName(key, KEYS)).filter(Boolean);
      warn(`the resource of flow '${flow.name}' has ${unknown.map(key => `'${key}'`).join(', ')}, which is not read; a resource has ${KEYS.join(', ')}.${near.length ? ` Did you mean ${near.map(key => `'${key}'`).join(', ')}?` : ''}`);
    }

    let uri = typeof resource.uri === 'string' ? resource.uri.trim() : '';
    if (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(uri)) {
      throw new Error(`The resource of flow '${flow.name}' needs a URI with a scheme, such as resource: cafe://menu or resource: { uri: file:///report.md }.`);
    }
    // The variables of a URI template (RFC 6570), as the SDK reads them: {id}, {+path},
    // {?q,lang}, {ids*} (a list).
    const variables = [...uri.matchAll(/\{([^}]*)\}/g)]
      .flatMap(match => match[1].replace(/^[+#./?&]/, '').split(','))
      .map(name => name.replace(/[*]$/, '').trim())
      .filter(Boolean);
    // A URI without variables is read by its form as a URL (the SDK looks a read up so): it is
    // listed in that form, or a client could never read it.
    if (variables.length === 0) {
      let canonical;
      try { canonical = new URL(uri).href; } catch { canonical = undefined; }
      if (canonical === undefined) {
        throw new Error(`The resource of flow '${flow.name}' has the URI ${uri}, which is not a URL a client can read.`);
      }
      if (canonical !== uri) {
        warn(`the resource of flow '${flow.name}' has the URI ${uri}; it is listed and read as ${canonical}, the form a URL has.`);
        uri = canonical;
      }
    }
    const same = resources.find(other => other.uri === uri);
    if (same) {
      throw new Error(`Flows '${same.flow}' and '${flow.name}' are both the resource ${uri}; give one of them another URI.`);
    }
    const name = resource.name === undefined ? flow.name : String(resource.name);
    if (resources.some(other => other.name === name)) {
      throw new Error(`Two resources are named '${name}' (flows '${resources.find(other => other.name === name).flow}' and '${flow.name}'); give one of them another name (resource: name: ...).`);
    }
    if (resource.annotations !== undefined && (resource.annotations === null || typeof resource.annotations !== 'object' || Array.isArray(resource.annotations))) {
      throw new Error(`The annotations of the resource of flow '${flow.name}' must be a map, such as audience: [user].`);
    }
    const params = inputOfParams(flow.definition.params).properties;
    const unknownVariables = variables.filter(variable => !(variable in params));
    if (unknownVariables.length) {
      warn(`the resource of flow '${flow.name}' has ${unknownVariables.map(variable => `{${variable}}`).join(', ')} in its URI, and the flow has no param of ${unknownVariables.length > 1 ? 'these names' : 'that name'}, so it does not get ${unknownVariables.length > 1 ? 'them' : 'it'}; add ${unknownVariables.length > 1 ? 'them' : 'it'} to its params (- ${unknownVariables[0]}: "").`);
    }

    const forms = [];
    const findForms = (node) => { for (const child of node.childs || []) { if (child.type === 'form') forms.push(stepPath(child)); findForms(child); } };
    findForms(flow);
    if (forms.length) {
      warn(`flow '${flow.name}' is a resource and has a form step (${forms.map(form => `'${form}'`).join(', ')}). A resource is read in the program, without a page, so a read fails when it reaches the form.`);
    }

    // What completes the variables of the template (complete: { id: [..] | <flow> }).
    const complete = readComplete({ said: resource.complete, names: variables, what: `the resource of flow '${flow.name}'`, of: 'variable' });

    // The flow that gives the resources a template holds (list: <flow>), for resources/list.
    let list;
    if (resource.list !== undefined) {
      if (typeof resource.list !== 'string' || !resource.list) warn(`the resource of flow '${flow.name}' has list: ${JSON.stringify(resource.list)}, which is not read; list is the name of a flow that gives the resources of the template.`);
      else if (variables.length === 0) warn(`the resource of flow '${flow.name}' has list:, and ${uri} has no variable: it is one resource, listed as it is; list is for a template.`);
      else list = resource.list;
    }

    // When the resource changes, for those who subscribe (updates: { every, watch }).
    let updates;
    if (resource.updates !== undefined && resource.updates !== null) {
      const said = resource.updates;
      if (typeof said !== 'object' || Array.isArray(said)) {
        warn(`the resource of flow '${flow.name}' has updates: ${JSON.stringify(said)}, which is not read; updates is a map of every (seconds) and watch (a file or a folder).`);
      } else {
        const other = Object.keys(said).filter(key => key !== 'every' && key !== 'watch');
        if (other.length) warn(`the updates of the resource of flow '${flow.name}' have ${other.map(key => `'${key}'`).join(', ')}, which is not read; updates has every and watch.`);
        // A number of seconds, from a tenth of a second to the longest a timer takes (about 24 days).
        const every = said.every === undefined ? undefined : (typeof said.every === 'number' || (typeof said.every === 'string' && said.every.trim() !== '') ? Number(said.every) : NaN);
        const fits = every >= 0.1 && every <= 2147483;
        if (said.every !== undefined && !fits) warn(`the updates of the resource of flow '${flow.name}' have every: ${JSON.stringify(said.every)}; every is a number of seconds from 0.1 to 2147483, so it is not read.`);
        let watch = said.watch === undefined ? [] : (Array.isArray(said.watch) ? said.watch : [said.watch]).filter(one => typeof one === 'string' && one);
        if (watch.length && variables.length) {
          warn(`the resource of flow '${flow.name}' watches ${watch.join(', ')}, and ${uri} is a template: a change of a file cannot say which of its resources changed, so watch is not read here (every is).`);
          watch = [];
        }
        if (fits || watch.length) updates = { ...(fits ? { every } : {}), ...(watch.length ? { watch } : {}) };
      }
    }

    flow.resource = {
      flow: flow.name,
      uri,
      template: variables.length > 0,
      variables,
      name,
      complete,
      list,
      updates,
      // The flow the command line program runs: with cli/index.js of the project, its reads
      // go through it, as the program's own runs (and the calls of its tool) do.
      entry: flow.name === 'cli' || (flow.name === 'main' && !root.childs.some(other => other.name === 'cli')),
      // The entry of a flow that is offered: the one its tool has, when it is a tool too.
      entryFile: flow.tool?.entryFile || `tool_${flow.codeKey}.js`,
      module: flow.tool?.module || `Resource_${resources.length}`,
    };
    // What resources/list (or resources/templates/list) gives for it, besides its URI and name.
    flow.resource.metadata = Object.fromEntries(Object.entries({
      title: resource.title === undefined ? undefined : String(resource.title),
      description: resource.description === undefined ? undefined : String(resource.description),
      mimeType: resource.mimeType === undefined ? undefined : String(resource.mimeType),
      annotations: resource.annotations,
    }).filter(([, value]) => value !== undefined));
    resources.push(flow.resource);
  }

  features.mcp_resources = resources;
  if (resources.length === 0) return;

  const cli = features.cli;
  if (cli === false || cli?.enabled === false) {
    warn(`${resources.map(one => `'${one.flow}'`).join(', ')} ${resources.length > 1 ? 'are resources' : 'is a resource'} of an MCP server, and the project has no command line program (features: cli is off), which is the server; nothing serves ${resources.length > 1 ? 'them' : 'it'}.`);
    return;
  }
  const mcp = cli?.mcp;
  if (mcp === false || mcp?.enabled === false) return;

  features.cli = cli !== null && typeof cli === 'object' ? cli : { enabled: true };
  features.cli.mcp = { ...(mcp !== null && typeof mcp === 'object' ? mcp : {}), enabled: true };
}

/**
 * The completions of the MCP server (completion/complete, fnetai/cli#121): for each argument of
 * a prompt and variable of a resource template that says complete:, its values, or the flow that
 * gives them. A flow that gives values gets the entry of a flow that is offered.
 * @param {Object} root - The tree of the flows.
 * @param {Object} features - The features of the project file.
 */
export function initCompleters({ root, features }) {
  const completions = { prompts: [], resources: [] };
  let completers = 0;
  const resolve = (spec, where, verb = 'is completed by') => {
    if (spec.values) return { values: spec.values };
    const flow = root.childs.find(one => one.name === spec.flow);
    if (!flow) throw new Error(`${where} ${verb} the flow '${spec.flow}', and the flows file has no flow of that name.`);
    if (!flow.completer) {
      const shared = flow.tool || flow.resource || flow.promptTemplate;
      flow.completer = {
        flow: flow.name,
        entryFile: shared?.entryFile || `tool_${flow.codeKey}.js`,
        module: shared?.module || `Completer_${completers++}`,
      };
    }
    return { module: flow.completer.module };
  };
  for (const prompt of features.mcp_prompts || []) {
    for (const [argument, spec] of Object.entries(prompt.complete || {})) {
      completions.prompts.push({ name: prompt.name, argument, ...resolve(spec, `The argument '${argument}' of the prompt '${prompt.name}'`) });
    }
  }
  for (const resource of features.mcp_resources || []) {
    if (!resource.template) continue;
    for (const [variable, spec] of Object.entries(resource.complete || {})) {
      completions.resources.push({ uri: resource.uri, variable, ...resolve(spec, `The variable '${variable}' of the resource ${resource.uri}`) });
    }
    // The flow that lists the resources of the template: an entry of its own, as a completer.
    if (resource.list) resource.listModule = resolve({ flow: resource.list }, `The resource template ${resource.uri}`, 'is listed by').module;
  }
  // What a completion may name: every prompt, and every resource (a static one gives none).
  completions.knownPrompts = (features.mcp_prompts || []).map(prompt => prompt.name);
  completions.knownResources = (features.mcp_resources || []).map(resource => resource.uri);
  features.mcp_completions = completions;
  features.mcp_completers = root.childs.filter(flow => flow.completer).map(flow => flow.completer);
  // A completing flow has nobody to answer a question or to show a form to.
  for (const flow of root.childs.filter(one => one.completer)) {
    const asking = [];
    const find = (node) => { for (const child of node.childs || []) { if (child.type === 'form' || (child.type === 'call' && typeof child.definition?.call === 'string' && /^npm:@fnet\/prompt(@[^/]+)?$/.test(child.definition.call))) asking.push(stepPath(child)); find(child); } };
    find(flow);
    if (asking.length) warn(`flow '${flow.name}' completes values (complete:) or lists resources (list:) and asks or shows a form (${asking.map(one => `'${one}'`).join(', ')}). A completion or a list has nobody to answer: the step fails (a completion gives the client an error, a list lists nothing).`);
  }
}

/**
 * What a tool changes (fnetai/cli#121): `changes:` on a flow that is a tool, the resources a
 * call of it changes. After a call that succeeds, the server tells those who subscribe to them
 * (resources/subscribe, subscriptions/listen). A template is filled from the arguments of the
 * call ({id} from id); one whose list: may have changed also says the list changed.
 *
 *   place-order:
 *     tool: Places an order.
 *     changes: [cafe://orders/{id}, cafe://menu]
 * @param {Object} root - The tree of the flows.
 * @param {Object} features - The features of the project file.
 */
export function initChanges({ root, features }) {
  const resources = features.mcp_resources || [];
  let any = false;
  for (const flow of root.childs) {
    const said = flow.definition?.changes;
    if (said === undefined || said === null) continue;
    if (!flow.tool) {
      warn(`flow '${flow.name}' has changes:, and it is not a tool; changes: says what a call of a tool changes, so it is not read here.`);
      continue;
    }
    const list = Array.isArray(said) ? said : [said];
    const changes = [];
    for (const item of list) {
      if (typeof item !== 'string' || !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(item.trim())) {
        warn(`the tool of flow '${flow.name}' has ${JSON.stringify(item)} in changes:, which is not read; an item is the URI of a resource (or of a template).`);
        continue;
      }
      const uri = item.trim();
      // Braces that do not close (or open inside one) are no URI template a call can fill.
      if (!/^[^{}]*(\{[^{}]*\}[^{}]*)*$/.test(uri)) {
        warn(`the tool of flow '${flow.name}' has ${uri} in changes:, whose braces do not close; it is not read.`);
        continue;
      }
      const variables = [...uri.matchAll(/\{([^}]*)\}/g)]
        .flatMap(match => match[1].replace(/^[+#./?&]/, '').split(','))
        .map(name => name.replace(/[*]$/, '').trim())
        .filter(Boolean);
      const resource = resources.find(one => one.uri === uri);
      if (!resource) warn(`the tool of flow '${flow.name}' changes ${uri}, which no flow serves as a resource (resource:); subscribers of it are told all the same.`);
      const params = (flow.tool.input && flow.tool.input.properties) || inputOfParams(flow.definition.params).properties;
      const unknown = variables.filter(name => !(name in params));
      if (unknown.length) warn(`the tool of flow '${flow.name}' changes ${uri}, and ${unknown.map(name => `{${name}}`).join(', ')} ${unknown.length > 1 ? 'are not params' : 'is not a param'} of the tool, so a call cannot fill ${unknown.length > 1 ? 'them' : 'it'}.`);
      changes.push({ uri, variables, lists: !!resource?.list });
    }
    if (changes.length) {
      flow.tool.changes = changes;
      any = true;
    }
  }
  // The server declares that it takes subscriptions only when something tells of changes: a
  // tool that says changes:, or a resource that says updates:.
  features.mcp_updates = resources.some(resource => resource.updates);
  features.mcp_subscriptions = any || features.mcp_updates;
}

/**
 * The flows that are prompts of the MCP server: `prompt-template:` on a flow (fnetai/cli#119).
 * The key is not `prompt:`, which is the step that asks a question.
 *
 *   prompt-template: Reviews a piece of code.      what the prompt is for (its description)
 *   prompt-template:
 *     name: review                                 its name (default: the name of the flow)
 *     title: Code review
 *     description: Reviews a piece of code.
 *     arguments: { code: The code to review }      what each argument is
 *
 * The arguments are the params of the flow, as texts (MCP gives a prompt texts); a param
 * without a default is required. Getting the prompt runs the flow, and what it returns is the
 * messages: a text is one message of the user, a list is the messages ({ role, text }), and
 * { description, messages } is given as it is. A prompt-template switches the MCP mode on.
 * @param {Object} root - The tree of the flows.
 * @param {Object} features - The features of the project file.
 */
export function initPromptTemplates({ root, features }) {
  const KEYS = ['name', 'title', 'description', 'arguments'];
  const prompts = [];

  for (const flow of root.childs) {
    const said = flow.definition?.['prompt-template'];
    if (said === undefined || said === null || said === false) continue;

    let prompt;
    if (said === true) prompt = {};
    else if (typeof said === 'string') prompt = { description: said };
    else if (typeof said === 'object' && !Array.isArray(said)) prompt = { ...said };
    else {
      warn(`flow '${flow.name}' has prompt-template: ${JSON.stringify(said)}, which is not read. prompt-template: is true, what the prompt is for, or a map of ${KEYS.join(', ')}.`);
      continue;
    }

    const unknown = Object.keys(prompt).filter(key => !KEYS.includes(key));
    if (unknown.length) {
      const near = unknown.map(key => closestName(key, KEYS)).filter(Boolean);
      warn(`the prompt-template of flow '${flow.name}' has ${unknown.map(key => `'${key}'`).join(', ')}, which is not read; a prompt-template has ${KEYS.join(', ')}.${near.length ? ` Did you mean ${near.map(key => `'${key}'`).join(', ')}?` : ''}`);
    }

    const name = prompt.name === undefined ? flow.name : String(prompt.name);
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(name)) {
      warn(`the prompt-template of flow '${flow.name}' is named '${name}'. A prompt name of MCP is letters, digits, '_', '-' and '.', at most 128; some clients do not take other names.`);
    }
    const same = prompts.find(other => other.name === name);
    if (same) {
      throw new Error(`Flows '${same.flow}' and '${flow.name}' are both the prompt '${name}'; give one of them another name (prompt-template: name: ...).`);
    }

    const args = prompt.arguments;
    if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
      throw new Error(`The arguments of the prompt-template of flow '${flow.name}' must be a map of a param to what it is, such as code: The code to review.`);
    }
    // An argument is what it is (a text), or { description, complete }.
    const described = {};
    const completing = {};
    for (const [key, value] of Object.entries(args || {})) {
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        if (value.description !== undefined) described[key] = value.description;
        if (value.complete !== undefined) completing[key] = value.complete;
        const other = Object.keys(value).filter(one => one !== 'description' && one !== 'complete');
        if (other.length) warn(`the argument '${key}' of the prompt-template of flow '${flow.name}' has ${other.map(one => `'${one}'`).join(', ')}, which is not read; an argument has description and complete.`);
      }
      else described[key] = value;
    }
    // The arguments: the params of the flow, as texts.
    const params = inputOfParams(flow.definition.params);
    const extra = Object.keys(args || {}).filter(key => !(key in params.properties));
    if (extra.length) {
      warn(`the prompt-template of flow '${flow.name}' describes ${extra.map(key => `'${key}'`).join(', ')}, which ${extra.length > 1 ? 'are not params' : 'is not a param'} of the flow; a prompt has the params of its flow as its arguments.`);
    }
    const properties = Object.fromEntries(Object.keys(params.properties).map(key => [key, {
      type: 'string',
      ...(described?.[key] !== undefined ? { description: String(described[key]) } : {}),
    }]));
    const argumentsSchema = Object.keys(properties).length
      ? { type: 'object', properties, ...(params.required ? { required: params.required } : {}) }
      : undefined;
    // The kind of value a param with a default is: an argument (a text) given for it is read
    // as that kind ("5" for a number, "false" for a boolean), as the flow expects it.
    const kinds = Object.fromEntries(Object.entries(params.properties)
      .filter(([, property]) => ['number', 'boolean', 'array', 'object'].includes(property.type))
      .map(([key, property]) => [key, property.type]));

    const forms = [];
    const findForms = (node) => { for (const child of node.childs || []) { if (child.type === 'form') forms.push(stepPath(child)); findForms(child); } };
    findForms(flow);
    if (forms.length) {
      warn(`flow '${flow.name}' is a prompt-template and has a form step (${forms.map(form => `'${form}'`).join(', ')}). A prompt is got in the program, without a page, so getting it fails when it reaches the form.`);
    }

    const complete = readComplete({ said: Object.keys(completing).length ? completing : undefined, names: Object.keys(params.properties), what: `the prompt-template of flow '${flow.name}'`, of: 'argument' });

    const shared = flow.tool || flow.resource;
    flow.promptTemplate = {
      flow: flow.name,
      name,
      complete,
      title: prompt.title === undefined ? undefined : String(prompt.title),
      description: prompt.description === undefined ? undefined : String(prompt.description),
      arguments: argumentsSchema,
      kinds,
      // The flow the command line program runs: with cli/index.js of the project, it goes
      // through it, as the program's own runs do.
      entry: flow.name === 'cli' || (flow.name === 'main' && !root.childs.some(other => other.name === 'cli')),
      // The entry of a flow that is offered: the one its tool or resource has, when it is one.
      entryFile: shared?.entryFile || `tool_${flow.codeKey}.js`,
      module: shared?.module || `Prompt_${prompts.length}`,
    };
    prompts.push(flow.promptTemplate);
  }

  features.mcp_prompts = prompts;
  if (prompts.length === 0) return;

  const cli = features.cli;
  if (cli === false || cli?.enabled === false) {
    warn(`${prompts.map(one => `'${one.flow}'`).join(', ')} ${prompts.length > 1 ? 'are prompts' : 'is a prompt'} of an MCP server, and the project has no command line program (features: cli is off), which is the server; nothing serves ${prompts.length > 1 ? 'them' : 'it'}.`);
    return;
  }
  const mcp = cli?.mcp;
  if (mcp === false || mcp?.enabled === false) return;

  features.cli = cli !== null && typeof cli === 'object' ? cli : { enabled: true };
  features.cli.mcp = { ...(mcp !== null && typeof mcp === 'object' ? mcp : {}), enabled: true };
}

/**
 * The resources need the SDK v2 (the bun runtime); a server built with the SDK v1 lists none.
 * @param {Object} features - The features of the project, after initFeatures.
 */
export function checkResourceRuntime({ features, runtime }) {
  if (features.cli?.mcp?.enabled !== true || features.cli.mcp.sdk === 2) return;
  const why = runtime === 'bun' ? 'cli.mcp.sdk: 1' : 'the node runtime';
  const resources = features.mcp_resources || [];
  if (resources.length) {
    warn(`${resources.map(one => `'${one.flow}'`).join(', ')} ${resources.length > 1 ? 'are resources' : 'is a resource'} of the MCP server, which is built with the SDK v1 (${why}); it lists no resources. The bun runtime builds it with the SDK v2.`);
  }
  warnProjectResourcesOnSdk1({ features, runtime });
  const changing = (features.mcp_tools || []).filter(tool => tool.changes?.length);
  if (changing.length) {
    warn(`${changing.map(one => `'${one.flow}'`).join(', ')} ${changing.length > 1 ? 'say' : 'says'} changes:, and the MCP server is built with the SDK v1 (${why}); it takes no subscriptions and tells of no changes. The bun runtime builds it with the SDK v2.`);
  }
  const prompts = features.mcp_prompts || [];
  if (prompts.length) {
    warn(`${prompts.map(one => `'${one.flow}'`).join(', ')} ${prompts.length > 1 ? 'are prompts' : 'is a prompt'} of the MCP server, which is built with the SDK v1 (${why}); it lists no prompts. The bun runtime builds it with the SDK v2.`);
  }
}

/**
 * Compiles the input and output schemas of the tools as the SDK v2 compiles them when the
 * server starts, so that a schema it cannot compile stops the build with the name of its
 * tool, instead of every request of the server failing (the SDK v1 listed any schema as it
 * was written, and it is not checked for it). The engine is the one the SDK chooses: no
 * $schema or 2020-12, Ajv2020; 2019-09, Ajv2019; draft-07 or draft-06, Ajv; any other
 * dialect is refused.
 * @param {Object} features - The features of the project, after initFeatures.
 */
export function checkToolSchemas({ features }) {
  if (features.cli?.mcp?.enabled !== true || features.cli.mcp.sdk !== 2) return;
  const engines = {};
  const engineOf = (schema) => {
    const dialect = typeof schema.$schema === 'string' ? schema.$schema.replace(/#$/, '') : undefined;
    if (!dialect || /2020-12/.test(dialect)) return engines.v2020 ||= new Ajv2020({ strict: false, validateSchema: false, allErrors: true });
    if (/2019-09/.test(dialect)) return engines.v2019 ||= new Ajv2019({ strict: false, validateSchema: false, allErrors: true });
    if (/draft-0[67]/.test(dialect)) {
      if (!engines.v7) { engines.v7 = new Ajv({ strict: false, validateFormats: true, validateSchema: false, allErrors: true, logger: false }); addFormats(engines.v7); }
      return engines.v7;
    }
    throw new Error(`its $schema is ${schema.$schema}, a dialect the MCP SDK does not take (2020-12, 2019-09, draft-07 or draft-06)`);
  };
  for (const tool of features.mcp_tools || []) {
    for (const [key, schema] of [['input', tool.input], ['output', tool.output]]) {
      if (!schema) continue;
      try {
        engineOf(schema).compile(schema);
      }
      catch (error) {
        throw new Error(`The ${key} schema of the tool '${tool.name}' (flow '${tool.flow}') cannot be compiled, so its MCP server could not start: ${error.message}`);
      }
    }
  }
}

/**
 * The flows that are skills of the A2A agent of the project: every flow that says `skill:`.
 *
 *   skill: true                       the flow is a skill, named after it
 *   skill: Takes an order.            ... and this is what it does
 *   skill:                            ... or all that can be said of it:
 *     id: order                       its id (the name of the flow when not given)
 *     name: Order a drink             a name for people (the id when not given)
 *     description: Takes an order ... what it does
 *     tags: [coffee, order]           words it is found by
 *     examples: [A latte, please]     what one may ask it
 *     inputModes: [application/json]  what it takes (the agent's when not given)
 *     outputModes: [application/json] what it gives
 *     steps: false                    its task shows no step as it works (each step the
 *                                     flow starts is its status, working, when not said)
 *
 * A flow that says `agent:` is the front desk of the agent: every message that names no skill
 * goes to it, and it routes it (a step that calls a skill, or any flow), answers it itself, or
 * asks. At most one flow says it; it is not a skill (it is not on the card), unless it says
 * skill: too.
 *
 *   agent: true                       the flow is the front desk
 *   agent: Takes orders and brews.    ... and this is what the agent does (the description
 *                                     of the card, when the project file gives none)
 *   agent:
 *     description: Takes orders ...   the same
 *     steps: false                    its task shows no step as it works
 *
 * A flow that is a skill (or the front desk) gets the entry of a flow that is offered (the one
 * a tool gets, the same file when it is both). When any flow is a skill, the A2A mode of the command line
 * program is switched on (`cli.a2a: false` keeps it off); it needs the bun runtime.
 * @param {Object} root - The tree of the flows.
 * @param {Object} features - The features of the project file.
 * @param {string} runtime - The runtime of the project.
 */
export function initSkills({ root, features, runtime }) {
  const KEYS = ['id', 'name', 'description', 'tags', 'examples', 'inputModes', 'outputModes', 'steps'];
  const skills = [];
  const texts = (value, what, flow) => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
      throw new Error(`The ${what} of the skill of flow '${flow.name}' must be a list of texts.`);
    }
    return value;
  };

  for (const flow of root.childs) {
    const said = flow.definition?.skill;
    if (said === undefined || said === null || said === false) continue;

    let skill;
    if (said === true) skill = {};
    else if (typeof said === 'string') skill = { description: said };
    else if (typeof said === 'object' && !Array.isArray(said)) skill = { ...said };
    else {
      warn(`flow '${flow.name}' has skill: ${JSON.stringify(said)}, which is not read. skill: is true, what the skill does, or a map of ${KEYS.join(', ')}.`);
      continue;
    }

    const unknown = Object.keys(skill).filter(key => !KEYS.includes(key));
    if (unknown.length) {
      const near = unknown.map(key => closestName(key, KEYS)).filter(Boolean);
      warn(`the skill of flow '${flow.name}' has ${unknown.map(key => `'${key}'`).join(', ')}, which is not read; a skill has ${KEYS.join(', ')}.${near.length ? ` Did you mean ${near.map(key => `'${key}'`).join(', ')}?` : ''}`);
    }

    if (skill.steps !== undefined && typeof skill.steps !== 'boolean') {
      throw new Error(`The steps of the skill of flow '${flow.name}' is true or false (false: its task shows no step as it works), not ${JSON.stringify(skill.steps)}.`);
    }

    const id = skill.id === undefined ? flow.name : String(skill.id);
    const same = skills.find(other => other.id === id);
    if (same) throw new Error(`Flows '${same.flow}' and '${flow.name}' are both the skill '${id}'; give one of them another id (skill: id: ...).`);

    flow.skill = {
      flow: flow.name,
      id,
      // The entry of a flow that is offered: the one its tool has, when it is a tool too.
      entryFile: flow.tool?.entryFile || `tool_${flow.codeKey}.js`,
      module: flow.tool?.module || `Skill_${skills.length}`,
      entry: flow.name === 'cli' || (flow.name === 'main' && !root.childs.some(other => other.name === 'cli')),
      // Each step the flow starts is the status of its task (working), unless it says steps: false.
      steps: skill.steps !== false,
      // What the agent card says of it, as A2A names it.
      card: {
        id,
        name: skill.name === undefined ? id : String(skill.name),
        description: skill.description === undefined ? '' : String(skill.description),
        tags: texts(skill.tags, 'tags', flow),
        examples: texts(skill.examples, 'examples', flow),
        inputModes: texts(skill.inputModes, 'inputModes', flow),
        outputModes: texts(skill.outputModes, 'outputModes', flow),
      },
    };
    skills.push(flow.skill);
  }

  // The front desk of the agent: the flow that says agent:.
  const AGENT_KEYS = ['description', 'steps'];
  let desk = null;
  for (const flow of root.childs) {
    const said = flow.definition?.agent;
    if (said === undefined || said === null || said === false) continue;
    let agent;
    if (said === true) agent = {};
    else if (typeof said === 'string') agent = { description: said };
    else if (typeof said === 'object' && !Array.isArray(said)) agent = { ...said };
    else {
      warn(`flow '${flow.name}' has agent: ${JSON.stringify(said)}, which is not read. agent: is true, what the agent does, or a map of ${AGENT_KEYS.join(', ')}.`);
      continue;
    }
    if (desk) throw new Error(`Flows '${desk.flow}' and '${flow.name}' both say agent:; an agent has one front desk (the flow every message that names no skill goes to).`);
    const unknown = Object.keys(agent).filter(key => !AGENT_KEYS.includes(key));
    if (unknown.length) {
      const near = unknown.map(key => closestName(key, AGENT_KEYS)).filter(Boolean);
      warn(`the agent: of flow '${flow.name}' has ${unknown.map(key => `'${key}'`).join(', ')}, which is not read; agent: has ${AGENT_KEYS.join(', ')}.${near.length ? ` Did you mean ${near.map(key => `'${key}'`).join(', ')}?` : ''}`);
    }
    if (agent.steps !== undefined && typeof agent.steps !== 'boolean') {
      throw new Error(`The steps of the agent: of flow '${flow.name}' is true or false (false: its task shows no step as it works), not ${JSON.stringify(agent.steps)}.`);
    }
    desk = {
      flow: flow.name,
      // The entry of a flow that is offered: the one its tool or skill has, when it is one.
      entryFile: flow.tool?.entryFile || flow.skill?.entryFile || `tool_${flow.codeKey}.js`,
      module: flow.tool?.module || flow.skill?.module || 'Agent_0',
      entry: flow.name === 'cli' || (flow.name === 'main' && !root.childs.some(other => other.name === 'cli')),
      steps: agent.steps !== false,
      description: agent.description === undefined ? undefined : String(agent.description),
    };
    flow.agentDesk = desk;
  }

  features.a2a_skills = skills;
  features.a2a_agent = desk;
  // The flows that show no step of their own (steps: false), also when the desk calls them.
  features.a2a_quiet_flows = [...skills.filter(skill => !skill.steps).map(skill => skill.flow), ...(desk && !desk.steps ? [desk.flow] : [])];
  // The entries the command line program imports: each offered flow once, a tool, a skill or
  // the front desk.
  const offered = [...(features.mcp_tools || []), ...(features.mcp_resources || []), ...(features.mcp_prompts || []), ...(features.mcp_completers || []), ...skills, ...(desk ? [desk] : [])];
  features.offered_entries = offered.filter((one, index) => offered.findIndex(other => other.module === one.module) === index).map(one => ({ module: one.module, entryFile: one.entryFile }));
  if (skills.length === 0 && !desk) return;
  // Who the warnings below name: the skills, and the front desk.
  const named = [...skills, ...(desk && !skills.some(skill => skill.flow === desk.flow) ? [desk] : [])];
  const who = named.length === skills.length
    ? `${skills.map(skill => `'${skill.flow}'`).join(', ')} ${skills.length > 1 ? 'are skills' : 'is a skill'} of an A2A agent`
    : `${named.map(one => `'${one.flow}'`).join(', ')} ${named.length > 1 ? 'are flows' : 'is a flow'} of an A2A agent (skill:, agent:)`;

  const cli = features.cli;
  const a2a = cli?.a2a;
  if (a2a === false || a2a?.enabled === false) return;
  if (cli === false || cli?.enabled === false) {
    warn(`${who}, and the project has no command line program (features: cli is off), which is the agent; nothing serves ${named.length > 1 ? 'them' : 'it'}.`);
    return;
  }
  if (runtime !== 'bun') {
    warn(`${who}, which needs the bun runtime; this project runs on ${runtime || 'node'}, so no agent is built.`);
    // Not even when the project file switches it on: the agent is served by Bun.serve.
    if (a2a !== null && typeof a2a === 'object') a2a.enabled = false;
    return;
  }
  features.cli = cli !== null && typeof cli === 'object' ? cli : { enabled: true };
  features.cli.a2a = { ...(a2a !== null && typeof a2a === 'object' ? a2a : {}), enabled: true };
}
