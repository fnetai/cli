import fnetShellJs from '@fnet/shelljs';
import needBun from '../../common/need-bun.js';

export default async function installNpmPackages({ setProgress, atom, context }) {

  const projectDir = context.projectDir;

  await setProgress({ message: "Installing npm packages." });

  const bun = needBun('to install the dependencies');
  const result = await fnetShellJs(`"${bun}" install ${atom.doc.features.npm_install_flags}`, { cwd: projectDir });
  if (result.code !== 0) throw new Error('Couldnt install npm packages.');
}