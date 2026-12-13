import fs from 'node:fs';
import path from 'node:path';

// app.icon: the icon the page of the project names (<link rel="icon"> in src/app/index.html).
//
//   not said                    the page names no icon, as up to 1.41.0; a browser then asks
//                               /favicon.ico at the root of the host, which a server of the
//                               project's own may answer
//   a file of the project       copied beside the page (features.app.dir) and named by a
//                               relative address, ./<name>, so that it is found under any host
//                               and path, as every other file of the page is
//   https://..., data:...       named as written; nothing is copied
//   false, or none              href="data:,": the page says it has no icon, and the browser
//                               stops asking /favicon.ico
//
// A path is read from the project folder (where fnet.yml or fnode.yml is). Anything else, or a
// file that is not there, is said with a warning, and the page is as if nothing was said.
//
// The result is features.app_icon: { href, type } for the page, and for a file also from (its
// path from .workspace, where the build runs) and name (what it is called beside the page).
// Nothing is set when the project has no page or does not say the key, so such a build is what
// it was.
const TYPES = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
};

const typeOf = (name) => TYPES[path.extname(name).toLowerCase()];

export default function initAppIconFeature({ atom, context }) {
  const features = atom.doc.features;
  const app = features.app;

  // No page, no icon: nothing to say either.
  if (app?.enabled !== true || !Reflect.has(app, 'icon')) return;

  const said = app.icon;
  if (said === undefined || said === null) return;

  if (said === false || said === 'none') {
    features.app_icon = { href: 'data:,' };
    return;
  }

  if (typeof said !== 'string' || said.trim() === '') {
    console.warn(`Warning: icon: app.icon is ${JSON.stringify(said)}, which is not read; it is a file of the project, an address (https://..., data:...), false or none. The page names no icon.`);
    return;
  }

  if (/^data:/i.test(said)) {
    features.app_icon = { href: said };
    return;
  }

  if (/^https?:\/\//i.test(said)) {
    let type;
    try { type = typeOf(new URL(said).pathname); } catch { /* named as written, without a type */ }
    features.app_icon = { href: said, ...(type ? { type } : {}) };
    return;
  }

  const projectDir = path.resolve(context.project.projectDir);
  const file = path.resolve(projectDir, said);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    console.warn(`Warning: icon: app.icon is ${said}, and no file is there (read from the folder of the project file); the page names no icon.`);
    return;
  }

  // The build runs in .workspace, so the file is copied from there. The path is written
  // relative, as the targets of copy are, so the generated code holds no path of this machine.
  const from = path.relative(path.resolve(context.projectDir), file).split(path.sep).join('/');
  const name = path.basename(file);
  const type = typeOf(name);
  features.app_icon = { href: `./${encodeURIComponent(name)}`, from, name, ...(type ? { type } : {}) };
}
