import fnetConfig from '@fnet/config';
import fnetDeploy from './deployer.js';
import semver from 'semver';
import { normalizePythonDependencies } from '../../common/python-requirements.js';

export default async function deployToPypi({
  atom,
  target,
  onProgress,
  projectDir,
  dependencies,
  context,
  yamlTarget
}) {

  const customEntry = atom?.entryPath || context?.project?.entryPath;
  if (customEntry) {
    throw new Error(
      `The pypi target does not support custom entry files (entry: ${customEntry}). ` +
      `Under Python, entry: / --entry applies to running the CLI from .workspace; remove it to deploy src/index.py to PyPI.`
    );
  }

  const deployerName = 'pypi';
  const dryRun = target.dryRun === true;

  if (onProgress) {
    await onProgress({
      message: dryRun
        ? `Staging ${deployerName} package (dry-run; nothing uploaded or bumped).`
        : `Deploying it as ${deployerName} package.`
    });
  }

  const config = target?.config ? await fnetConfig({
    name: target.config,
    dir: projectDir,
    optional: true,
    transferEnv: false,
    tags: context.tags
  }) : undefined;

  const nextVersion = semver.inc(target.version || "0.1.0", "patch");
  const params = structuredClone(target.params || {});
  params.version = nextVersion;
  params.dependencies = normalizePythonDependencies(structuredClone(dependencies || []));

  const args = {
    atom,
    params,
    config: config?.config,
    src: projectDir,
    dest: projectDir,
    dryRun,
  };

  const result = await fnetDeploy(args);

  if (!dryRun) {
    target.params.version = nextVersion; // TODO: remove this line
    target.version = nextVersion;
    yamlTarget.set('version', nextVersion);
  }

  return {
    deployer: result,
  };
}
