// The atom target: one version of the project into the registry of an Atom (fnetai/atom).
//
// What it does, in order: packs the build as it would go to npm (one archive, package/ inside
// it), asks the Atom whether this token may publish the name, and publishes the version: its
// kind, what it says of itself (doc) and the archive. A version is published once; the same
// publish sent again is answered with the version that is there.
//
// The requests are made by @fnet/atom-registry, a flow project whose flows are run here by
// their names. The address and the token come from a config file (.fnet/atom.fnet, or the one
// the target names with config:) or from the environment (ATOM_URL, ATOM_TOKEN), both from the
// same place: a token is never sent to an address that came from somewhere else.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import semver from 'semver';
import fnetShellJs from '@fnet/shelljs';
import fnetConfig from '@fnet/config';
import fnetYaml from '@fnet/yaml';
import Registry from '@fnet/atom-registry';

import which from '../../which.js';

/** Where the Atom is and as whom to ask: both from the config file, or both from the environment. */
async function whereAndAsWhom({ target, context }) {
  const configName = target.config || 'atom';
  const config = (await fnetConfig({ name: configName, dir: context.projectDir, tags: context.tags, optional: true, transferEnv: false }))?.data;
  const fromFile = { url: config?.env?.ATOM_URL, token: config?.env?.ATOM_TOKEN };
  if (fromFile.url && fromFile.token) return fromFile;
  const fromEnv = { url: process.env.ATOM_URL, token: process.env.ATOM_TOKEN };
  if (fromEnv.url && fromEnv.token) return fromEnv;
  throw new Error(`The target '${target.name}' (atom) does not know which Atom to publish into, or as whom. Give both in .fnet/${configName}.fnet (env: with ATOM_URL and ATOM_TOKEN), or set the environment variables ATOM_URL and ATOM_TOKEN. A token is made in Atom by a signed-in user.`);
}

/** The first of the paths that is a file of the build. */
function firstOf(projectDir, paths) {
  return paths.find(one => fs.existsSync(path.resolve(projectDir, one)));
}

/**
 * A schema of the project: the one the build uses (input: or output: of the project file, also
 * when it is written there or points at a file), else the file of that name in fnet/;
 * undefined when there is none.
 */
async function schemaOf({ atom, context }, key) {
  const said = atom.doc[key];
  if (said !== null && typeof said === 'object' && !Array.isArray(said)) return said;
  const dir = context.project?.projectDir;
  const full = dir && path.resolve(dir, 'fnet', `${key}.yaml`);
  if (!full || !fs.existsSync(full)) return undefined;
  const parsed = (await fnetYaml({ file: full, tags: context.tags })).parsed;
  return parsed !== null && typeof parsed === 'object' ? parsed : undefined;
}

/** The flows of a flow project by name, and what each is offered as. */
async function flowsOf({ atom, context }) {
  const content = typeof atom.doc.content === 'string' ? (await fnetYaml({ content: atom.doc.content, tags: context.tags })).parsed : atom.doc.content;
  if (content === null || typeof content !== 'object') return undefined;
  const features = atom.doc.features || {};
  const offered = (list, key) => new Map((list || []).map(one => [one.flow, one[key]]));
  const tools = offered(features.mcp_tools, 'name');
  const resources = offered(features.mcp_resources, 'uri');
  const prompts = offered(features.mcp_prompts, 'name');
  const skills = offered(features.a2a_skills, 'id');
  // No flow says tool:, and the MCP mode is on: the server has one tool, the project, which runs
  // the flow the command line program runs (cli, else main).
  if (tools.size === 0 && features.cli?.mcp?.enabled === true) {
    const entry = Object.hasOwn(content, 'cli') ? 'cli' : 'main';
    tools.set(entry, features.cli.mcp.tool?.name || atom.doc.name);
  }
  return Object.keys(content)
    .filter(name => !name.startsWith('$') && content[name] !== null && typeof content[name] === 'object' && content[name].enabled !== false)
    .map(name => ({
      name,
      ...(tools.has(name) ? { tool: tools.get(name) } : {}),
      ...(resources.has(name) ? { resource: resources.get(name) } : {}),
      ...(prompts.has(name) ? { 'prompt-template': prompts.get(name) } : {}),
      ...(skills.has(name) ? { skill: skills.get(name) } : {}),
      ...(features.a2a_agent?.flow === name ? { agent: true } : {}),
    }));
}

/**
 * The one file an Atom runs (features: host: true), and the flows of it to run: for a flow
 * project those of the build that show no form, main for a node. Undefined when the build has
 * no such file.
 */
async function hostOf({ atom, context, hostFlows }) {
  const file = firstOf(context.projectDir, ['dist/host/esm/index.js']);
  if (!file) return undefined;
  if (atom.type !== 'workflow') return { file, flows: ['main'] };
  const flows = Array.isArray(hostFlows) ? hostFlows : (await flowsOf({ atom, context }))?.map(one => one.name);
  return { file, flows };
}

/** What the version says of itself. Atom's types ask nothing of it yet; this is what the CLI sends. */
async function docOf({ atom, context, hostFlows }) {
  const projectDir = context.projectDir;
  const library = {
    esm: firstOf(projectDir, ['dist/default/esm/index.js']),
    cjs: firstOf(projectDir, ['dist/default/cjs/index.cjs', 'dist/default/cjs/index.js']),
    types: firstOf(projectDir, ['dist/default/types/index.d.ts']),
  };
  const entries = {
    library: Object.values(library).some(Boolean) ? library : undefined,
    cli: firstOf(projectDir, ['dist/cli/esm/index.js', 'dist/cli/esm/index.cjs', 'dist/cli/cjs/index.cjs']),
    app: firstOf(projectDir, ['dist/app/esm/index.html', 'dist/app/esm/index.js']),
    host: await hostOf({ atom, context, hostFlows }),
  };
  const doc = {
    flownet: { cli: process.env.FNET_CLI_VERSION || 'unknown' },
    runtime: atom.doc.features?.runtime?.type,
    entries,
    description: atom.doc['npm::description'] || atom.doc.description,
    repository: atom.doc.repo?.url,
  };
  // By what the project is, whatever kind the target says it is published as.
  if (atom.type === 'workflow') doc.flows = await flowsOf({ atom, context });
  else {
    doc.input = await schemaOf({ atom, context }, 'input');
    doc.output = await schemaOf({ atom, context }, 'output');
  }
  // What is not there is left out, not sent as null.
  return JSON.parse(JSON.stringify(doc));
}

/** Packs the build as it would go to npm, under the name and the version of the target. */
async function pack({ projectDir, name, version, bin }) {
  const packageJSONPath = path.resolve(projectDir, 'package.json');
  const before = fs.readFileSync(packageJSONPath);
  const packageJSON = JSON.parse(before);
  packageJSON.name = name;
  packageJSON.version = version;
  if (bin) packageJSON.bin = { [bin]: 'dist/cli/esm/index.js' };
  delete packageJSON.scripts;
  delete packageJSON.devDependencies;

  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-atom-'));
  fs.writeFileSync(packageJSONPath, JSON.stringify(packageJSON, null, "\t"));
  // Double quotes: the shell of Windows keeps single ones as a part of the path.
  const tool = which('bun') ? 'bun pm pack' : 'npm pack';
  const command = which('bun') ? `bun pm pack --destination "${out}"` : `npm pack --pack-destination "${out}"`;
  try {
    // The shell rejects with what the command said, not with an error.
    const result = await fnetShellJs(command, { cwd: projectDir }).catch(failed => failed);
    if (!result || result.code !== 0) throw new Error(`Could not pack the build (${tool}): ${String(result?.stderr || result?.message || result?.stdout || 'it gave no reason').trim().split('\n').slice(-3).join(' ')}`);
    const archive = fs.readdirSync(out).find(file => file.endsWith('.tgz'));
    if (!archive) throw new Error(`Packing the build (${tool}) gave no archive.`);
    return { dir: out, file: path.join(out, archive) };
  }
  catch (error) {
    fs.rmSync(out, { recursive: true, force: true });
    throw error;
  }
  finally {
    fs.writeFileSync(packageJSONPath, before);
  }
}

export default async function deployToAtom({ atom, setProgress, context, deploymentProject, deploymentProjectTarget: target, yamlTarget, hostFlows }) {

  await setProgress({ message: "Deploying it to the registry of an Atom." });

  const name = target.params?.name;
  if (typeof name !== 'string' || !name) throw new Error(`The target '${target.name}' (atom) has no params.name: the name it is published under, @scope/name.`);
  const version = semver.inc(String(target.version ?? '0.0.0'), 'patch');
  if (!version) throw new Error(`The target '${target.name}' (atom) has version: ${JSON.stringify(target.version)}, which is not a version (x.y.z).`);
  // The archive is the JavaScript build as it would go to npm. A python node has none: packed, it
  // would be its environment.
  if (atom.doc.features?.runtime?.type === 'python') throw new Error(`The target '${target.name}' (atom) cannot publish a python node yet: the archive of a version is the JavaScript build, as it goes to npm.`);
  // What it is: said by the target, or from the kind of project.
  const kind = target.params.kind || (atom.type === 'workflow' ? 'fnet.flow' : 'fnet.node');

  const { url, token } = await whereAndAsWhom({ target, context });
  const registry = new Registry();
  const ask = (flow, params) => registry.flow(flow).run({ url, token, ...params });

  // Before anything is packed or sent: may this token publish the name at all?
  const can = await ask('can-publish', { name });
  if (can?.publish !== true) throw new Error(`The token may not publish ${name} into ${url}. A new scope is made by a person or by a token that may make scopes; a token bound to a scope publishes there alone.`);

  const binName = target.params.bin?.name || target.params.bin;
  const bin = target.params.bin?.enabled !== false && typeof binName === 'string' && binName ? binName : undefined;
  const packed = await pack({ projectDir: context.projectDir, name, version, bin });

  try {
    const doc = await docOf({ atom, context, hostFlows });

    if (target.dryRun === true) {
      console.log(`Dry run: ${name} ${version} (${kind}) would be published into ${url}, with an archive of ${fs.statSync(packed.file).size} bytes. Nothing was sent.`);
      return;
    }

    let published;
    try {
      published = await ask('publish', { name, version, kind, doc, file: packed.file });
    }
    catch (error) {
      if (error?.name !== 'version.exists') throw error;
      // The number is taken, and not by these bytes. The same files build to the same bytes, so
      // an earlier try of this deploy whose answer was lost is answered above as published
      // again; what ends here is another content: a deploy from elsewhere, or a build of other
      // files, another tag or another CLI. Say when it was published and by whom, and which
      // number is the highest there.
      const there = await ask('read', { name, range: version }).then(read => read?.version, () => undefined);
      const me = await ask('whoami', {}).then(who => who?.user?.id, () => undefined);
      const highest = await ask('versions', { name, limit: 1 }).then(list => list?.versions?.[0]?.version, () => undefined);
      const when = there?.published_at ? `, published ${there.published_at}${me && there.published_by ? (there.published_by === me ? ' by the user of this token' : ' by another user') : ''}` : '';
      throw new Error(`${name} ${version} is there already${when}, with another content than this build, and a version never changes.${highest ? ` Set version: of the target '${target.name}' to ${highest}, the highest there, and the next deploy publishes the one after.` : ` Raise version: of the target '${target.name}'.`}`, { cause: error });
    }

    const files = published.version?.files?.build;
    console.log(`Published ${name} ${version} (${kind}) into ${url}${files ? `: ${files.count} files, ${files.size} bytes, ${files.digest}` : ''}${published.again ? ' (it was there already, with the same content)' : ''}.`);

    deploymentProject.isDirty = true;
    target.version = version;
    yamlTarget.set('version', version);
  }
  finally {
    fs.rmSync(packed.dir, { recursive: true, force: true });
  }
}
