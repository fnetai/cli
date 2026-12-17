import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import fnetConfig from '@fnet/config';
import fnetDeploy from './deployer.js';
import semver from 'semver';
import { mergePythonDependencies } from '../../common/python-requirements.js';
import { computePythonCliMeta } from '../../api/init-features/python.js';
import { fillProjectResources } from '../../api/project-resources/index.js';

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

const CONFIG_EXTENSIONS = ['.yml', '.yaml', '.fnet.yml', '.fnet.yaml', '.fnet'];
const CONFIG_PROJECT_RELS = ['./.fnet/', '../.fnet/', '../../.fnet/', '../../../.fnet/'];

function findConfigFileWithCustomHome(configName, searchDirs, homeDir) {
  for (const dir of searchDirs) {
    if (!dir) continue;
    for (const rel of CONFIG_PROJECT_RELS) {
      for (const ext of CONFIG_EXTENSIONS) {
        const candidate = path.resolve(dir, rel, `${configName}${ext}`);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  if (homeDir) {
    for (const ext of CONFIG_EXTENSIONS) {
      const candidate = path.resolve(homeDir, '.fnet', `${configName}${ext}`);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Resolve credentials for live `twine upload` (mirroring `resolveCratesCredentials`).
 * Precedence:
 *   0. `params.credentials: 'twine'` -> skip existence check and let twine's keyring /
 *      credential provider resolve credentials.
 *   1. `.fnet/<config>.fnet` (`env.TWINE_USERNAME` + `env.TWINE_PASSWORD`, or `env.TWINE_API_TOKEN` -> `__token__`).
 *      Default config name is `target.config || 'pypi'`, falling back to `'pyip'` when `target.config` is unset.
 *   2. Shell environment (`TWINE_USERNAME` + `TWINE_PASSWORD`, or `TWINE_API_TOKEN` -> `__token__`).
 *   3. Existence of `~/.pypirc` (or `TWINE_CONFIG_FILE`) — never read by Flownet; delegated to twine.
 * Never returns raw config data or mutates `process.env`; callers pass `childEnv` only to the twine child process.
 */
export async function resolvePypiCredentials({
  target,
  projectDir,
  projectRootDir,
  tags,
  env = process.env,
  homeDir,
}) {
  const targetName = target?.name || 'pypi';
  const credentialsMode = target?.params?.credentials;
  if (credentialsMode !== undefined && credentialsMode !== null) {
    const mode = String(credentialsMode).trim().toLowerCase();
    if (mode === 'twine') {
      return { source: 'twine-provider', configName: null, childEnv: {} };
    }
    if (mode !== 'auto' && mode !== '') {
      throw new Error(
        `The target '${targetName}' (pypi) has invalid params.credentials: ${JSON.stringify(credentialsMode)}. ` +
        `Use 'auto' (default) or 'twine' (delegate to twine's keyring / credential provider).`
      );
    }
  }

  const hasCustomHome = Boolean(nonEmptyString(homeDir));
  const effectiveHome = nonEmptyString(homeDir) || nonEmptyString(env?.HOME) || nonEmptyString(env?.USERPROFILE) || os.homedir();
  const explicitConfig = nonEmptyString(target?.config);
  const configNames = explicitConfig ? [explicitConfig] : ['pypi', 'pyip'];
  const searchDirs = [];
  if (projectRootDir) searchDirs.push(projectRootDir);
  if (projectDir && projectDir !== projectRootDir) searchDirs.push(projectDir);

  for (const configName of configNames) {
    let cfgRes = null;
    if (hasCustomHome) {
      const matchedFile = findConfigFileWithCustomHome(configName, searchDirs, effectiveHome);
      if (matchedFile) {
        cfgRes = await fnetConfig({
          file: matchedFile,
          optional: true,
          transferEnv: false,
          tags,
        });
      }
    } else {
      cfgRes = await fnetConfig({
        name: configName,
        dir: searchDirs.length > 0 ? searchDirs : projectDir,
        optional: true,
        transferEnv: false,
        tags,
      });
    }
    const data = cfgRes?.data || cfgRes?.config;
    const childEnv = extractTwineEnv(data?.env);
    if (childEnv) {
      return { source: 'config', configName, childEnv };
    }
  }

  const fromEnv = extractTwineEnv(env);
  if (fromEnv) {
    return { source: 'env', configName: null, childEnv: fromEnv };
  }

  const pypircPath = nonEmptyString(env?.TWINE_CONFIG_FILE) || path.join(effectiveHome, '.pypirc');
  if (fs.existsSync(pypircPath)) {
    return { source: 'pypirc', configName: null, childEnv: {} };
  }

  const primaryName = explicitConfig || 'pypi';
  throw new Error(
    `The target '${targetName}' (pypi) has no credentials for PyPI. ` +
    `Provide TWINE_API_TOKEN (or TWINE_USERNAME and TWINE_PASSWORD) in .fnet/${primaryName}.fnet` +
    `${explicitConfig ? '' : ' (or .fnet/pyip.fnet)'} under env:, ` +
    `set TWINE_API_TOKEN (or TWINE_USERNAME and TWINE_PASSWORD) in the environment, ` +
    `configure ~/.pypirc, or set params.credentials: twine when using keyring. ` +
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
  // Credential lookup stays completely separate from template render `config`.
  const credentials = dryRun
    ? null
    : await resolvePypiCredentials({
      target,
      projectDir,
      projectRootDir,
      tags: context?.tags,
    });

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
    tags: context?.tags
  }) : undefined;

  const nextVersion = semver.inc(target.version || "0.1.0", "patch");
  const params = structuredClone(target.params || {});
  params.version = nextVersion;
  if (atom?.doc?.features?.mcp_project_resources?.some((r) => r.kind === 'readme' && r.text === undefined)) {
    await fillProjectResources({
      features: atom.doc.features,
      projectDir,
    });
  }
  const pythonCli = atom?.pythonCli || computePythonCliMeta(atom?.doc);
  const { setupDependencies } = mergePythonDependencies(
    structuredClone(dependencies || []),
    [],
    pythonCli.requiredPackages || []
  );
  params.dependencies = setupDependencies;

  const args = {
    atom,
    params,
    config: config?.config,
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
