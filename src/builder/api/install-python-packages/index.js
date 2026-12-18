import fs from 'node:fs';
import path from 'node:path';
import fnetAutoCondaEnv from '@fnet/auto-conda-env';
import fnetRender from '@fnet/render-templates-dir';
import { filterDetectedPythonImports, mergePythonDependencies } from '../../common/python-requirements.js';
import { createPartialEnv, renderPartialFile } from '../../common/render-template.js';
import { computePythonCliMeta } from '../init-features/python.js';

export default async function installPythonPackages(args) {

  const { setProgress, atom, context } = args;

  setProgress({ message: 'Installing Python packages' });

  const projectDir = context.projectDir;
  const entryFile = atom.entryPath || path.join(projectDir, 'src', 'default', 'index.py');

  const parserEnv = await fnetAutoCondaEnv({
    pythonVersion: "3.12",
    packages: [{ package: "fnet-import-parser", version: "0.1.9" }]
  });

  const { errors, result } = await parserEnv.runBin('fnet_import_parser', [
    "--entry_file", entryFile
  ], { captureName: 'result' });

  if (errors) throw new Error(errors.format());

  const parsedImports = JSON.parse(result.items[0].stdout);
  const detectedDependencies = filterDetectedPythonImports(
    parsedImports.required?.['third-party'] || [],
    {
      entryFile,
      projectSrcDir: context.projectSrcDir,
      workspaceSrcDir: path.join(projectDir, 'src'),
    }
  );

  // console.log(detectedDependencies);

  const pythonCli = atom.pythonCli || computePythonCliMeta(atom.doc);
  const featureDeps = pythonCli.requiredPackages || [];

  const { condaPackages, setupDependencies } = mergePythonDependencies(
    atom.doc.dependencies,
    detectedDependencies,
    featureDeps
  );

  // project workspace
  const condaDir = path.join(projectDir, '.conda');

  const pythonEnv = await fnetAutoCondaEnv({
    // name: atom.doc.name,
    envDir: condaDir,
    pythonVersion: atom.doc.features.runtime.version || "3.12",
    packages: condaPackages
  });

  context.pythonEnv = pythonEnv;

  args.packageDependencies = setupDependencies;

  // TODO: move to a separate plugin
  const dirs = atom.doc.features.render?.dirs || [];

  for (const dir of dirs) {
    dir.dir = path.resolve(projectDir, dir.dir);
    dir.outDir = path.resolve(projectDir, dir.outDir);
    await fnetRender(dir);
  }

  // TODO: move to a separate plugin
  let tmplCtx = { params: {} };
  tmplCtx.params.package_name = atom.doc.name;
  tmplCtx.params.version = "0.1.0";
  tmplCtx.params.bin_name = atom.doc.name;
  tmplCtx.params.python_requires = atom.doc.features.runtime.version || ">=3.12";
  tmplCtx.params.dependencies = setupDependencies;
  tmplCtx.params.scripts = JSON.stringify({
    "cli": `PYTHONPATH='${path.join('src')}' '${path.relative(context.projectDir, pythonEnv.pythonBin)}' '${path.join('src', 'cli', 'index.py')}'`
  });

  const pkgEnv = createPartialEnv(context.templateDir);
  for (const file of ['setup.py.njk', 'package.json.njk', 'pyproject.toml.njk']) {
    const from = path.resolve(context.templateDir, file);
    const rendered = await renderPartialFile(from, pkgEnv, tmplCtx, file);
    const to = path.resolve(context.projectDir, file.replace(/\.njk$/, ''));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, rendered, 'utf8');
  }

  // await pythonEnv.runPip(["install", "-e", '.'], { wdir: context.projectDir });
}