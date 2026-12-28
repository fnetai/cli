/**
 * Which project a binary is compiled from: the package.json nearest to the folder it is compiled
 * in. A Flownet project compiles in its .workspace/, whose package.json the build writes with
 * the project's name and the version its program reports (--version) when it runs from there,
 * so that is the version a binary is recorded with. (A compiled program has no package.json
 * beside its file and says the same name and version, built in: fnetai/cli#191.) The project's
 * folder is the one above .workspace/.
 */

import fs from 'node:fs';
import path from 'node:path';
import { projectRootOf } from '../workspace.js';

export const readProject = (from = process.cwd()) => {
  let dir = path.resolve(from);
  while (true) {
    const file = path.join(dir, 'package.json');
    if (fs.existsSync(file)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
        const projectDir = projectRootOf(dir) ?? dir;
        return {
          name: typeof pkg.name === 'string' ? pkg.name : path.basename(projectDir),
          version: typeof pkg.version === 'string' ? pkg.version : null,
          dir: projectDir,
          workspaceDir: dir,
          mcpShim: pkg.flownet?.mcpShim === true
        };
      } catch {
        // An unreadable package.json is passed over.
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const dir2 = path.resolve(from);
  const projectDir = projectRootOf(dir2) ?? dir2;
  return { name: path.basename(projectDir), version: null, dir: projectDir, workspaceDir: null, mcpShim: false };
};
