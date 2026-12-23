import fs from 'node:fs';
import path from 'node:path';

/**
 * Stages the entire generated Rust `src/bin/` directory (including `cli.rs` and any
 * helper modules such as `cli_support/root_process.rs`) into `destBinDir` (#1175 C2).
 *
 * `rewriteCli` receives the raw `cli.rs` source string and returns the staged source.
 * All other files and subdirectories under `src/bin/` are copied recursively as-is so
 * future generated CLI support files automatically travel with `crates` and `binary` deploys.
 */
export function stageRustBinDir({ workspaceDir, destBinDir, rewriteCli }) {
  const wsBinDir = path.join(workspaceDir, 'src', 'bin');
  const wsCliRsPath = path.join(wsBinDir, 'cli.rs');
  if (!fs.existsSync(wsCliRsPath)) {
    throw new Error(`Expected generated Rust CLI source at ${wsCliRsPath}`);
  }

  const copyTree = (srcDir, dstDir, isRoot = false) => {
    fs.mkdirSync(dstDir, { recursive: true });
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      const srcPath = path.join(srcDir, entry.name);
      const dstPath = path.join(dstDir, entry.name);
      if (entry.isDirectory()) {
        copyTree(srcPath, dstPath, false);
      } else if (entry.isFile()) {
        if (isRoot && entry.name === 'cli.rs') {
          const raw = fs.readFileSync(srcPath, 'utf8');
          const staged = typeof rewriteCli === 'function' ? rewriteCli(raw) : raw;
          fs.writeFileSync(dstPath, staged, 'utf8');
        } else {
          fs.copyFileSync(srcPath, dstPath);
        }
      }
    }
  };

  copyTree(wsBinDir, destBinDir, true);
}
