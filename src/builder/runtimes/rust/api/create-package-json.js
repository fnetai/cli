import fs from 'node:fs';
import path from 'node:path';
import { renderPartialFile } from '../../../common/render-template.js';
import { buildRustTemplateContext } from './template-context.js';

const sq = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/**
 * Build a cross-platform `package.json` script that compiles the Rust binary with Cargo
 * and atomically stages the produced executable into `.bin/<binName><exeExt>`.
 * - Uses Cargo's JSON artifact stream so `CARGO_TARGET_DIR`, `.cargo/config.toml`
 *   `target-dir`, and `--target` are respected without assuming `target/{release,debug}`.
 * - Ends with `--` so extra flags passed via `bun run cli:compile -- --locked ...` reach Cargo.
 * - Removes any stale `.fbin.json` sidecar beside `.bin/<binName>` so `sha256` never lies.
 */
function buildStageScript(profile, binName, exeExt) {
  const binFile = `${binName}${exeExt}`;
  const cargoArgs = profile === 'release'
    ? ['build', '--release', '--bin', binName, '--message-format=json-render-diagnostics']
    : (profile === 'debug' || profile === 'dev')
      ? ['build', '--bin', binName, '--message-format=json-render-diagnostics']
      : ['build', '--profile', profile, '--bin', binName, '--message-format=json-render-diagnostics'];
  const argsLiteral = `[${cargoArgs.map(sq).join(',')},...process.argv.slice(1)]`;
  return (
    `bun -e "const fs=require('node:fs'),p=require('node:path'),{spawnSync}=require('node:child_process');` +
    `const r=spawnSync('cargo',${argsLiteral},{stdio:['ignore','pipe','inherit'],encoding:'utf8'});` +
    `if(r.error){console.error(r.error.code==='ENOENT'?'cargo was not found on the PATH. Install Rust from https://rustup.rs':r.error.message);process.exit(127)}` +
    `if(r.status)process.exit(r.status);` +
    `let exe;for(const l of (r.stdout||'').split('\\n')){if(!l.startsWith('{'))continue;try{const m=JSON.parse(l);` +
    `if(m.reason==='compiler-artifact'&&m.target?.kind?.includes('bin')&&m.target.name===${sq(binName)}&&m.executable)exe=m.executable}catch{}}` +
    `if(!exe)process.exit(1);` +
    `fs.mkdirSync('.bin',{recursive:true});` +
    `const o=p.join('.bin',${sq(binFile)}),t=o+'.'+process.pid+'.tmp';` +
    `fs.copyFileSync(exe,t);if(process.platform!=='win32')fs.chmodSync(t,0o755);fs.renameSync(t,o);` +
    `fs.rmSync(o+'.fbin.json',{force:true})" --`
  );
}

export default async function createPackageJsonRust({ atom, context, njEnv, setProgress }) {
  await setProgress({ message: 'Creating package.json.' });

  const templateDir = context.templateDir;
  const templatePath = path.resolve(templateDir, 'package.json.njk');
  const exeExt = process.platform === 'win32' ? '.exe' : '';
  const binName = atom.doc.features.rust.binName;
  const compileProfile = atom.doc.features?.cli?.trim === false ? 'release' : 'dist';
  const cliCompileScript = buildStageScript(compileProfile, binName, exeExt);
  const cliCompileDevScript = buildStageScript('debug', binName, exeExt);
  const rendered = await renderPartialFile(
    templatePath,
    njEnv,
    buildRustTemplateContext(atom, { exeExt, cliCompileScript, cliCompileDevScript }),
    'package.json.njk'
  );

  const outPath = path.resolve(context.projectDir, 'package.json');
  fs.writeFileSync(outPath, rendered, 'utf8');
}
