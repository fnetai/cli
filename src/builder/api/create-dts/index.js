import { runProcess } from '../../../utils/run-process.js';
import needBun from '../../common/need-bun.js';

// The TypeScript the declarations are written with: the one the CLI depended on until 1.54.1, so
// they do not change. (The project's devDependencies say ^7; moving the declarations to 7 is a
// change of its own, made on purpose with the compare scripts.)
const TYPESCRIPT = '5.9.3';

export default async function createDts({ atom, setProgress, context }) {

    if(!atom.doc.features.dts_enabled) return;
    
    const projectDir = context.projectDir;

    await setProgress({ message: "Creating .d.ts" });

    // const result = await fnetShellJs(`bunx tsc`, { cwd: projectDir });
    // if (result.code !== 0) throw new Error('Couldnt create .d.ts files.');  

    // tsc runs before the project's packages are installed, so it is named by its package and a
    // version: a bare `bunx tsc` took the TypeScript the CLI itself depended on, or whatever the
    // machine's cache held, and on a clean machine fetched the unrelated npm package called tsc.
    const bun = needBun('to write the .d.ts files');
    const result = await runProcess(bun, ['x', '--package', `typescript@${TYPESCRIPT}`, 'tsc'], { cwd: projectDir, stdio: 'stream' });
    if (result.code !== 0) throw new Error('Couldnt create .d.ts files.');
}