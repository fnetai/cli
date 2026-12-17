import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import fnetConfig from '@fnet/config';
import fnetDeploy from './deployer.js';
import semver from 'semver';
import { normalizePythonDependencies } from '../../common/python-requirements.js';

function nonEmptyString(val) {
  return typeof val === 'string' && val.trim() ? val.trim() : null;
}

function extractTwineEnv(envMap) {
  if (!envMap || typeof envMap !== 'object') return null;

  const username = nonEmptyString(envMap.TWINE_USERNAME);
  const password = nonEmptyString(envMap.TWINE_PASSWORD);
  const apiToken = nonEmptyString(envMap.TWINE_API_TOKEN);

  let auth = null;
  if (username && password) {
    auth = { TWINE_USERNAME: username, TWINE_PASSWORD: password };
  } else if (apiToken) {
    auth = { TWINE_USERNAME: '__token__', TWINE_PASSWORD: apiToken };
  } else {
    return null;
  }

  for (const extraKey of ['TWINE_REPOSITORY_URL', 'TWINE_REPOSITORY', 'TWINE_CERT']) {
    const val = nonEmptyString(envMap[extraKey]);
    if (val) auth[extraKey] = val;
  }
  return auth;
}

/**
 * Resolve credentials for live `twine upload` (mirroring `resolveCratesCredentials`).
 * Precedence:
 *   1. `.fnet/<config>.fnet` (`env.TWINE_USERNAME` + `env.TWINE_PASSWORD`, or `env.TWINE_API_TOKEN` -> `__token__`).
 *      Default config name is `target.config || 'pypi'`, falling back to `'pyip'` when `target.config` is unset.
 *   2. Shell environment (`TWINE_USERNAME` + `TWINE_PASSWORD`, or `TWINE_API_TOKEN` -> `__token__`).
 *   3. Existence of `~/.pypirc` (never read by Flownet; delegated to twine).
 * Never returns secrets in error messages; callers pass `childEnv` only to the twine child process.
 */
export async function resolvePypiCredentials({
  target,
  projectDir,
  projectRootDir,
  tags,
  env = process.env,
  homeDir,
}) {
  const effectiveHome = nonEmptyString(homeDir) || nonEmptyString(env?.HOME) || nonEmptyString(env?.USERPROFILE) || os.homedir();
  const targetName = target?.name || 'pypi';
  const explicitConfig = nonEmptyString(target?.config);
  const configNames = explicitConfig ? [explicitConfig] : ['pypi', 'pyip'];
  const searchDirs = [];
  if (projectRootDir) searchDirs.push(projectRootDir);
  if (projectDir && projectDir !== projectRootDir) searchDirs.push(projectDir);

  // @fnet/config reads process.env.HOME; temporarily set it to effectiveHome when different
  // so temp HOME environments are honored consistently.
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const overrideHome = effectiveHome && effectiveHome !== prevHome;
  if (overrideHome) {
    process.env.HOME = effectiveHome;
    if (prevUserProfile !== undefined) process.env.USERPROFILE = effectiveHome;
  }

  let loadedConfig = null;
  try {
    for (const configName of configNames) {
      const cfgRes = await fnetConfig({
        name: configName,
        dir: searchDirs.length > 0 ? searchDirs : projectDir,
        optional: true,
        transferEnv: false,
        tags,
      });
      const data = cfgRes?.data || cfgRes?.config;
      if (data && !loadedConfig) loadedConfig = data;
      const childEnv = extractTwineEnv(data?.env);
      if (childEnv) {
        return { source: 'config', configName, childEnv, config: data };
      }
    }
  } finally {
    if (overrideHome) {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
    }
  }

  const fromEnv = extractTwineEnv(env);
  if (fromEnv) {
    return { source: 'env', configName: null, childEnv: fromEnv, config: loadedConfig };
  }

  const pypircPath = nonEmptyString(env?.TWINE_CONFIG_FILE) || path.join(effectiveHome, '.pypirc');
  if (fs.existsSync(pypircPath)) {
    return { source: 'pypirc', configName: null, childEnv: {}, config: loadedConfig };
  }

  const primaryName = explicitConfig || 'pypi';
  throw new Error(
    `The target '${targetName}' (pypi) has no credentials for PyPI. ` +
    `Provide TWINE_API_TOKEN (or TWINE_USERNAME and TWINE_PASSWORD) in .fnet/${primaryName}.fnet` +
    `${explicitConfig ? '' : ' (or .fnet/pyip.fnet)'} under env:, ` +
    `set TWINE_API_TOKEN (or TWINE_USERNAME and TWINE_PASSWORD) in the environment, ` +
    `or configure ~/.pypirc. ` +
    `To verify packaging without credentials, set dryRun: true.`
  );
}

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
  const projectRootDir = context?.project?.projectDir || projectDir;

  // Fail fast before staging/building when live publish has no credentials anywhere.
  let credentials = null;
  let configData;
  if (!dryRun) {
    credentials = await resolvePypiCredentials({
      target,
      projectDir,
      projectRootDir,
      tags: context?.tags,
    });
    configData = credentials.config;
  } else if (target?.config) {
    const cfgRes = await fnetConfig({
      name: target.config,
      dir: projectRootDir !== projectDir ? [projectRootDir, projectDir] : projectDir,
      optional: true,
      transferEnv: false,
      tags: context?.tags,
    });
    configData = cfgRes?.config || cfgRes?.data;
  }

  if (onProgress) {
    await onProgress({
      message: dryRun
        ? `Staging ${deployerName} package (dry-run; nothing uploaded or bumped).`
        : `Deploying it as ${deployerName} package.`
    });
  }

  const nextVersion = semver.inc(target.version || "0.1.0", "patch");
  const params = structuredClone(target.params || {});
  params.version = nextVersion;
  params.dependencies = normalizePythonDependencies(structuredClone(dependencies || []));

  const args = {
    atom,
    params,
    config: configData,
    src: projectDir,
    dest: projectDir,
    dryRun,
    credentialsEnv: credentials?.childEnv || {},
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
