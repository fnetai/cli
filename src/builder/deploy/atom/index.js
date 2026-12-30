// The atom target: one version of the project into the registry of an Atom (fnetai/atom).
//
// What it does, in order: packs the build as it would go to npm (one archive, package/ inside
// it), asks the Atom whether this token may publish the name, and publishes the version: its
// kind, what it says of itself (doc) and the archive. A version is published once; the same
// publish sent again is answered with the version that is there.
//
// Publishing runs nothing and opens nothing. When the target asks for it (since 1.41.0, off
// unless said), the deploy goes on: it says that the version may run (params.runs), and writes
// the addresses that serve it (params.address): see ./asked.js. Both are asked of the Atom
// after the version is published, and what cannot be done is found before anything is sent,
// as far as it can be.
//
// The requests are made by @fnet/atom-registry, a flow project whose flows are run here by
// their names. The address and the token come from a config file (.fnet/atom.fnet, or the one
// the target names with config:) or from the environment (ATOM_URL, ATOM_TOKEN), both from the
// same place: a token is never sent to an address that came from somewhere else.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import semver from 'semver';
import { runProcess } from '../../../utils/run-process.js';
import fnetConfig from '@fnet/config';
import fnetYaml from '@fnet/yaml';
import { assertSingleDeployBin } from '../../common/deploy-bin.js';
import { isTargetDryRun } from '../../common/deploy-dry-run.js';
import Registry from '@fnet/atom-registry';

import needBun from '../../common/need-bun.js';
import { secretsSaidOf } from '../../common/secrets.js';
import {
  redactSecretText,
  resolveDeploySecret,
  validateTargetTokenConfig,
} from '../../common/deploy-secret.js';
import { askedOf, asksOf, asksToRun, planOf, warningsOf } from './asked.js';

/** Where the Atom is and as whom to ask: `token: secret:<name>` with `params.url`, both from the config file, or both from the environment. */
async function whereAndAsWhom({ target, context, resolvedSecret }) {
  const secretName = validateTargetTokenConfig(target.name || 'atom', target);
  if (secretName) {
    const url = target.params.url.trim();
    const secretRoot = context?.project?.projectDir || context?.projectDir;
    const found = (resolvedSecret && !resolvedSecret.missing)
      ? resolvedSecret
      : await resolveDeploySecret({
        name: secretName,
        projectDir: secretRoot,
        hostSecret: context?.secret,
      });
    return { url, token: found.value, secretName };
  }
  const configName = target.config || 'atom';
  const config = (await fnetConfig({ name: configName, dir: context.projectDir, tags: context.tags, optional: true, transferEnv: false }))?.data;
  const fromFile = { url: config?.env?.ATOM_URL, token: config?.env?.ATOM_TOKEN };
  if (fromFile.url && fromFile.token) return { ...fromFile, secretName: 'atom_token' };
  const fromEnv = { url: process.env.ATOM_URL, token: process.env.ATOM_TOKEN };
  if (fromEnv.url && fromEnv.token) return { ...fromEnv, secretName: 'atom_token' };
  throw new Error(`The target '${target.name}' (atom) does not know which Atom to publish into, or as whom. Give both in .fnet/${configName}.fnet (env: with ATOM_URL and ATOM_TOKEN), set the environment variables ATOM_URL and ATOM_TOKEN, or set token: secret:<name> together with params.url. A token is made in Atom by a signed-in user.`);
}

function redactAtomError(error, secretName, token) {
  if (!error || !token || typeof error.message !== 'string') return error;
  const clean = redactSecretText(error.message, secretName, token);
  const cleanCause = error.cause instanceof Error
    ? redactAtomError(error.cause, secretName, token)
    : (typeof error.cause === 'string' ? redactSecretText(error.cause, secretName, token) : error.cause);
  if (clean === error.message && cleanCause === error.cause) return error;
  const next = new Error(clean, cleanCause !== undefined ? { cause: cleanCause } : undefined);
  if (error.name) next.name = error.name;
  if (error.code !== undefined) next.code = error.code;
  if (error.answer !== undefined) next.answer = error.answer;
  return next;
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

/** The flows of a flow project, as the project file says them with the tags of this deploy. */
async function contentOf({ atom, context }) {
  return typeof atom.doc.content === 'string' ? (await fnetYaml({ content: atom.doc.content, tags: context.tags })).parsed : atom.doc.content;
}

/** The flows of a flow project by name, and what each is offered as. */
async function flowsOf({ atom, context }) {
  const content = await contentOf({ atom, context });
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
    // The names of the secrets the project declares (secrets:, fnetai/cli#215), never their
    // values: the Atom can ask for them before the version runs.
    secrets: atom.doc.features?.secrets_enabled === true ? [...atom.doc.features.secret_names] : undefined,
    // What each is for, as the project file says it: what an administrator of the Atom reads
    // where they bind a value to the name (Atom's vault, VT5). Plain text of 200 characters.
    secretsSaid: atom.doc.features?.secrets_enabled === true ? secretsSaidOf(atom) : undefined,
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
  const tool = 'bun pm pack';
  try {
    const result = await runProcess(needBun('to pack the build'), ['pm', 'pack', '--destination', out], { cwd: projectDir, stdio: 'capture' }).catch(failed => failed);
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

/**
 * A failure of the Atom in a few plain words: by its name, with the field it names. `of` says
 * what was asked: letting run, an address that runs a flow, or an address of a page.
 */
function whyOf(error, of) {
  const field = error?.answer?.field;
  switch (error?.name) {
    case 'permission.denied': return of === 'page'
      ? `the Atom refused (permission.denied): writing an address asks to make and change atoms under the gateway of the Atom, which a token bound to a scope of the registry does not reach`
      : `the Atom refused (permission.denied): this is asked of a token of an administrator of the Atom that names flow.run and reaches ${of === 'flow' ? 'the gateway and the entry' : 'the entry'}`;
    case 'flow.unfit': return `the Atom does not run that file (flow.unfit${field ? `, ${field}` : ''}${error.answer?.import ? `: it imports ${JSON.stringify(error.answer.import)}, which is not a module of Bun` : ''})`;
    case 'address.refused': return `the Atom refused the address (address.refused${field ? `, ${field}` : ''})${field === 'name' ? `: a host is a name the Atom's settings let its gateway answer (an Atom that answers this machine alone takes *.localhost), and a part of a path is a name without a slash` : ''}`;
    default: return String(error?.message || error).replace(/\.+$/, '');
  }
}

/** What an address gives now, as the Atom says it (GW14); a line for the one who deploys. */
function givesNow(served, { version, letRun }) {
  if (served?.nothing === undefined) {
    const gives = served?.version?.version ?? served?.version;
    if (typeof gives !== 'string') return undefined;
    if (gives === version) return `It gives ${gives} now.`;
    // Not the version of this deploy: what the address names, or, of a flow, what may run.
    return `It gives ${gives} now, not ${version}${served.serves === 'flow' && !letRun ? ': this version was not let run (params.runs)' : ''}.`;
  }
  const why = {
    version: served.serves === 'flow' ? 'no version that the address names may run (a version runs once it is let run: params.runs)' : 'no version satisfies what the address names',
    flow: 'the version that may run was not let run of that flow',
    writer: 'the user who wrote the address does not answer for it (an address that runs a flow is an administrator\'s to write)',
    archive: 'the version has no archive',
    folder: 'the archive has no such folder',
    unloadable: 'the file of the version did not load a moment ago; the Atom tries it again later',
    entry: 'this token may not read the entry',
  }[served.nothing] || served.nothing;
  return { nothing: why };
}


// Re-exported for callers/tests (single source of truth lives in builder/common/secrets.js).
export { pack, secretsSaidOf };

export default async function deployToAtom({ atom, setProgress, context, deploymentProject, deploymentProjectTarget: target, yamlTarget, hostFlows, resolvedSecret, dryRun }) {

  await setProgress({ message: "Deploying it to the registry of an Atom." });

  const name = target.params?.name;
  if (typeof name !== 'string' || !name) throw new Error(`The target '${target.name}' (atom) has no params.name: the name it is published under, @scope/name.`);
  const version = semver.inc(String(target.version ?? '0.0.0'), 'patch');
  if (!version) throw new Error(`The target '${target.name}' (atom) has version: ${JSON.stringify(target.version)}, which is not a version (x.y.z).`);
  // The archive is the JavaScript build as it would go to npm. A rust node has none:
  // packed, it would be its native build.
  const runtimeType = atom.doc.features?.runtime?.type;
  if (runtimeType === 'rust') throw new Error(`The target '${target.name}' (atom) cannot publish a ${runtimeType} node yet: the archive of a version is the JavaScript build, as it goes to npm.`);
  validateTargetTokenConfig(target.name || 'atom', target);
  assertSingleDeployBin(target.params?.bin, target.name || 'atom', 'atom');
  // What it is: said by the target, or from the kind of project.
  const kind = target.params.kind || (atom.type === 'workflow' ? 'fnet.flow' : 'fnet.node');
  // What the target asks beyond publishing, and what of the build it takes: found here, before
  // anything is asked of the Atom.
  const asked = askedOf(target);
  const doc = await docOf({ atom, context, hostFlows });
  const plan = planOf({ target, asked, name, doc });
  // What would be found only when a run waits, or reads a secret (#486): said before anything is sent.
  if (plan.runs) {
    const asks = atom.type === 'workflow' ? asksOf(await contentOf({ atom, context })) : new Map();
    for (const line of warningsOf({ target, plan, asks, doc })) console.warn(`Warning: ${line}`);
  }

  const { url, token, secretName } = await whereAndAsWhom({ target, context, resolvedSecret });
  const registry = new Registry();
  const ask = (flow, params) => registry.flow(flow).run({ url, token, ...params }).catch((err) => {
    throw redactAtomError(err, secretName || 'atom_token', token);
  });

  // Before anything is packed or sent: may this token publish the name at all?
  const can = await ask('can-publish', { name });
  if (can?.publish !== true) throw new Error(`The token may not publish ${name} into ${url}. A new scope is made by a person or by a token that may make scopes; a token bound to a scope publishes there alone.`);
  // ... and, when the target asks that the Atom runs what is published: does the token name
  // flow.run? Whether its user is an administrator the Atom says when it is asked.
  // An Atom says whether this token could let a version of the name run (can: runs, since
  // fnetai/atom 92742d0); an older one does not, and then the token's own words are asked.
  if (asksToRun(asked)) {
    const could = can.runs ?? (await ask('whoami', {}))?.token?.permissions?.includes('flow.run');
    if (could !== true) throw new Error(`The target '${target.name}' (atom) asks that ${url} runs what it publishes (params.runs, an address with flow:, or a trigger), and ${can.runs === false ? 'the Atom says this token could not let a version of it run' : 'its token does not name flow.run'}. That takes a token of an administrator of the Atom that names flow.run and reaches the entry: whoever holds it can have the Atom run what they publish, as the account the Atom runs as. Nothing was packed or sent.`);
  }
  // ... and, when it binds secrets: binding asks a token that also names vault.write (VT5).
  if (plan.runs?.secrets !== undefined) {
    const permissions = (await ask('whoami', {}))?.token?.permissions;
    if (Array.isArray(permissions) && !permissions.includes('vault.write'))
      throw new Error(`The target '${target.name}' (atom) binds secrets (params.secrets), and its token does not name vault.write, which binding asks of an administrator's token beside flow.run. Nothing was packed or sent.`);
  }
  // ... and whether its gateway answers the hosts of the addresses (since 92742d0): a host it does
  // not answer is refused when it is written, after the version is published.
  for (const host of [...new Set(asked.addresses.map(one => one.at.split('/')[0].toLowerCase()))]) {
    let lets;
    try { lets = (await ask('host-lets', { name: host }))?.lets; }
    catch (error) { if (error?.name === 'path.unknown') break; throw error; }
    if (lets === false) throw new Error(`The target '${target.name}' (atom) names the host ${host}, and the gateway of ${url} answers no host of that name: its start settings say which names it answers (an Atom that answers this machine alone takes *.localhost). Nothing was packed or sent.`);
  }

  const binName = target.params.bin?.name || target.params.bin;
  const bin = target.params.bin?.enabled !== false && typeof binName === 'string' && binName ? binName : undefined;
  const packed = await pack({ projectDir: context.projectDir, name, version, bin });

  try {
    const isDryRun = typeof dryRun === 'boolean' ? dryRun : isTargetDryRun(target);
    if (isDryRun) {
      console.log(`Dry run: ${name} ${version} (${kind}) would be published into ${url}, with an archive of ${fs.statSync(packed.file).size} bytes.`
        + (plan.runs ? ` It would then be let run: ${plan.runs.flows.join(', ')} of ${plan.runs.file}${plan.runs.roles ? `, its asks answered by ${Object.entries(plan.runs.roles).map(([role, targets]) => `${role} (${targets.join(', ')})`).join(', ')}` : ''}${plan.runs.secrets ? `, its secrets bound: ${Object.entries(plan.runs.secrets).map(([secret, to]) => `${secret} to ${typeof to === 'string' ? to : `${to.secret} version ${to.version}`}`).join(', ') || 'none (every binding taken back)'}` : ''}.` : '')
        + plan.addresses.map(one => ` The address ${one.at} would be written: it ${one.what}.`).join('')
        + plan.triggers.map(one => ` The trigger ${one.name} would be written: it ${one.what}.`).join('')
        + (doc.secrets ? ` It declares the secrets ${doc.secrets.join(', ') || '(none)'}, which the Atom gives it.` : '')
        + ` Nothing was sent.`);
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

    // From here on the version is published and written down, whatever comes: a failure below
    // says so, and what the Atom was not asked stays as it was.
    if (plan.runs) {
      try {
        await ask('let-run', { name, version, file: plan.runs.file, flows: plan.runs.flows, roles: plan.runs.roles, direct: plan.runs.direct, secrets: plan.runs.secrets });
      }
      catch (error) {
        throw new Error(`${name} ${version} is published, and was not let run: ${whyOf(error, 'runs')}. Nothing of it runs${plan.addresses.length ? ', and no address was written' : ''}. Put that right and deploy again (it publishes the next version), or say it of this one with the let-run flow of @fnet/atom-registry.`, { cause: error });
      }
      console.log(`Let run: ${plan.runs.flows.join(', ')} of ${name} ${version} (${plan.runs.file}).`
        + (plan.runs.roles ? ` Its asks are answered by: ${Object.entries(plan.runs.roles).map(([role, targets]) => `${role} (${targets.join(', ')})`).join(', ')}.` : '')
        + (plan.runs.secrets ? ` Its secrets are bound: ${Object.entries(plan.runs.secrets).map(([secret, to]) => `${secret} to ${typeof to === 'string' ? to : `${to.secret} version ${to.version}`}`).join(', ') || 'none (every binding taken back)'}.` : ''));
    }

    for (const one of plan.addresses) {
      let written;
      try {
        written = await ask('write-address', { at: one.at, serves: one.serves, replace: one.replace });
      }
      catch (error) {
        // An address that serves something else is not changed unless the target says so: the
        // client says what it serves now.
        // What was made on the way to it (its host, the parts above it) stays, serving
        // nothing; the next deploy finds it.
        const why = error?.name === 'address.taken' ? `. ${error.message} In the target that is replace: true under that address.` : `: ${whyOf(error, one.serves.flow ? 'flow' : 'page')}.`;
        throw new Error(`${name} ${version} is published${plan.runs ? ' and let run' : ''}, and the address ${one.at} does not serve it${why}`, { cause: error });
      }
      const how = written?.did === 'same' ? 'is as it was' : written?.did === 'changed' ? 'was changed' : 'was made';
      const along = written?.did === 'made' && written.made?.length > 1 ? ` (with ${written.made.slice(0, -1).join(', ')} above it)` : '';
      // What it gives now is the Atom's to say; a read that fails does not fail the deploy.
      const now = await ask('served', { at: one.at }).then(served => givesNow(served, { version, letRun: Boolean(plan.runs) }), () => undefined);
      console.log(`Address ${one.at} ${how}${along}: it ${one.what} of ${name}${one.serves.flow?.version || one.serves.files?.version ? `, ${one.serves.flow?.version || one.serves.files?.version}` : ''}.${typeof now === 'string' ? ` ${now}` : ''}`);
      if (now?.nothing) console.warn(`Warning: atom: the address ${one.at} gives nothing now: ${now.nothing}.`);
    }

    // Each trigger, after the addresses (#487): made, changed, or left as it was. One that says
    // the same is not written again, which would begin it anew (TR6, TR18 of fnetai/atom).
    for (const one of plan.triggers) {
      let written;
      try {
        written = await ask('write-trigger', { ...one.write, replace: one.replace });
      }
      catch (error) {
        const why = error?.name === 'trigger.taken'
          ? `. ${error.message} In the target that is replace: true under that trigger.`
          : error?.name === 'permission.denied' ? ': the Atom refused (permission.denied): writing a trigger is an administrator\'s, with a token that names flow.run and reaches the root triggers (and the place of a trigger by a change).'
          : `: ${error?.message ?? error}.`;
        throw new Error(`${name} ${version} is published${plan.runs ? ' and let run' : ''}, and the trigger ${one.name} was not written${why}`, { cause: error });
      }
      const how = written?.did === 'same' ? 'is as it was' : written?.did === 'changed' ? 'was changed' : 'was made';
      console.log(`Trigger ${one.name} ${how}: it ${one.what} of ${name}${one.write.runs.version ? `, ${one.write.runs.version}` : ''}.`);
    }
  }
  finally {
    fs.rmSync(packed.dir, { recursive: true, force: true });
  }
}
