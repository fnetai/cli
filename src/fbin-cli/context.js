/**
 * Context utilities for fbin CLI
 */
import { getBinDir, getBinRegistryPath } from './utils.js';
import fs from 'node:fs';

/**
 * Create a context object for CLI commands
 * 
 * @param {Object} argv - Command line arguments
 * @returns {Promise<Object>} Context object
 */
export async function createContext(argv) {
 const binDir = getBinDir();
  // The record of installed binaries is ~/.fnet/metadata/binaries.json (utils/fbin/registry.js).
  // ~/.fnet/bin-registry.json was loaded here and used by no command; it is no longer read.
  const registryPath = getBinRegistryPath();
  const registry = {};

  return {
    binDir,
    registryPath,
    registry,
    args: argv
  };
}
