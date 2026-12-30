import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import { runProcess } from '../../../utils/run-process.js';
import fnetConfig from '@fnet/config';
import fnetObjectFromSchema from '@fnet/object-from-schema';
import yaml from 'yaml';

import needBun from '../../common/need-bun.js';
import resolveTemplatePath from '../../../utils/resolve-template-path.js';
import {
  DeploySecretMissingError,
  redactSecretText,
  resolveDeploySecret,
  validateTargetTokenConfig,
} from '../../common/deploy-secret.js';
import { resolveNpmBinNames } from '../../common/deploy-bin.js';
import { isTargetDryRun } from '../../common/deploy-dry-run.js';

import { fileURLToPath } from 'node:url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cwd = process.cwd();

export default async function deployToNpm({ atom, setProgress, context, deploymentProject, deploymentProjectTarget: target, yamlTarget, resolvedSecret, dryRun }) {

  const runtimeType = atom?.doc?.features?.runtime?.type;
  if (atom?.type !== 'workflow' && runtimeType === 'rust') {
    throw new Error(
      `The target '${target.name}' (npm) cannot publish a rust node: type: npm packages a JavaScript build (bun runtime). ` +
      `Rust nodes are native crates, not npm packages. Use type: crates (crates.io) or type: binary (native release archives).`
    );
  }

  const secretName = validateTargetTokenConfig(target.name || 'npm', target);

  await setProgress({ message: "Deploying it as npm package." });

  const projectDir = context.projectDir;
  const packageJSONPath = path.resolve(projectDir, 'package.json');

  const packageJSONContent = fs.readFileSync(packageJSONPath);

  const packageJSON = JSON.parse(packageJSONContent);

  packageJSON.name = target.params.name;

  packageJSON.version = semver.inc(target.version, "patch");

  const binNames = resolveNpmBinNames(target.params.bin, target.name || 'npm');

  if (binNames.length > 0) {
    packageJSON.bin = Object.fromEntries(
      binNames.map((name) => [name, 'dist/cli/esm/index.js'])
    );
  }

  delete packageJSON.scripts;
  delete packageJSON.devDependencies;

  packageJSON.scripts = {
    "serve": "bunx serve ."
  }

  fs.writeFileSync(packageJSONPath, JSON.stringify(packageJSON, null, "\t"));

  const secretRoot = context?.project?.projectDir || context?.projectDir;

  const isDryRun = typeof dryRun === 'boolean' ? dryRun : isTargetDryRun(target);
  if (isDryRun) {
    if (secretName && !resolvedSecret) {
      try {
        await resolveDeploySecret({ name: secretName, projectDir: secretRoot, hostSecret: context?.secret });
      } catch (err) {
        if (err instanceof DeploySecretMissingError) {
          console.warn(`Warning: ${err.message}`);
        } else {
          throw err;
        }
      }
    }
    console.log(`Dry run: ${packageJSON.name} ${packageJSON.version} would be published to npm. Nothing was sent.`);
    return;
  }

  let npmToken;
  if (secretName) {
    const found = (resolvedSecret && !resolvedSecret.missing)
      ? resolvedSecret
      : await resolveDeploySecret({
        name: secretName,
        projectDir: secretRoot,
        hostSecret: context?.secret,
      });
    npmToken = found.value;
  } else {
    // TODO: improve this for all builders/deploys
    const configName = target.config || "npm";
    let npmConfig = (await fnetConfig({ name: configName, dir: context.projectDir, tags: context.tags, optional: true }))?.data;

    if (!npmConfig) {
      // create config from schema
      const schemaPath = resolveTemplatePath('./template/schemas/to-npm.yaml');
      const newConfig = await fnetObjectFromSchema({ schema: schemaPath, tags: context.tags });

      const configProjectDir = context.project.projectDir;
      const dotFnetDir = path.resolve(configProjectDir, '.fnet');
      if (!fs.existsSync(dotFnetDir)) fs.mkdirSync(dotFnetDir);
      fs.writeFileSync(path.resolve(dotFnetDir, `${configName}.fnet`), yaml.stringify(newConfig));
      npmConfig = newConfig;
    }

    npmToken = npmConfig.env.NPM_TOKEN;
  }

  fs.writeFileSync(path.resolve(projectDir, '.npmrc'), '//registry.npmjs.org/:_authToken=${FNET_DEPLOY_NPM_TOKEN}\n');

  const result = await runProcess(needBun('to publish the package'), ['publish', '--access', 'public'], {
    cwd: projectDir,
    stdio: 'stream',
    env: { FNET_DEPLOY_NPM_TOKEN: npmToken },
    redact: npmToken ? (text) => redactSecretText(text, secretName || 'npm_token', npmToken) : undefined,
  });
  if (result.code !== 0) throw new Error('Couldnt publish to npm');

  // restore
  fs.writeFileSync(packageJSONPath, packageJSONContent);

  deploymentProject.isDirty = true;

  target.version = packageJSON.version;
  yamlTarget.set('version', packageJSON.version);
}