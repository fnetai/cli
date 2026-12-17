import fs from 'node:fs';
import path from 'node:path';
import { warn, closestName } from '../../common/report.js';
import { PACKAGE_README } from '../../../utils/readme-file.js';

/**
 * The resources every project can offer by itself (fnetai/cli#121): what describes it, served
 * by its MCP server when the project file says so. The same in a node and in a flow project;
 * a node project has no flows and no diagram.
 *
 *   cli: { mcp: { resources: true } }                 all of them
 *   cli: { mcp: { resources: [readme, input] } }      these
 *
 * readme  flownet://<project>/readme   the readme the build puts together
 * input   flownet://<project>/input    the input schema the program checks its arguments against
 * flows   flownet://<project>/flows    the flows that are built, as they are written (flow project)
 * bpmn    flownet://<project>/bpmn     the BPMN diagram of the flows (flow project)
 *
 * readProjectResources reads the setting before the features are worked out (it switches the
 * MCP mode on); fillProjectResources writes the content into the features the program is built
 * from, after the readme is put together.
 */
const KINDS = {
  readme: (name) => ({ title: 'Readme', description: `What ${name || 'the project'} is and how it is used.`, mimeType: 'text/markdown' }),
  input: () => ({ title: 'Input schema', description: 'The arguments the project takes, as a JSON schema.', mimeType: 'application/schema+json' }),
  flows: () => ({ title: 'Flows', description: 'The flows of the project, as they are written (those that are built).', mimeType: 'application/yaml' }),
  bpmn: () => ({ title: 'BPMN diagram', description: 'The flows of the project as a BPMN 2.0 diagram.', mimeType: 'application/xml' }),
};

export function readProjectResources({ features, name, kind = 'flow', taken = [] }) {
  const ALL = kind === 'flow' ? ['readme', 'input', 'flows', 'bpmn'] : ['readme', 'input'];
  features.mcp_project_resources = [];
  const said = features.cli?.mcp?.resources;
  if (said === undefined || said === null || said === false) return;

  let names;
  if (said === true) names = ALL;
  else if (Array.isArray(said)) names = said.map(String);
  else {
    warn(`cli.mcp.resources is ${JSON.stringify(said)}, which is not read. It is true (all of them) or a list of ${ALL.join(', ')}.`);
    return;
  }
  const unknown = names.filter(one => !ALL.includes(one));
  if (unknown.length) {
    const flowOnly = kind !== 'flow' ? unknown.filter(one => one === 'flows' || one === 'bpmn') : [];
    const other = unknown.filter(one => !flowOnly.includes(one));
    if (flowOnly.length) {
      warn(`cli.mcp.resources names ${flowOnly.map(one => `'${one}'`).join(', ')}, which a node project does not have (it has no flows); it has ${ALL.join(', ')}.`);
    }
    if (other.length) {
      const near = other.map(one => closestName(one, ALL)).filter(Boolean);
      warn(`cli.mcp.resources names ${other.map(one => `'${one}'`).join(', ')}, which ${other.length > 1 ? 'are' : 'is'} not a resource of a project; it has ${ALL.join(', ')}.${near.length ? ` Did you mean ${near.map(one => `'${one}'`).join(', ')}?` : ''}`);
    }
  }

  // The project in the URI: its name, as a host name can be (a client with several Flownet
  // servers tells them apart by it).
  const project = String(name || 'project').toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
  const prefix = `flownet://${project}/`;
  const wanted = ALL.filter(one => names.includes(one));
  features.mcp_project_resources = wanted.map(one => ({ kind: one, name: `project-${one}`, uri: `${prefix}${one}`, metadata: KINDS[one](name) }));
  if (wanted.length === 0) return;

  // The resources of the flows (resource:) may not take a URI or a name the project serves.
  for (const own of features.mcp_project_resources) {
    const clash = taken.find(resource => resource.uri === own.uri || resource.name === own.name);
    if (clash) {
      throw new Error(`The resource of flow '${clash.flow}' is ${clash.uri === own.uri ? `at ${own.uri}` : `named '${own.name}'`}, which the project serves itself (cli.mcp.resources: ${own.kind}); give it another ${clash.uri === own.uri ? 'URI' : 'name'}.`);
    }
  }

  const cli = features.cli;
  if (cli === false || cli?.enabled === false) return;
  const mcp = cli?.mcp;
  if (mcp === false || mcp?.enabled === false) return;
  features.cli.mcp = { ...(mcp !== null && typeof mcp === 'object' ? mcp : {}), enabled: true };
}

// texts: { flows: () => text, bpmn: async () => text } for what only a flow project has.
export async function fillProjectResources({ features, projectDir, texts = {} }) {
  const resources = features.mcp_project_resources || [];
  if (resources.length === 0) return;
  // Only a server built with the Bun SDK v2, Rust, or Python runtime serves them (the build warns for SDK v1).
  if (
    features.cli?.enabled !== true ||
    features.cli?.mcp?.enabled !== true ||
    (features.cli.mcp.sdk !== 2 && features.runtime?.type !== 'rust' && features.runtime?.type !== 'python')
  ) {
    features.mcp_project_resources = [];
    return;
  }
  const kept = [];
  for (const resource of resources) {
    if (resource.kind === 'readme') {
      const file = path.resolve(projectDir, PACKAGE_README);
      if (!fs.existsSync(file)) {
        warn(`cli.mcp.resources names readme, and the project has no readme.md, so its MCP server has no flownet readme resource.`);
        continue;
      }
      resource.text = fs.readFileSync(file, 'utf8');
    }
    else if (texts[resource.kind]) resource.text = await texts[resource.kind]();
    kept.push(resource);
  }
  features.mcp_project_resources = kept;
}

// The SDK v1 lists no resources: the build says so.
export function warnProjectResourcesOnSdk1({ features, runtime }) {
  if (features.cli?.mcp?.enabled !== true || features.cli.mcp.sdk === 2) return;
  if ((features.mcp_project_resources || []).length === 0) return;
  warn(`cli.mcp.resources asks for the resources of the project, and the MCP server is built with the SDK v1 (${runtime === 'bun' ? 'cli.mcp.sdk: 1' : 'the node runtime'}); it lists no resources. The bun runtime builds it with the SDK v2.`);
}
