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

  const dryRun = target.dryRun === true;

  if (onProgress) {
    await onProgress({
      message: dryRun
        ? `Staging legacy JS web-app Rust warp server (dry-run; cargo build skipped and no version bumped).`
        : `Deploying JS app bundle as a legacy Rust warp static-file server (type: rust-warp; unrelated to the Rust fnode runtime / crates.io).`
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

  const result = await fnetDeploy(args);

  if (!dryRun) {
    if (target.params) target.params.version = nextVersion; // TODO: remove this line
    target.version = nextVersion;
    yamlTarget.set('version', nextVersion);
  }

  return {
    deployer: result,
  };
}