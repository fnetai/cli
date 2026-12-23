/**
 * Utility functions for fnode CLI
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import findNodeModules from '../builder/find-node-modules.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Set up environment for fnode CLI
 */
export function setupEnvironment() {

  // Add node_modules/.bin to PATH
  const nodeModulesDir = findNodeModules({ baseDir: __dirname });
  const pathSeparator = process.platform === 'win32' ? ';' : ':';

  if (nodeModulesDir)
    process.env.PATH = `${path.join(nodeModulesDir, '/.bin')}${pathSeparator}${process.env.PATH}`;
}
