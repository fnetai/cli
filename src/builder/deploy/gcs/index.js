import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import { runProcess } from '../../../utils/run-process.js';
import fnetConfig from '@fnet/config';
import { splitCopyTargetsForApp } from '../../common/copy-targets.js';
import { projectRootOf } from '../../../utils/workspace.js';
import { stageBinaryExtraFiles } from '../binary/index.js';

function hasAnyRegularFile(dir) {
  if (!fs.existsSync(dir)) return false;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isFile()) return true;
    if (entry.isDirectory() && hasAnyRegularFile(full)) return true;
  }
  return false;
}

function copyRegularTree(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyRegularTree(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

export default async function deployToGcs({ atom, setProgress, context, deploymentProject, deploymentProjectTarget: target, yamlTarget }) {
  await setProgress({ message: "Deploying it as gcs package." });

  const projectDir = context.projectDir;
  const targetName = target?.name || 'gcs';
  const runtimeType = atom?.doc?.features?.runtime?.type || 'bun';
  const dryRun = (
    target?.dryRun === true ||
    target?.dry_run === true ||
    target?.params?.dryRun === true ||
    target?.params?.dry_run === true
  );
  const pkgName = target.params.name;
  const nextVersion = semver.inc(target.version, "patch");

  if (runtimeType === 'rust') {
    const pageAppDir = path.join(projectDir, '.page', 'dist', 'app');
    if (!hasAnyRegularFile(pageAppDir)) {
      throw new Error(
        `The target '${targetName}' (gcs) uploads a project's browser page, but this Rust project has no built page. ` +
        `Enable features.cli.app.enabled: true on a Rust flow and build first.`
      );
    }

    const projectRootDir = context?.project?.projectDir || projectRootOf(projectDir) || projectDir;
    const outRoot = path.resolve(projectDir, '.out');
    fs.mkdirSync(outRoot, { recursive: true });
    const stageDir = fs.mkdtempSync(path.join(outRoot, '.gcs-stage-'));

    try {
      copyRegularTree(pageAppDir, path.join(stageDir, 'dist', 'app'));

      const rawCopyTargets = atom?.doc?.features?.copy_enabled === true
        ? (Array.isArray(atom?.doc?.features?.copy_targets) ? atom.doc.features.copy_targets : [])
        : [];
      const appDir = atom?.doc?.features?.app?.dir || './dist/app/esm';
      const otherCopyTargets = rawCopyTargets.length > 0
        ? splitCopyTargetsForApp(rawCopyTargets, appDir).otherTargets
        : [];

      const extraFiles = await stageBinaryExtraFiles({
        copyTargetsList: otherCopyTargets,
        workspaceDir: projectDir,
        projectRootDir,
        destDir: stageDir,
        archiveBinName: null,
        targetName,
        targetType: 'gcs',
      });

      const { file: pmFile, data: gcsConfig } = await fnetConfig({
        name: target.config || "gcs",
        dir: context.projectDir,
        tags: context.tags
      });

      const patterns = ['dist/**/**'];
      const seenPatterns = new Set(patterns);
      for (const rel of extraFiles) {
        if (!rel.startsWith('dist/') && !seenPatterns.has(rel)) {
          seenPatterns.add(rel);
          patterns.push(rel);
        }
      }

      const args = [
        `--projectId=${gcsConfig.env.GCS_PROJECT_ID}`,
        `--bucketName=${gcsConfig.env.GCS_BUCKET_NAME}`,
        `--keyFilename=${path.resolve(path.dirname(pmFile), gcsConfig.env.GCS_UPLOADER_KEY_FILE)}`,
        `--dir=${stageDir}`,
        ...patterns.map((p) => `--pattern=${p}`),
        `--destDir=${pkgName}/${nextVersion}`,
        '--metadata.cacheControl=public, max-age=31536000, immutable',
      ];

      console.log(['fnet-files-to-gcs', ...args].join(' '));

      if (gcsConfig.env.DOMAIN) args.push(`--domain=${gcsConfig.env.DOMAIN}`);
      if (dryRun) args.push('--dryRun');

      await runProcess('fnet-files-to-gcs', args, { stdio: 'stream', throwOnError: true });
    } finally {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
  } else {
    const packageJSONPath = path.resolve(projectDir, 'package.json');
    const packageJSONContent = fs.readFileSync(packageJSONPath);
    const packageJSON = JSON.parse(packageJSONContent);

    packageJSON.name = pkgName;
    packageJSON.version = nextVersion;

    delete packageJSON.scripts;
    delete packageJSON.devDependencies;

    fs.writeFileSync(packageJSONPath, JSON.stringify(packageJSON, null, "\t"));

    try {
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
      if (dryRun) args.push('--dryRun');

      await runProcess('fnet-files-to-gcs', args, { stdio: 'stream', throwOnError: true });
    } finally {
      fs.writeFileSync(packageJSONPath, packageJSONContent);
    }
  }

  if (dryRun) return;

  deploymentProject.isDirty = true;
  target.version = nextVersion;
  yamlTarget?.set('version', nextVersion);
}