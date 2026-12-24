import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import { runProcess } from '../../../utils/run-process.js';
import fnetConfig from '@fnet/config';

export default async function deployToGcs({ setProgress, context, deploymentProject, deploymentProjectTarget: target, yamlTarget }) {

  await setProgress({ message: "Deploying it as gcs package." });

  const projectDir = context.projectDir;
  const packageJSONPath = path.resolve(projectDir, 'package.json');

  const packageJSONContent = fs.readFileSync(packageJSONPath);

  const packageJSON = JSON.parse(packageJSONContent);

  packageJSON.name = target.params.name;
  packageJSON.version = semver.inc(target.version, "patch");

  delete packageJSON.scripts;
  delete packageJSON.devDependencies;

  fs.writeFileSync(packageJSONPath, JSON.stringify(packageJSON, null, "\t"));

  const { file: pmFile, data: gcsConfig } = await fnetConfig({
    name: target.config || "gcs",
    dir: context.projectDir,
    tags: context.tags
  });
  
  const args = [
    `--projectId=${gcsConfig.env.GCS_PROJECT_ID}`,
    `--bucketName=${gcsConfig.env.GCS_BUCKET_NAME}`,
    `--keyFilename=${path.resolve(path.dirname(pmFile), gcsConfig.env.GCS_UPLOADER_KEY_FILE)}`,
    `--dir=${projectDir}`,
    '--pattern=dist/**/**',
    '--pattern=bin/**/**',
    '--pattern=test/**/**',
    '--pattern=*.html',
    `--destDir=${packageJSON.name}/${packageJSON.version}`,
    '--metadata.cacheControl=public, max-age=31536000, immutable',
  ];

  console.log(['fnet-files-to-gcs', ...args].join(' '));

  if (gcsConfig.env.DOMAIN) args.push(`--domain=${gcsConfig.env.DOMAIN}`);

  if (target.dry_run === true || target.params.dry_run === true) args.push('--dryRun');

  await runProcess('fnet-files-to-gcs', args, { stdio: 'stream', throwOnError: true });

  // restore
  fs.writeFileSync(packageJSONPath, packageJSONContent);

  if (target.dryRun === true) return;

  deploymentProject.isDirty = true;
  target.version = packageJSON.version;
  yamlTarget.set('version', packageJSON.version);
}