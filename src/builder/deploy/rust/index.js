import fnetConfig from '@fnet/config';
import fnetDeploy from './deployer.js';
import semver from 'semver';

export default async function deployToRust({
  atom,
  target,
  onProgress,
  projectDir,
  dependencies,
  context,
  yamlTarget
}) {

  const deployerName = 'Rust';

  if (onProgress) {
    await onProgress({
      message: `Deploying JS app bundle as a legacy Rust warp static-file server (unrelated to the Rust fnode runtime / crates.io).`
    });
  }

  const config = target?.config ? await fnetConfig({
    name: target.config,
    dir: projectDir,
    optional: true,
    transferEnv:false,
    tags: context.tags
  }) : undefined;

  const nextVersion = semver.inc(target.version || "0.1.0", "patch");
  target.params.version = nextVersion; // TODO: remove this line
  target.version = nextVersion;
  yamlTarget.set('version', nextVersion);

  const params = structuredClone(target.params);

  params.dependencies = structuredClone(dependencies);

  const args = {
    atom,
    params,
    config: config?.config,
    src: projectDir,
    dest: projectDir,
  }

  const result = await fnetDeploy(args);

  return {
    deployer: result,
  };
}