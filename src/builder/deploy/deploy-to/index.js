import fs from 'node:fs';
import path from 'node:path';
import { askedOf } from '../atom/asked.js';
import { evaluateDeployTargetCapability } from '../../common/capabilities.js';
import { resolveAllTargetSecrets, validateTargetTokenConfig } from '../../common/deploy-secret.js';
import { isTargetDryRun } from '../../common/deploy-dry-run.js';

export { isTargetDryRun };

// Target types that are no longer in the CLI, and what each one's message says.
// - The five that published to the earlier Atom (gone since 1.36.0): that Atom is not run any
//   more. The new one (fnetai/atom) has a target of its own, type: atom (../atom).
// - red (a Node-RED flow, gone since 1.37.0): it could not run, the templates it read were
//   never in the CLI (fnetai/cli#141).
const EARLIER_ATOM = (type) => `which published to the earlier Atom and is no longer in the Flownet CLI (since 1.36.0). Remove the target or turn it off (enabled: false); to publish a package, use type: npm, and to publish into an Atom, type: atom.`;
// - nextjs, webos, electron, ios, macos (gone since 1.54.0): app shells for platforms Flownet no
//   longer builds for; they brought in packages nothing else used (fnetai/cli#232). Deploy is to
//   be designed again, templates and agents together.
const PLATFORM_APP = { nextjs: 'a Next.js app', webos: 'a webOS app', electron: 'an Electron app', ios: 'an iOS app', macos: 'a macOS app' };
const PLATFORM = (type) => `which built ${PLATFORM_APP[type]} and is no longer in the Flownet CLI (since 1.54.0). Remove the target or turn it off (enabled: false).`;
const REMOVED_TYPES = {
  'lib': EARLIER_ATOM,
  'fnet-package': EARLIER_ATOM,
  'fnet-form': EARLIER_ATOM,
  'fnet-node': EARLIER_ATOM,
  'fnet-flow': EARLIER_ATOM,
  'red': () => `which is no longer in the Flownet CLI (since 1.37.0): it deployed a Node-RED flow and could not run. Remove the target or turn it off (enabled: false).`,
  'nextjs': PLATFORM,
  'webos': PLATFORM,
  'electron': PLATFORM,
  'ios': PLATFORM,
  'macos': PLATFORM,
  'gitlab': () => `which pushed a project to GitLab and is no longer in the Flownet CLI. Remove the target or turn it off (enabled: false).`,
  'docker': (_type, { projectRoot } = {}) => {
    const hasLocal = Boolean(projectRoot && fs.existsSync(path.join(projectRoot, 'template', 'deploy', 'to-docker')));
    return (
      `which rendered legacy Docker/cloud templates and is no longer in the Flownet CLI. ` +
      `Remove the target or turn it off (enabled: false); use type: image (with params.name, base, and push: true) to build and push a container image. ` +
      `Note: type: image does not build in Google Cloud (gcloud/Cloud Run), log in to AWS (aws/ECR), run custom Dockerfile or build scripts, or put config: values into the image — run those steps yourself.` +
      (hasLocal ? ` This project has a local template/deploy/to-docker/ folder, which type: image does not read.` : '')
    );
  },
  'rust-warp': () =>
    `which wrapped a JavaScript web-app bundle in a legacy Rust warp server and is no longer in the Flownet CLI. ` +
    `Remove the target or turn it off (enabled: false); for a page program use features.cli.app with type: binary or type: image, and for native Rust nodes use type: crates.`,
  'rust': () =>
    `which wrapped a JavaScript web-app bundle in a legacy Rust warp server and is no longer in the Flownet CLI. ` +
    `Remove the target or turn it off (enabled: false); for a page program use features.cli.app with type: binary or type: image, and for native Rust nodes use type: crates.`,
};

const SUPPORTED_TYPES = ['atom', 'npm', 'crates', 'binary', 'image', 'gcs'];
const SUPPORTED_TYPES_LABEL = 'atom, npm, crates, binary, image, gcs';

/**
 * Stops a deploy before any of its targets runs when an enabled one cannot run: nothing is
 * published and no version is raised.
 * @param {Object} targets - The targets of a project, by name.
 * @param {{ runtime?: string }} [options]
 */
export function assertTargetsCanRun(targets, { runtime = 'bun', kind = 'node', projectRoot = null } = {}) {
  for (const [name, target] of Object.entries(targets || {})) {
    if (target?.enabled !== true) continue;
    if (Object.hasOwn(REMOVED_TYPES, target.type)) {
      throw new Error(`The target '${name}' has type: ${target.type}, ${REMOVED_TYPES[target.type](target.type, { projectRoot })}`);
    }
    if (!SUPPORTED_TYPES.includes(target.type)) {
      throw new Error(`Unsupported deploy target type '${target.type}' on target '${name}'. Supported: ${SUPPORTED_TYPES_LABEL}.`);
    }
    evaluateDeployTargetCapability({ targetType: target.type, targetName: name, runtime, kind });
    // What an atom target needs and can be seen here, so that it does not fail at its turn,
    // after the targets before it have published.
    if (target.type === 'atom' && (typeof target.params?.name !== 'string' || !/^@[^/]+\/[^/]+$/.test(target.params.name))) {
      throw new Error(`The target '${name}' (atom) needs params.name: the name it is published under in the registry, @scope/name.`);
    }
    // ... and what it asks beyond publishing (params.runs, params.address) has to read.
    if (target.type === 'atom') askedOf({ ...target, name });
    validateTargetTokenConfig(name, target);
  }
}

/**
 * Shared target runner for Bun/Rust node and flow builders.
 * Validates all enabled targets up front, pre-resolves target secrets, runs each target
 * in order, and persists `deploymentProject` in `finally` even if a later target fails.
 */
export async function runDeployTargets({
  deploymentProject,
  apiContext,
  runtime = 'bun',
  kind = 'node',
  projectRoot,
  hostSecret,
  resolvedTargetSecrets,
}) {
  if (!deploymentProject) return resolvedTargetSecrets;
  const { yamlDocument } = deploymentProject;
  if (deploymentProject.doc.targets && Array.isArray(deploymentProject.doc.targets)) {
    throw new Error('Deployment project targets are deprecated. Please update targets in the yaml file.');
  }
  const targetKeys = Object.keys(deploymentProject.doc || {});
  const yamlTargets = yamlDocument || {};
  assertTargetsCanRun(deploymentProject.doc, { runtime, kind, projectRoot });
  const dryRuns = new Map();
  for (const targetName of targetKeys) {
    dryRuns.set(targetName, isTargetDryRun(deploymentProject.doc[targetName]));
  }
  const secrets = resolvedTargetSecrets || await resolveAllTargetSecrets(deploymentProject.doc, {
    projectDir: projectRoot,
    hostSecret,
    dryRuns,
  });
  try {
    for (let i = 0; i < targetKeys.length; i++) {
      const targetName = targetKeys[i];
      const deploymentProjectTarget = deploymentProject.doc[targetName];
      deploymentProjectTarget.name = targetName;
      const yamlTarget = yamlTargets.get(targetName);
      const resolvedSecret = secrets.get(targetName);
      const dryRun = dryRuns.get(targetName);
      await deployTo({ ...apiContext, deploymentProject, deploymentProjectTarget, yamlTarget, resolvedSecret, dryRun });
    }
  } finally {
    if (deploymentProject.isDirty === true) {
      await deploymentProject.save();
    }
  }
  return secrets;
}

export default deployTo;

async function deployTo(apiContext) {

  // Destructure the apiContext to get needed variables
  const {
    atom,
    packageDependencies,
    context,
    deploymentProjectTarget,
    setProgress,
    deploymentProject,
    yamlTarget,
    resolvedSecret
  } = apiContext;

  // Early exit if the target is not enabled
  if (deploymentProjectTarget.enabled !== true) return;

  const type = deploymentProjectTarget.type;
  const dryRun = typeof apiContext.dryRun === 'boolean' ? apiContext.dryRun : isTargetDryRun(deploymentProjectTarget);

  try {
    // Handle the first set of deployment types
    if (type === "atom") {
      await (await import('../atom/index.js')).default({ ...apiContext, dryRun });
    } else if (type === "npm") {
      await (await import('../npm/index.js')).default({ ...apiContext, dryRun });
    } else if (type === "gcs") {
      await (await import('../gcs/index.js')).default({ ...apiContext, dryRun });
    }
    // Handle the second set of deployment types
    else if (type === 'crates') {
      await (await import('../crates/index.js')).default({
        atom,
        target: deploymentProjectTarget,
        onProgress: setProgress,
        projectDir: context.projectDir,
        dependencies: packageDependencies,
        context,
        deploymentProject,
        yamlTarget,
        resolvedSecret,
        dryRun,
      });
    } else if (type === 'binary') {
      await (await import('../binary/index.js')).default({
        atom,
        target: deploymentProjectTarget,
        onProgress: setProgress,
        projectDir: context.projectDir,
        dependencies: packageDependencies,
        context,
        deploymentProject,
        yamlTarget,
        dryRun,
      });
    } else if (type === 'image') {
      await (await import('../image/index.js')).default({
        atom,
        target: deploymentProjectTarget,
        onProgress: setProgress,
        projectDir: context.projectDir,
        dependencies: packageDependencies,
        context,
        deploymentProject,
        yamlTarget,
        dryRun,
      });
    } else {
      throw new Error(`Unsupported deploy target type '${type}'. Supported: ${SUPPORTED_TYPES_LABEL}.`);
    }
  } catch (error) {
    // Print the full error (including stack) only when debugging is requested;
    // callers report error.message cleanly once.
    if (process.env.DEBUG || process.env.FNET_DEBUG) {
      console.error(`Error during deployment for type "${type}":`, error);
    }
    throw error;
  }
}