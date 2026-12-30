import fs from 'node:fs';
import path from 'node:path';
import { createPartialEnv, renderPartialFile } from '../../common/render-template.js';
import { buildPlayView } from '../../common/views/play.js';
import resolveTemplatePath from '../../../utils/resolve-template-path.js';
import { resolvePlayWritePaths } from '../../../utils/project-paths.js';
import { workspaceUmbrellaOf } from '../../../utils/workspace.js';

/*
 * PLAY: a flow with forms is checked by playing it. A play list says what a person does
 * (type, click, go back) and what must be on the screen then, and `fnet play` goes through
 * it in a DOM, without a browser.
 *
 * The lists are part of the flows file, beside the flows they play:
 *
 *   $play:                 one list ...
 *     steps: [...]
 *
 *   $play:                 ... or several, by name
 *     short: { steps: [...] }
 *     late: { steps: [...] }
 *
 * (`$meta.play` and `$meta.play-<name>` are read too: where the lists were kept before
 * play was part of the CLI.)
 *
 * The player is a layer, as the command line program and the page are: the build writes it
 * into the workspace (play/index.js, with the lists beside it), and adds what it needs (a
 * DOM) to the workspace's own dependencies. A project has no script, no folder and no
 * dependency of its own for it.
 */

/** The play lists of a flows file, by name. */
export function playListsOf(flows) {
  const lists = {};
  const isList = (list) => list !== null && typeof list === 'object' && Array.isArray(list.steps);

  const meta = flows?.$meta;
  if (meta !== null && typeof meta === 'object') {
    for (const [name, list] of Object.entries(meta)) {
      if ((name === 'play' || name.startsWith('play-')) && isList(list)) lists[name] = list;
    }
  }

  const said = flows?.$play;
  if (isList(said)) lists.play = said;
  else if (said !== null && typeof said === 'object') {
    for (const [name, list] of Object.entries(said)) {
      if (isList(list)) lists[name] = list;
    }
  }

  return lists;
}

export default async function createPlay({ atom, setProgress, context, playLists }) {
  if (atom.doc.features.play?.enabled !== true) return;

  await setProgress({ message: "Creating play." });

  const resolvedPlayLists = playLists && context?.project?.projectDir
    ? resolvePlayWritePaths(structuredClone(playLists), {
        projectRoot: context.project.projectDir,
        workspaceDir: context.projectDir,
        legacyWorkspaceDir: workspaceUmbrellaOf(context.project.projectDir),
        kind: context.kind === 'node' ? 'fnode' : 'fnet',
      })
    : playLists;

  const outDir = path.resolve(context.projectDir, 'play');
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  const playTemplateDir = path.resolve(context.templateDir, 'play');
  const env = createPartialEnv(playTemplateDir);
  const templatePath = path.resolve(playTemplateDir, 'index.js.njk');
  const playView = context?.playRustRuntime === true
    ? buildPlayView(atom, {
        program: context.playProgramBinary ?? null,
        rustRuntime: true,
        cliAppEnabled: true,
      })
    : buildPlayView(atom);
  const rendered = await renderPartialFile(
    templatePath,
    env,
    { atom, playView },
    'play/index.js.njk',
  );
  fs.writeFileSync(path.resolve(outDir, 'index.js'), rendered, 'utf8');
  fs.copyFileSync(resolveTemplatePath('./template/common/end-tree.js'), path.resolve(outDir, 'end-tree.js'));

  fs.writeFileSync(path.resolve(outDir, 'lists.json'), JSON.stringify(resolvedPlayLists, null, 2));
}
