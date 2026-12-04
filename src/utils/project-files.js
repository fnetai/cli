// THE PARTS OF A NEW PROJECT THAT ARE WRITTEN ONLY ON REQUEST.
//
// `create` and `project -u` render the project template (template/<kind>/project). The editor
// files are a part of their own, template/<kind>/project-vscode, and are written only with
// --vscode-files: a project is mostly run from the command line, by people and by agents, and
// does not need them (fnetai/cli#11).

import fnetRender from '@flownet/lib-render-templates-dir';
import resolveTemplatePath from './resolve-template-path.js';

// WRITE THE EDITOR FILES: .vscode/launch.json and .vscode/tasks.json. A file that exists is
// left as it is, as with every other file of the template.
//
//   kind     'fnode' or 'fnet'
//   returns  the files that were written, relative to outDir
export async function renderVscodeFiles({ kind, outDir, context }) {
  const result = await fnetRender({
    dir: resolveTemplatePath(`./template/${kind}/project-vscode`),
    outDir,
    context,
    copyUnmatchedAlso: true
  });

  return result.files.map(file => file.to);
}

// DOES `create` OPEN THE EDITOR WHEN IT IS DONE? --vscode and --no-vscode decide. With
// neither, it opens only in a terminal that a person is typing in: a script or an agent that
// runs `create` does not get an editor window on the machine.
export function opensEditor(flag, isTTY = process.stdout.isTTY) {
  return flag ?? Boolean(isTTY);
}
