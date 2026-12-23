import fs from 'node:fs';
import path from 'node:path';
import fnetParseImports from '@fnet/parse-imports-js';
import pickNpmVersions from '../common/pick-npm-versions.js';
import { renderFromOverlay } from '../../common/render-template.js';
import { buildPackageView } from '../../common/views/package.js';

export default async function createPackageJson({ atom, context, packageDependencies, packageDevDependencies, setProgress }) {

  await setProgress({ message: "Creating package.json." });

  // move dev dependencies in packageDependencies to packageDevDependencies
  const devPackages = packageDependencies.filter(w => w.dev === true);
  devPackages.forEach(w => {
    if (!packageDevDependencies.find(x => x.package === w.package)) {
      packageDevDependencies.push(w);
    }
    const index = packageDependencies.findIndex(x => x.package === w.package);
    packageDependencies.splice(index, 1);
  });

  // REACT CHECK
  const reactDep = packageDependencies.find(w => w.package === "react");
  const reactDomDep = packageDependencies.find(w => w.package === "react-dom");

  if (reactDep && !reactDomDep)
    packageDependencies.push({ package: "react-dom", version: reactDep.version });
  else if (reactDep && reactDomDep)
    reactDomDep.version = reactDep.version;

  // EMOTION CHECK
  // What MUI asks for beside it. A project that uses emotion itself imports it, and it is
  // found from its imports like any other package; one that styles with plain CSS gets none.
  const usesMui = packageDependencies.some(w => w.package.startsWith('@mui/'));
  if (reactDep && usesMui && atom.doc.features.react_version >= 17) {
    if (!packageDependencies.find(w => w.package === '@emotion/react'))
      packageDependencies.push({ package: "@emotion/react", version: "^11" });
    if (!packageDependencies.find(w => w.package === '@emotion/styled'))
      packageDependencies.push({ package: "@emotion/styled", version: "^11" });
  }

  const checkFiles = [];

  if (atom.doc.features.app.enabled === true) {
    checkFiles.push({
      file: path.resolve(context.projectDir, `src/app/index.js`),
      dev: atom.doc.features.app.dev === true
    });
  }

  if (atom.doc.features.cli.enabled === true) {
    checkFiles.push({
      file: path.resolve(context.projectDir, `src/cli/index.js`),
      dev: atom.doc.features.cli.dev === true
    });
  }

  for await (const checkFile of checkFiles) {
    const srcFilePath = checkFile.file;
    if (!fs.existsSync(srcFilePath)) throw new Error(`App file not found: ${srcFilePath}`);

    const parsedImports = await fnetParseImports({ file: srcFilePath, recursive: true, verbose: false });
    const targetImports = parsedImports.all;

    for await (const parsedImport of targetImports) {
      if (parsedImport.type !== 'npm') continue;

      if (packageDependencies.find(w => w.package === parsedImport.package)) continue;
      if (packageDevDependencies.find(w => w.package === parsedImport.package)) continue;

      const npmVersions = await pickNpmVersions({
        name: parsedImport.package,
        projectDir: context.projectDir,
        setProgress,
        update: context.update === true,
        updatedKeys: context.updatedNpmCacheKeys
      });

      const targetDependencies = checkFile.dev === true ? packageDevDependencies : packageDependencies;
      targetDependencies.push({
        package: parsedImport.package,
        subpath: parsedImport.subpath,
        version: npmVersions.minorRange,
        type: "npm"
      })
    }
  }

  for await (const dep of packageDependencies) {
    if (dep.version !== undefined) continue;
    const npmVersions = await pickNpmVersions({
      name: dep.package,
      projectDir: context.projectDir,
      setProgress,
      update: context.update === true,
      updatedKeys: context.updatedNpmCacheKeys
    });
    dep.version = npmVersions.minorRange;
  }

  for await (const dep of packageDevDependencies) {
    if (dep.version !== undefined) continue;
    const npmVersions = await pickNpmVersions({
      name: dep.package,
      projectDir: context.projectDir,
      setProgress,
      update: context.update === true,
      updatedKeys: context.updatedNpmCacheKeys
    });
    dep.version = npmVersions.minorRange;
  }

  // PEER DEPENDENCIES
  // A node is used inside something else: React is the one of the page it lands on, not a
  // copy of its own (two Reacts on one page break hooks). So in a node react and react-dom
  // are peers, and stay in devDependencies for the node's own page and tests. A flow is the
  // end of the chain and keeps them as dependencies. A dependency of the project file can
  // say peer: true or peer: false; react-dom goes with react.
  //
  // The lists the rest of the build reads (packageDependencies: a deploy stores it, a flow
  // that uses this node as a lib takes React from it) are left as they are; only what is
  // written into package.json is sorted.
  const isFlow = context.kind === 'flow';
  const saysOf = (name) => packageDependencies.filter(w => w.package === name).map(w => w.peer).find(peer => peer !== undefined);
  const isPeer = (dep) => {
    const name = dep.package === 'react-dom' ? 'react' : dep.package;
    const said = saysOf(name) ?? (dep.package === 'react-dom' ? saysOf('react-dom') : undefined);
    if (said !== undefined) return said === true;
    return !isFlow && (dep.package === 'react' || dep.package === 'react-dom');
  };

  // One entry for each package: the first, which is the project file's when it names it
  const written = [];
  for (const dep of packageDependencies) if (!written.find(w => w.package === dep.package)) written.push(dep);

  const dependenciesWritten = written.filter(dep => !isPeer(dep));
  const packagePeerDependencies = written.filter(dep => isPeer(dep));
  const devDependenciesWritten = [...packageDevDependencies];
  for (const dep of packagePeerDependencies) {
    if (!devDependenciesWritten.find(w => w.package === dep.package)) devDependenciesWritten.push({ ...dep });
  }

  const normalizeDepNullVersion = (deps) =>
    deps.map((dep) => (dep && dep.version === null ? { ...dep, version: '' } : dep));

  const templateContext = {
    atom: atom,
    packageView: buildPackageView(atom, { kind: context.kind, runtime: 'bun' }),
    packageDependencies: normalizeDepNullVersion(dependenciesWritten),
    packageDevDependencies: normalizeDepNullVersion(devDependenciesWritten),
    packagePeerDependencies: normalizeDepNullVersion(packagePeerDependencies)
  }

  const templateRender = await renderFromOverlay({
    dirs: context.templateDirs,
    file: `package.json.njk`,
    context: templateContext,
    name: "package.json.njk",
  });

  const projectDir = context.projectDir;
  const filePath = path.resolve(projectDir, `package.json`);
  fs.writeFileSync(filePath, templateRender, 'utf8');

  // copy fnet files to projectDir
  const fnetSrcDir = path.resolve(context.project.projectDir, 'fnet');
  if (fs.existsSync(fnetSrcDir)) {
    const fnetDestDir = path.resolve(context.projectDir, 'fnet');
    if (!fs.existsSync(fnetDestDir)) {
      fs.mkdirSync(fnetDestDir);
    }

    const fnetFiles = fs.readdirSync(fnetSrcDir);
    for (const fnetFile of fnetFiles) {
      const fnetFilePath = path.resolve(fnetSrcDir, fnetFile);
      if (!fs.lstatSync(fnetFilePath).isFile()) continue;
      const targetFilePath = path.resolve(fnetDestDir, fnetFile);
      fs.copyFileSync(fnetFilePath, targetFilePath);
    }
  }
}