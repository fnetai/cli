import fs from "node:fs";
import { runProcess } from "../../../utils/run-process.js";
import { renderDirWithPartialEnv as fnetRenderTemplatesDir } from "../../common/render-template.js";
import path from "node:path";
import resolveTemplatePath from '../../../utils/resolve-template-path.js';

export default async ({
  atom,
  params,
  config,
  src,
  dest,
  dryRun = false,
}) => {

  params.name = params.name || "rust";
  params.entry = params.entry || "app/esm";
  params.version = params.version || "0.1.0";

  params.title = params.title || atom?.doc?.title || params.name || atom?.doc?.name || "Rust App";
  params.package_name = params.package_name || params.name;
  params.author = params.author || atom?.doc?.author || "Flownet";
  params.description = params.description || atom?.doc?.description || "Rust App built with Flownet";

  params.vendor = params.vendor || "flownet.ai";
  params.include_css = atom?.doc?.features?.css_options?.extract === true;
  params.bundle_name = atom?.doc?.bundleName;

  params.package_dir = params.package_dir || `./.package/${params.name}`;
  params.package_dir = path.resolve(dest, params.package_dir);

  // remove package dir if exists
  if (fs.existsSync(params.package_dir)) fs.rmSync(params.package_dir, { recursive: true });

  params.out_dir = params.out_dir || `./.out/${params.name}`;
  params.out_dir = path.resolve(dest, params.out_dir);

  // remove out dir if exists
  if (fs.existsSync(params.out_dir)) fs.rmSync(params.out_dir, { recursive: true });

  // template dir
  const templateDir = resolveTemplatePath('./template/deploy/to-rust');
  if (!fs.existsSync(templateDir)) throw new Error(`${templateDir} doesn't exist`);

  // source dir check
  if (!src || !fs.existsSync(src)) throw new Error(`${src} doesn't exists`);

  // source dist dir check
  const srcDistDir = path.resolve(path.join(src, `dist`, params.entry));
  if (!fs.existsSync(srcDistDir)) {
    throw new Error(
      `${srcDistDir} does not exist. Note: deploy target 'type: rust-warp' (deprecated alias 'type: rust') is a legacy JS web-app wrapper ` +
      `(embeds dist/${params.entry} in a Rust warp static-file server) and is unrelated to the Rust fnode runtime ` +
      `(features.runtime.type: rust). Use 'type: crates' for crates.io or 'type: binary' for native release binaries.`
    );
  }

  // dest dir check
  if (!dest || !fs.existsSync(dest)) throw new Error(`${dest} doesn't exists`);

  // create out directory
  const outDir = path.resolve(dest, params.out_dir);
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  // create package directory
  const packageDir = path.resolve(src, params.package_dir);
  if (!fs.existsSync(packageDir)) fs.mkdirSync(packageDir, { recursive: true });

  await fnetRenderTemplatesDir({
    dir: templateDir,
    outDir: outDir,
    context: { atom, params, config },
    copyUnmatchedAlso: true
  });

  const destSrcDir = path.resolve(outDir, './dist');
  if (!fs.existsSync(destSrcDir)) fs.mkdirSync(destSrcDir, { recursive: true });

  // Copy contents of srcDistDir into destSrcDir (matches `cp -a x/** y`), keeping relative symlinks verbatim.
  fs.cpSync(srcDistDir, destSrcDir, {
    recursive: true,
    preserveTimestamps: true,
    verbatimSymlinks: true,
  });

  if (dryRun === true) {
    return {
      dryRun: true,
      outDir,
      packageName: params.package_name,
      version: params.version,
    };
  }

  let shResult = await runProcess('cargo', ['build'], { cwd: outDir, stdio: 'stream' });
  if (shResult.code !== 0) throw new Error('Couldn\'t build project.');

  shResult = await runProcess('cargo', ['build', '--release'], { cwd: outDir, stdio: 'stream' });
  if (shResult.code !== 0) throw new Error('Couldn\'t build project.');
}
