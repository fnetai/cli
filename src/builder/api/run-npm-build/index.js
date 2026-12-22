import path from 'node:path';
import needBun from '../../common/need-bun.js';
import { spawn } from 'node:child_process';

export default async function runNpmBuild({ setProgress, context }) {

  const projectDir = context.projectDir;

  await setProgress({ message: "Building main project." });

  // --dev asks for the development build. (From 1.22.0 up to 1.28.0 the name was worked
  // out and `build` was run all the same.)
  const scriptName = context.dev ? 'build:dev' : 'build';

  // Prepare environment variables to isolate node_modules to projectDir
  const env = { ...process.env };

  // Set NODE_PATH to projectDir's node_modules to prevent parent node_modules lookup
  const projectNodeModules = path.join(projectDir, 'node_modules');
  env.NODE_PATH = projectNodeModules;
  // Add node_modules/.bin to PATH so local binaries (tsc, bun, etc.) are found
  env.PATH = `${path.join(projectNodeModules, '.bin')}${path.delimiter}${env.PATH || ''}`;

  await new Promise((resolve, reject) => {
    const createProcess = spawn(needBun('to run the build script'), ['run', scriptName], {
      stdio: 'inherit',
      shell: false,
      cwd: projectDir,
      env
    });

    createProcess.on('error', reject);
    createProcess.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`bun run ${scriptName} exited with code ${code}`));
      }
    });
  });
}