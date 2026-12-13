import { askedOf } from '../atom/asked.js';

// Target types that are no longer in the CLI, and what each one's message says.
// - The five that published to the earlier Atom (gone since 1.36.0): that Atom is not run any
//   more. The new one (fnetai/atom) has a target of its own, type: atom (../atom).
// - red (a Node-RED flow, gone since 1.37.0): it could not run, the templates it read were
//   never in the CLI (fnetai/cli#141).
const EARLIER_ATOM = (type) => `which published to the earlier Atom and is no longer in the Flownet CLI (since 1.36.0). Remove the target or turn it off (enabled: false); to publish a package, use type: npm, and to publish into an Atom, type: atom.`;
const REMOVED_TYPES = {
  'lib': EARLIER_ATOM,
  'fnet-package': EARLIER_ATOM,
  'fnet-form': EARLIER_ATOM,
  'fnet-node': EARLIER_ATOM,
  'fnet-flow': EARLIER_ATOM,
  'red': () => `which is no longer in the Flownet CLI (since 1.37.0): it deployed a Node-RED flow and could not run. Remove the target or turn it off (enabled: false).`,
};

/**
 * Stops a deploy before any of its targets runs when an enabled one cannot run: nothing is
 * published and no version is raised.
 * @param {Object} targets - The targets of a project, by name.
 */
export function assertTargetsCanRun(targets) {
  for (const [name, target] of Object.entries(targets || {})) {
    if (target?.enabled !== true) continue;
    if (Object.hasOwn(REMOVED_TYPES, target.type)) {
      throw new Error(`The target '${name}' has type: ${target.type}, ${REMOVED_TYPES[target.type](target.type)}`);
    }
    // What an atom target needs and can be seen here, so that it does not fail at its turn,
    // after the targets before it have published.
    if (target.type === 'atom' && (typeof target.params?.name !== 'string' || !/^@[^/]+\/[^/]+$/.test(target.params.name))) {
      throw new Error(`The target '${name}' (atom) needs params.name: the name it is published under in the registry, @scope/name.`);
    }
    // ... and what it asks beyond publishing (params.runs, params.address) has to read.
    if (target.type === 'atom') askedOf({ ...target, name });
  }
}

export default async (apiContext) => {

  // Destructure the apiContext to get needed variables
  const {
    atom,
    packageDependencies,
    context,
    deploymentProjectTarget,
    setProgress,
    deploymentProject,
    yamlTarget
  } = apiContext;

  // Early exit if the target is not enabled
  if (deploymentProjectTarget.enabled !== true) return;

  const type = deploymentProjectTarget.type;

  try {
    // Handle the first set of deployment types
    if (type === "atom") {
      await (await import('../atom/index.js')).default({ ...apiContext });
    } else if (type === "npm") {
      await (await import('../npm/index.js')).default({ ...apiContext });
    } else if (type === "gcs") {
      await (await import('../gcs/index.js')).default({ ...apiContext });
    } else if (type === "gitlab") {
      await (await import('../gitlab/index.js')).default({ ...apiContext });
    }
    // Handle the second set of deployment types
    else if (type === 'nextjs') {
      await (await import('../nextjs/index.js')).default({
        atom,
        target: deploymentProjectTarget,
        onProgress: setProgress,
        projectDir: context.projectDir,
        dependencies: packageDependencies,
        context,
        yamlTarget
      });
      deploymentProject.isDirty = true;
    } else if (type === 'webos') {
      await (await import('../webos/index.js')).default({
        atom,
        target: deploymentProjectTarget,
        onProgress: setProgress,
        projectDir: context.projectDir,
        dependencies: packageDependencies,
        context,
        yamlTarget
      });
      deploymentProject.isDirty = true;
    } else if (type === 'electron') {
      await (await import('../electron/index.js')).default({
        atom,
        target: deploymentProjectTarget,
        onProgress: setProgress,
        projectDir: context.projectDir,
        dependencies: packageDependencies,
        context,
        yamlTarget
      });
      deploymentProject.isDirty = true;
    } else if (type === 'docker') {
      await (await import('../docker/index.js')).default({
        atom,
        target: deploymentProjectTarget,
        onProgress: setProgress,
        projectDir: context.projectDir,
        dependencies: packageDependencies,
        context,
        yamlTarget
      });
      deploymentProject.isDirty = true;
    } else if (type === 'ios') {
      await (await import('../ios-app/index.js')).default({
        atom,
        target: deploymentProjectTarget,
        onProgress: setProgress,
        projectDir: context.projectDir,
        dependencies: packageDependencies,
        context,
        yamlTarget
      });
      deploymentProject.isDirty = true;
    } else if (type === 'macos') {
      await (await import('../macos-app/index.js')).default({
        atom,
        target: deploymentProjectTarget,
        onProgress: setProgress,
        projectDir: context.projectDir,
        dependencies: packageDependencies,
        context,
        yamlTarget
      });
      deploymentProject.isDirty = true;
    } else if (type === 'rust') {
      await (await import('../rust/index.js')).default({
        atom,
        target: deploymentProjectTarget,
        onProgress: setProgress,
        projectDir: context.projectDir,
        dependencies: packageDependencies,
        context,
        yamlTarget
      });
      deploymentProject.isDirty = true;
    } else if (type === 'pypi') {
      await (await import('../pypi/index.js')).default({
        atom,
        target: deploymentProjectTarget,
        onProgress: setProgress,
        projectDir: context.projectDir,
        dependencies: packageDependencies,
        context,
        yamlTarget
      });
      deploymentProject.isDirty = true;
    } else {
      console.warn(`No deployer found for type: ${type}`);
      return;
    }
  } catch (error) {
    // Add error handling for require failures or execution errors
    console.error(`Error during deployment for type "${type}":`, error);
    // Re-throw the error or handle it as appropriate for your application
    throw error;
  }
};