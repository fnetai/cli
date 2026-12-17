import fnetConfig from '@fnet/config';
import fnetDeployer from './deployer.js';
import semver from 'semver';

export default async function deployToDocker({
  atom,
  target,
  onProgress,
  projectDir,
  dependencies,
  context,
  yamlTarget
}) {

  const deployerName = 'docker';
  const dryRun = target.dryRun === true;

  if (onProgress) {
    await onProgress({
      message: dryRun
        ? `Staging ${deployerName} package (dry-run; nothing built or bumped).`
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
  params.dependencies = structuredClone(dependencies);

  const args = {
    atom,
    params,
    config: config?.config,
    src: projectDir,
    dest: projectDir,
    dryRun,
  }

  const result = await fnetDeployer(args);

  if (!dryRun) {
    target.params.version = nextVersion; // TODO: remove this line
    target.version = nextVersion;
    yamlTarget.set('version', nextVersion);
  }

  return {
    deployer: result,
  };
}