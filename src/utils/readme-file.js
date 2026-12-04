// THE README OF A PROJECT, AND OF THE PACKAGE BUILT FROM IT.
//
// A project keeps its readme as readme.md. The build writes the readme of the package into
// the workspace, and a packer adds that file to the package by its name. bun compares the name
// letter by letter on Linux (README, with any extension), so a package published there with
// readme.md had no readme (fnetai/cli#3). The package gets README.md, the name every packer
// knows on every system.
//
// Every build clears the workspace before it writes, so the readme.md of an earlier build does
// not stay next to README.md.

import fs from 'node:fs';
import path from 'node:path';

export const PROJECT_README = 'readme.md';
export const PACKAGE_README = 'README.md';

function sameName(a, b) {
  return a.toLowerCase() === b.toLowerCase();
}

// THE README OF A PROJECT FOLDER: readme.md, or that name in other letter case (README.md,
// Readme.md). macOS and Windows find those under the name readme.md already; this makes
// Linux find them too.
//
//   returns the path of the file, or nothing when the folder has no readme
export function findProjectReadme(dir) {
  const exact = path.resolve(dir, PROJECT_README);
  if (fs.existsSync(exact)) return exact;

  const name = fs.readdirSync(dir).filter(entry => sameName(entry, PROJECT_README)).sort()[0];
  if (name) return path.resolve(dir, name);
}
