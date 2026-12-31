import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import { runProcess } from '../../../utils/run-process.js';
import fnetConfig from '@fnet/config';
import { splitCopyTargetsForApp } from '../../common/copy-targets.js';
import { projectRootOf } from '../../../utils/workspace.js';
import { assertNoBlockedOutputFiles, copyTreeDereferenced, listFilesRecursive, stageCopiedFiles } from '../copied-files.js';
import { isTargetDryRun } from '../../common/deploy-dry-run.js';

const BUN_GCS_OUTPUT_DIRS = ['dist', 'bin', 'test'];
const BUN_GCS_PATTERNS = [...BUN_GCS_OUTPUT_DIRS.map((d) => `${d}/**/**`), '*.html'];

export default async function deployToGcs({ atom, setProgress, context, deploymentProject, deploymentProjectTarget: target, yamlTarget, dryRun: dryRunArg }) {
  await setProgress({ message: "Deploying it as gcs package." });

  const projectDir = context.projectDir;
  const projectRootDir = context?.project?.projectDir || projectRootOf(projectDir) || projectDir;
  const targetName = target?.name || 'gcs';
  const runtimeType = atom?.doc?.features?.runtime?.type || 'bun';
  const dryRun = typeof dryRunArg === 'boolean' ? dryRunArg : isTargetDryRun(target);
  const pkgName = target.params.name;
  const nextVersion = semver.inc(target.version, "patch");

  const rawCopyTargets = atom?.doc?.features?.copy_enabled === true
    ? (Array.isArray(atom?.doc?.features?.copy_targets) ? atom.doc.features.copy_targets : [])
    : [];
  const appDir = atom?.doc?.features?.app?.dir || './dist/app/esm';
  const { pageTargets, otherTargets } = rawCopyTargets.length > 0
    ? splitCopyTargetsForApp(rawCopyTargets, appDir)
    : { pageTargets: [], otherTargets: [] };

  let uploadDir = projectDir;
  let patterns = BUN_GCS_PATTERNS;
  let cleanup = () => {};

  if (runtimeType === 'rust') {
    const pageAppDir = path.join(projectDir, '.page', 'dist', 'app');
    if (listFilesRecursive(pageAppDir).length === 0) {
      throw new Error(
        `The target '${targetName}' (gcs) uploads a project's browser page, but this Rust project has no built page. ` +
        `Enable features.cli.app.enabled: true on a Rust flow and build first.`
      );
    }

    const outRoot = path.resolve(projectDir, '.out');
    fs.mkdirSync(outRoot, { recursive: true });
    const stageDir = fs.mkdtempSync(path.join(outRoot, '.gcs-stage-'));
    uploadDir = stageDir;
    patterns = ['**/**'];
    cleanup = () => fs.rmSync(stageDir, { recursive: true, force: true });

    try {
      await stageCopiedFiles({
        copyTargetsList: pageTargets,
        workspaceDir: projectDir,
        projectRootDir,
        destDir: projectDir,
        archiveBinName: null,
        targetName,
        targetType: 'gcs',
        write: false,
      });

      copyTreeDereferenced(pageAppDir, path.join(stageDir, 'dist', 'app'), {
        projectRootDir,
        workspaceDir: path.join(projectDir, '.page'),
        targetName,
        targetType: 'gcs',
        insideCopiedFolder: false,
      });

      await stageCopiedFiles({
        copyTargetsList: otherTargets,
        workspaceDir: projectDir,
        projectRootDir,
        destDir: stageDir,
        archiveBinName: null,
        targetName,
        targetType: 'gcs',
      });
    } catch (err) {
      cleanup();
      throw err;
    }
  } else {
    // Check both page and non-page features.copy targets and the actual outgoing files
    // before mutating package.json or uploading.
    await stageCopiedFiles({
      copyTargetsList: [...pageTargets, ...otherTargets],
      workspaceDir: projectDir,
      projectRootDir,
      destDir: projectDir,
      archiveBinName: null,
      targetName,
      targetType: 'gcs',
      write: false,
    });
    assertNoBlockedOutputFiles({
      projectDir,
      projectRootDir,
      copyTargetsList: [...pageTargets, ...otherTargets],
      outputDirs: BUN_GCS_OUTPUT_DIRS,
      targetName,
      targetType: 'gcs',
    });

    const packageJSONPath = path.resolve(projectDir, 'package.json');
    const packageJSONContent = fs.readFileSync(packageJSONPath);
    const packageJSON = JSON.parse(packageJSONContent);

    packageJSON.name = pkgName;
    packageJSON.version = nextVersion;

    delete packageJSON.scripts;
    delete packageJSON.devDependencies;

    fs.writeFileSync(packageJSONPath, JSON.stringify(packageJSON, null, "\t"));
    cleanup = () => fs.writeFileSync(packageJSONPath, packageJSONContent);
  }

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
      `--dir=${uploadDir}`,
      ...patterns.map((p) => `--pattern=${p}`),
      `--destDir=${pkgName}/${nextVersion}`,
      '--metadata.cacheControl=public, max-age=31536000, immutable',
    ];

    console.log(['fnet-files-to-gcs', ...args].join(' '));

    if (gcsConfig.env.DOMAIN) args.push(`--domain=${gcsConfig.env.DOMAIN}`);
    if (dryRun) args.push('--dryRun');

    await runProcess('fnet-files-to-gcs', args, { stdio: 'stream', throwOnError: true });
  } finally {
    cleanup();
  }

  if (dryRun) {
    console.log(`Dry run: ${targetName} (${pkgName} ${nextVersion}) previewed with --dryRun. Version was not bumped.`);
    return;
  }

  deploymentProject.isDirty = true;
  target.version = nextVersion;
  yamlTarget?.set('version', nextVersion);
}