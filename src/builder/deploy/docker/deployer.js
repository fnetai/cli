import fs from "node:fs";
import { runProcess } from "../../../utils/run-process.js";
import { renderFromOverlay, renderTemplatesDir } from "../../common/render-template.js";
import path from "node:path";
import { randomUUID } from "node:crypto";
import resolveTemplatePath, { isCliTemplatePath } from '../../../utils/resolve-template-path.js';
import { assertValidEnvVarName } from '../../common/cli-serves.js';
import { buildDockerView } from '../../common/views/docker.js';

function normalizeNullMap(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  let copy = null;
  for (const key of Object.keys(obj)) {
    if (obj[key] === null) {
      if (copy === null) copy = { ...obj };
      copy[key] = '';
    }
  }
  return copy || obj;
}

function normalizeNullList(arr) {
  if (!Array.isArray(arr) || !arr.some((item) => item === null)) return arr;
  return arr.map((item) => (item === null ? '' : item));
}

function normalizeDockerNulls(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return source;
  let copy = null;
  if (Object.prototype.hasOwnProperty.call(source, 'env')) {
    const nextEnv = normalizeNullMap(source.env);
    if (nextEnv !== source.env) {
      copy = copy || { ...source };
      copy.env = nextEnv;
    }
  }
  if (Object.prototype.hasOwnProperty.call(source, 'args')) {
    const nextArgs = normalizeNullMap(source.args);
    if (nextArgs !== source.args) {
      copy = copy || { ...source };
      copy.args = nextArgs;
    }
  }
  if (
    Object.prototype.hasOwnProperty.call(source, 'scripts') &&
    source.scripts &&
    typeof source.scripts === 'object' &&
    !Array.isArray(source.scripts)
  ) {
    let scriptsCopy = null;
    for (const key of ['start', 'end']) {
      if (Object.prototype.hasOwnProperty.call(source.scripts, key)) {
        const nextList = normalizeNullList(source.scripts[key]);
        if (nextList !== source.scripts[key]) {
          scriptsCopy = scriptsCopy || { ...source.scripts };
          scriptsCopy[key] = nextList;
        }
      }
    }
    if (scriptsCopy !== null) {
      copy = copy || { ...source };
      copy.scripts = scriptsCopy;
    }
  }
  return copy || source;
}

export default async ({
  atom,
  params,
  config,
  src,
  dest,
  dryRun = false,
}) => {

  params.name = params.name || "docker";
  params.id = params.id || "com.example.docker";
  params.version = params.version || "0.1.0";
  params.image_base = params.image_base || "node:22-alpine";
  params.image_name = params.image_name || params.name;
  params.template = params.template || "docker";

  params.title = params.title || atom?.doc?.title || params.name || atom?.doc?.name || "Docker Image";
  params.package_name = params.package_name || params.name;
  params.author = params.author || atom?.doc?.author || "Flownet";
  params.description = params.description || atom?.doc?.description || "Docker Image built with Flownet";

  params.vendor = params.vendor || "flownet.ai";

  params.package_dir = params.package_dir || `./.package/${params.name}`;
  params.package_dir = path.resolve(dest, params.package_dir);

  params.out_dir = params.out_dir || `./.out/${params.name}`;
  params.out_dir = path.resolve(dest, params.out_dir);

  // template dir (check user-supplied project template before CLI package templates)
  const relTemplate = `./template/deploy/to-docker/${params.template}`;
  const userTemplateDir = path.resolve(process.cwd(), relTemplate);
  const templateDir = fs.existsSync(userTemplateDir)
    ? userTemplateDir
    : resolveTemplatePath(relTemplate);
  if (!fs.existsSync(templateDir)) throw new Error(`${templateDir} doesn't exist`);
  const isCliTemplate = isCliTemplatePath(templateDir);

  // source dir check
  if (!src || !fs.existsSync(src)) throw new Error(`${src} doesn't exists`);

  // source dist dir check
  const srcDistDir = path.resolve(src, `./dist`);
  if (!fs.existsSync(srcDistDir)) throw new Error(`${srcDistDir} doesn't exists`);

  // dest dir check
  if (!dest || !fs.existsSync(dest)) throw new Error(`${dest} doesn't exists`);

  // Validate cli.serves.host_env before touching package_dir or rendering Dockerfile (Rule 11)
  const cliServesHostEnv = atom?.doc?.features?.cli?.host
    ? atom?.doc?.features?.cli?.serves?.host_env
    : undefined;
  if (cliServesHostEnv !== undefined) {
    assertValidEnvVarName('cli.serves.host_env', cliServesHostEnv);
  }

  if (isCliTemplate && params.template === 'gcloud') {
    const projectId = config?.gcloud?.project_id;
    if (projectId === undefined || projectId === null) {
      throw new Error(
        `Docker deploy target "${params.name}" (template "gcloud") requires "gcloud.project_id" in the deploy config.`
      );
    }
    if (typeof projectId !== 'string') {
      throw new Error(
        `Docker deploy target "${params.name}" (template "gcloud"): "gcloud.project_id" in the deploy config must be a string.`
      );
    }
    if (projectId.trim() === '') {
      throw new Error(
        `Docker deploy target "${params.name}" (template "gcloud") requires "gcloud.project_id" in the deploy config.`
      );
    }
  }

  // remove package dir if exists (only after preflight checks pass)
  if (fs.existsSync(params.package_dir)) fs.rmSync(params.package_dir, { recursive: true });

  // create out directory
  const outDir = path.resolve(dest, params.out_dir);
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  // create package directory
  const packageDir = path.resolve(src, params.package_dir);
  if (!fs.existsSync(packageDir)) fs.mkdirSync(packageDir, { recursive: true });

  // Process files from config.files and params.files
  const processFiles = async (files, outDir) => {
    if (files && Array.isArray(files)) {
      const filesDir = path.resolve(outDir, 'files');
      if (!fs.existsSync(filesDir)) fs.mkdirSync(filesDir, { recursive: true });

      for (let file of files) {
        if (!file.path) {
          throw new Error('Each file must have a "path" property.');
        }

        const uniqueFileName = `${randomUUID()}-${path.basename(file.path)}`;
        const filePathInRenderDir = path.resolve(filesDir, uniqueFileName);

        if (file.srcfile) {
          const srcFilePath = path.resolve(src, file.srcfile);
          if (!fs.existsSync(srcFilePath)) {
            throw new Error(`Source file ${srcFilePath} does not exist.`);
          }
          fs.copyFileSync(srcFilePath, filePathInRenderDir);
          delete file.content;
          delete file.base64;
        } else if (file.content) {
          fs.writeFileSync(filePathInRenderDir, file.content, 'utf8');
        } else if (file.base64) {
          const fileContent = Buffer.from(file.base64, 'base64');
          fs.writeFileSync(filePathInRenderDir, fileContent);
        } else {
          throw new Error('Each file must have either "srcfile", "content", or "base64" property.');
        }

        file.srcfile = path.relative(outDir, filePathInRenderDir);
      }
    }
  };

  // Handle config.files
  await processFiles(config?.files, outDir);

  // Handle params.files
  await processFiles(params?.files, outDir);

  const dockerView = buildDockerView(atom);
  const renderParams = normalizeDockerNulls(params);
  const renderConfig = normalizeDockerNulls(config);

  // Render templates with updated config
  await renderTemplatesDir({
    dir: templateDir,
    outDir: outDir,
    context: {
      atom,
      params: isCliTemplate ? renderParams : params,
      config: isCliTemplate ? renderConfig : config,
      dockerView,
    },
    copyUnmatchedAlso: true,
    overwriteExisting: true,
    strictUndefined: isCliTemplate,
  });

  // Resolve the file (not the folder) so a user project's own `template/deploy/to-docker/`
  // cannot shadow the CLI template. Stored as `.gitignore.njk` because npm never packs a
  // literal `.gitignore` file into the published tarball.
  const toDockerDir = path.dirname(resolveTemplatePath('./template/deploy/to-docker/.gitignore.njk'));
  const templateGitignore = path.join(templateDir, '.gitignore.njk');
  const resolvedGitignore =
    fs.existsSync(templateGitignore) && fs.statSync(templateGitignore).isFile()
      ? templateGitignore
      : path.join(toDockerDir, '.gitignore.njk');
  const gitignoreIsCli = isCliTemplatePath(resolvedGitignore);
  const gitignoreText = await renderFromOverlay({
    dirs: [templateDir, toDockerDir],
    file: '.gitignore.njk',
    context: {
      atom,
      params: gitignoreIsCli ? renderParams : params,
      config: gitignoreIsCli ? renderConfig : config,
      dockerView,
    },
    name: 'deploy/to-docker/.gitignore.njk',
    envOpts: { strictUndefined: gitignoreIsCli },
  });
  fs.writeFileSync(path.join(outDir, '.gitignore'), gitignoreText, 'utf8');

  // Render extra templates
  if (params.additional_template_dir) {
    const additionalTemplateDir = path.resolve(params.additional_template_dir);
    if (!fs.existsSync(additionalTemplateDir)) throw new Error(`${additionalTemplateDir} doesn't exist`);

    await renderTemplatesDir({
      dir: additionalTemplateDir,
      outDir: outDir,
      context: { atom, params, config, dockerView },
      copyUnmatchedAlso: true,
      overwriteExisting: true,
      stripPartialNewline: false,
      fallbackToRoot: true,
      strictUndefined: false,
    });
  }

  // copy project dist folder into render directory (keeping relative symlinks verbatim)
  fs.cpSync(srcDistDir, path.join(outDir, path.basename(srcDistDir)), {
    recursive: true,
    preserveTimestamps: true,
    verbatimSymlinks: true,
  });

  // copy project package.json and lockfiles to render directory
  fs.cpSync(path.resolve(src, 'package.json'), path.join(outDir, 'package.json'), {
    preserveTimestamps: true,
    verbatimSymlinks: true,
  });

  if (fs.existsSync(path.resolve(src, 'package-lock.json'))) {
    fs.cpSync(path.resolve(src, 'package-lock.json'), path.join(outDir, 'package-lock.json'), {
      preserveTimestamps: true,
      verbatimSymlinks: true,
    });
  }

  if (fs.existsSync(path.resolve(src, 'bun.lock'))) {
    fs.cpSync(path.resolve(src, 'bun.lock'), path.join(outDir, 'bun.lock'), {
      preserveTimestamps: true,
      verbatimSymlinks: true,
    });
  }

  if (dryRun === true) {
    return {
      dryRun: true,
      outDir,
      version: params.version,
    };
  }

  // docker build and hub push
  const shResult = await runProcess('bash', ['build.sh'], { cwd: outDir, stdio: 'stream' });
  if (shResult.code !== 0) throw new Error(`Couldn't build project: ${shResult.stderr}`);
}
