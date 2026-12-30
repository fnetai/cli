import fs from 'node:fs';
import path from 'node:path';
import fnetYaml from '@fnet/yaml';
import { warn } from '../../common/report.js';
import { warnProjectResourcesOnSdk1 } from '../../api/project-resources/index.js';
export { checkToolSchemas } from '../../common/tool-schemas.js';

/**
 * The empty stub file that a JS/Bun build creates when a step calls a `src/<name>.js` function
 * that does not yet exist on disk.
 */
export const EMPTY_FUNCTION = 'export default async (input)=>{\n}';

/**
 * JS/Bun `src/<name>.js` conflict hook passed to `FlowFrontend.compile()`.
 * When both `src/<name>.js` and `src/<name>.yaml` exist, the JS function wins (and warns if
 * the JS file is still the auto-generated `EMPTY_FUNCTION` stub next to an enabled flow file).
 */
export async function checkJsSrcConflict({ name, projectSrcDir, file, shown, tags, isFlowOf }) {
  const jsFile = path.resolve(projectSrcDir, `${name}.js`);
  if (!fs.existsSync(jsFile)) return false;

  if (fs.readFileSync(jsFile, 'utf8').trim() === EMPTY_FUNCTION.trim()) {
    let beside;
    try { beside = (await fnetYaml({ file, tags })).parsed; } catch { /* not ours to read */ }
    if (isFlowOf(beside) && beside.enabled !== false) {
      warn(
        `call: ${name} runs src/${name}.js, the empty function a build created, and not the flow in ${shown}. ` +
        `Delete src/${name}.js to run the flow.`
      );
    }
  }
  return true;
}

/**
 * Assign JS/Bun entry filenames (`index.js`, `main.js`, `cli.js`, `app.js`, `api.js`) for
 * standard entry flows.
 */
export function initEntryFiles({ root, features }) {
  for (const flow of root.childs) {
    let fileName;

    if (flow.name === 'main') fileName = 'index.js';
    else if (flow.name === 'cli') fileName = 'cli.js';
    else if (flow.name === 'app') fileName = 'app.js';
    else if (flow.name === 'api') fileName = 'api.js';
    else continue;

    // main has two entries: index.js is the library of the package, which also gives the
    // other flows by name (engine.flow(name), fnetai/cli#146); main.js is main alone, and is
    // what the page and the command line program import.
    features[`${flow.name}_default_entry_file`] = flow.name === 'main' ? 'main.js' : fileName;

    flow.entryFile = fileName;
  }
}

function insertKeys(obj, afterKey, extra) {
  const entries = Object.entries(obj);
  for (const k of Object.keys(obj)) delete obj[k];
  let inserted = false;
  for (const [k, v] of entries) {
    obj[k] = v;
    if (k === afterKey) {
      Object.assign(obj, extra);
      inserted = true;
    }
  }
  if (!inserted) Object.assign(obj, extra);
}

/**
 * Attach JS/Bun entry filenames (`tool_<codeKey>.js`), ES module import identifiers
 * (`Tool_N`, `Resource_N`, `Prompt_N`, `Completer_N`, `Skill_N`, `Agent_0`), and
 * `features.offered_entries` onto the runtime-independent trigger metadata discovered by
 * `FlowFrontend`.
 */
export function assignJsTriggerEntries({ root, features }) {
  const byName = new Map(root.childs.map((flow) => [flow.name, flow]));

  const tools = features.mcp_tools || [];
  tools.forEach((tool, idx) => {
    const flow = byName.get(tool.flow);
    if (!flow) return;
    insertKeys(tool, 'annotations', {
      entryFile: `tool_${flow.codeKey}.js`,
      module: `Tool_${idx}`,
    });
  });

  const resources = features.mcp_resources || [];
  resources.forEach((resource, idx) => {
    const flow = byName.get(resource.flow);
    if (!flow) return;
    insertKeys(resource, 'entry', {
      entryFile: flow.tool?.entryFile || `tool_${flow.codeKey}.js`,
      module: flow.tool?.module || `Resource_${idx}`,
    });
  });

  const prompts = features.mcp_prompts || [];
  prompts.forEach((prompt, idx) => {
    const flow = byName.get(prompt.flow);
    if (!flow) return;
    const shared = flow.tool || flow.resource;
    prompt.entryFile = shared?.entryFile || `tool_${flow.codeKey}.js`;
    prompt.module = shared?.module || `Prompt_${idx}`;
  });

  // Assign Completer_N identifiers in exact encounter order (prompt completions, then
  // resource template completions and list flows).
  let completerIdx = 0;
  const ensureCompleterEntry = (flowName) => {
    const flow = byName.get(flowName);
    if (!flow?.completer) return undefined;
    if (!flow.completer.module) {
      const shared = flow.tool || flow.resource || flow.promptTemplate;
      flow.completer.entryFile = shared?.entryFile || `tool_${flow.codeKey}.js`;
      flow.completer.module = shared?.module || `Completer_${completerIdx++}`;
    }
    return flow.completer.module;
  };

  const completions = features.mcp_completions;
  if (completions) {
    for (const item of completions.prompts || []) {
      if (item.flow) {
        item.module = ensureCompleterEntry(item.flow);
        delete item.flow;
      }
    }
  }
  // Interleave per resource (its complete: flows, then its list: flow) to match base numbering.
  for (const resource of resources) {
    if (!resource.template) continue;
    for (const item of completions?.resources || []) {
      if (item.uri === resource.uri && item.flow) {
        item.module = ensureCompleterEntry(item.flow);
        delete item.flow;
      }
    }
    if (resource.list) {
      resource.listModule = ensureCompleterEntry(resource.list);
    }
  }

  const skills = features.a2a_skills || [];
  skills.forEach((skill, idx) => {
    const flow = byName.get(skill.flow);
    if (!flow) return;
    insertKeys(skill, 'id', {
      entryFile: flow.tool?.entryFile || `tool_${flow.codeKey}.js`,
      module: flow.tool?.module || `Skill_${idx}`,
    });
  });

  const desk = features.a2a_agent;
  if (desk) {
    const flow = byName.get(desk.flow);
    if (flow) {
      insertKeys(desk, 'flow', {
        entryFile: flow.tool?.entryFile || flow.skill?.entryFile || `tool_${flow.codeKey}.js`,
        module: flow.tool?.module || flow.skill?.module || 'Agent_0',
      });
    }
  }

  const offered = [
    ...tools,
    ...resources,
    ...prompts,
    ...(features.mcp_completers || []),
    ...skills,
    ...(desk ? [desk] : []),
  ];
  features.offered_entries = offered
    .filter((one, index) => offered.findIndex((other) => other.module === one.module) === index)
    .map((one) => ({ module: one.module, entryFile: one.entryFile }));
}

/**
 * Assign JS/Bun entry filenames (`api_<codeKey>.js` or reusing `main.js` / trigger entry)
 * and ES module import identifiers (`Api_N`) for flows exposed to the page via `call: api:<flow>`
 * or `features.cli.app.flows` (#640 Commit 3).
 */
export function assignAppApiEntries({ root, features, appSplit }) {
  if (appSplit?.enabled !== true) return;
  const byName = new Map(root.childs.map((flow) => [flow.name, flow]));
  const apiFlows = [];
  const emittedEntries = new Set(
    (features.offered_entries || []).map((one) => one.entryFile)
  );
  if (byName.has('main')) emittedEntries.add('main.js');

  appSplit.apiFlows.forEach((name, idx) => {
    const flow = byName.get(name);
    if (!flow) return;
    const shared = flow.tool || flow.resource || flow.promptTemplate || flow.completer || flow.skill || flow.agentDesk;
    const entryFile = name === 'main'
      ? 'main.js'
      : (shared?.entryFile || `api_${flow.codeKey}.js`);
    const needsEmit = !emittedEntries.has(entryFile);
    if (needsEmit) {
      flow.apiEntry = { entryFile };
      emittedEntries.add(entryFile);
    }
    apiFlows.push({
      name,
      module: `Api_${idx}`,
      entryFile,
      extended: false,
    });
  });

  features.app_api_flows = apiFlows;

  // Enable call-api.js generation only when at least one page-side step uses `call: api:`.
  const hasApiCall = Object.values(root.context?.index || {}).some(
    (node) => node.type === 'call' && node.context?.isApiCall === true
  );
  if (hasApiCall) {
    features.call_api_enabled = true;
  }
}

/**
 * Enable A2A agent mode on the Bun CLI.
 */
export function initA2aRuntime({ features }) {
  const skills = features.a2a_skills || [];
  const desk = features.a2a_agent;
  if (skills.length === 0 && !desk) return;

  const named = [...skills, ...(desk && !skills.some((skill) => skill.flow === desk.flow) ? [desk] : [])];
  const who = named.length === skills.length
    ? `${skills.map((skill) => `'${skill.flow}'`).join(', ')} ${skills.length > 1 ? 'are skills' : 'is a skill'} of an A2A agent`
    : `${named.map((one) => `'${one.flow}'`).join(', ')} ${named.length > 1 ? 'are flows' : 'is a flow'} of an A2A agent (skill:, agent:)`;

  const cli = features.cli;
  const a2a = cli?.a2a;
  if (a2a === false || a2a?.enabled === false) return;
  if (cli === false || cli?.enabled === false) {
    warn(`${who}, and the project has no command line program (features: cli is off), which is the agent; nothing serves ${named.length > 1 ? 'them' : 'it'}.`);
    return;
  }
  features.cli = cli !== null && typeof cli === 'object' ? cli : { enabled: true };
  features.cli.a2a = { ...(a2a !== null && typeof a2a === 'object' ? a2a : {}), enabled: true };
}

/**
 * host: true. Determines which flows of the JS/Bun build an Atom host can run from the single
 * host bundle (runs after `initFeatures`).
 */
export function initHost({ root, features, apiContext }) {
  if (features.host_enabled !== true) return;

  const main = root.childs.find((flow) => flow.name === 'main');
  if (features.form_enabled === true && main?.definition?.features?.server !== true) {
    console.warn("Warning: host: a flow of this project shows forms and 'main' does not say features: server: true, so the engine of the project asks for a page and no flow of it runs in an Atom. The one file an Atom runs is not built; give main that line (the forms stay with the app flow).");
    features.host_enabled = false;
    return;
  }

  const byName = new Map(root.childs.map((flow) => [flow.name, flow]));
  const stepsOf = (node) => (node.childs || []).flatMap((child) => [child, ...stepsOf(child)]);
  const unfit = new Set(root.childs.filter((flow) => stepsOf(flow).some((step) => step.type === 'form' || step.type === 'schedule')).map((flow) => flow.name));
  const calls = (flow) => stepsOf(flow).map((step) => step.definition?.call).filter((name) => typeof name === 'string' && byName.has(name));
  for (let grew = true; grew;) {
    grew = false;
    for (const flow of root.childs) {
      if (!unfit.has(flow.name) && calls(flow).some((name) => unfit.has(name))) { unfit.add(flow.name); grew = true; }
    }
  }
  const hostFlows = root.childs.filter((flow) => !unfit.has(flow.name)).map((flow) => flow.name);
  if (apiContext) apiContext.hostFlows = hostFlows;
  features.host_flows = hostFlows;
  return hostFlows;
}

/**
 * Warn when MCP resources, prompts, or subscriptions are declared on an MCP SDK v1 build.
 */
export function checkResourceRuntime({ features, runtime }) {
  if (features.cli?.mcp?.enabled !== true || features.cli.mcp.sdk === 2) return;
  const why = 'cli.mcp.sdk: 1';
  const resources = features.mcp_resources || [];
  if (resources.length) {
    warn(`${resources.map((one) => `'${one.flow}'`).join(', ')} ${resources.length > 1 ? 'are resources' : 'is a resource'} of the MCP server, which is built with the SDK v1 (${why}); it lists no resources. The bun runtime builds it with the SDK v2.`);
  }
  warnProjectResourcesOnSdk1({ features, runtime });
  const changing = (features.mcp_tools || []).filter((tool) => tool.changes?.length);
  if (changing.length) {
    warn(`${changing.map((one) => `'${one.flow}'`).join(', ')} ${changing.length > 1 ? 'say' : 'says'} changes:, and the MCP server is built with the SDK v1 (${why}); it takes no subscriptions and tells of no changes. The bun runtime builds it with the SDK v2.`);
  }
  const prompts = features.mcp_prompts || [];
  if (prompts.length) {
    warn(`${prompts.map((one) => `'${one.flow}'`).join(', ')} ${prompts.length > 1 ? 'are prompts' : 'is a prompt'} of the MCP server, which is built with the SDK v1 (${why}); it lists no prompts. The bun runtime builds it with the SDK v2.`);
  }
}
