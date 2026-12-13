import fs from 'node:fs';
import path from 'node:path';

// app.icon: the icon the page of the project names (<link rel="icon"> in src/app/index.html).
//
//   not said, or true           Flownet's own mark, written into the page itself as a data
//                               address (since 1.42.0): no file beside the page and no request,
//                               so it is there under any host and path. Up to 1.41.0 the page
//                               named no icon, and a browser asked /favicon.ico at the root of
//                               the host on every visit
//   a file of the project       copied beside the page (features.app.dir) and named by a
//                               relative address, ./<name>, so that it is found under any host
//                               and path, as every other file of the page is
//   https://..., data:...       named as written; nothing is copied
//   /favicon.ico, /x/icon.png   an address at the host of the page, named as written: what a
//                               server of the project's own answers there. /favicon.ico is
//                               what a browser asked by itself up to 1.41.0
//   false, or none              href="data:,": the page says it has no icon, and the browser
//                               stops asking /favicon.ico
//
// A path is read from the project folder (where fnet.yml or fnode.yml is). Anything else, or a
// file that is not there, is said with a warning, and the page has Flownet's mark, as when
// nothing is said.
//
// The mark is one file, template/icon.svg: Flownet's one face. The address in the page is
// worked out from it at each build and written nowhere by hand, so that a mark drawn again
// reaches every page with the next build and no copy of it is left behind.
//
// The result is features.app_icon: { href, type } for the page, and for a file also from (its
// path from .workspace, where the build runs) and name (what it is called beside the page).
// Nothing is set when the project has no page.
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

// What the build itself writes into the folder of the page: an icon of one of these names
// would be written over it, or over them.
const TAKEN = /^(index\.(html|js|css)(\.map)?|sw\.js(\.map)?|workbox-.*\.js(\.map)?)$/i;

/** An SVG as the address a page can name: the text itself, with what an address may not hold written out. */
export function addressOf(svg) {
  // The space between two tags goes: right for a drawing, which the mark is (it would join the
  // words of two <text> elements that stand side by side).
  const text = svg.replace(/<!--[\s\S]*?-->/g, '').replace(/>\s+</g, '><').replace(/\s+/g, ' ').trim();
  return `data:image/svg+xml,${encodeURIComponent(text).replace(/%20/g, ' ').replace(/%3D/g, '=').replace(/%3A/g, ':').replace(/%2F/g, '/').replace(/%2C/g, ',')}`;
}

/** Flownet's own mark as the icon of a page, or nothing when the file is not there (a build goes on without it). */
function ownMark(context) {
  try {
    return { href: addressOf(fs.readFileSync(path.resolve(context.templateDir, '../../icon.svg'), 'utf8')), type: 'image/svg+xml' };
  }
  catch {
    return undefined;
  }
}

export default function initAppIconFeature({ atom, context }) {
  const features = atom.doc.features;
  const app = features.app;

  // No page, no icon: nothing to say either.
  if (app?.enabled !== true) return;

  // Flownet's mark, until the project says another; also where what it says cannot be read.
  const own = ownMark(context);
  if (own) features.app_icon = own;

  const said = app.icon;
  if (said === undefined || said === null || said === true) return;

  if (said === false || said === 'none') {
    features.app_icon = { href: 'data:,' };
    return;
  }

  if (typeof said !== 'string' || said.trim() === '') {
    console.warn(`Warning: icon: app.icon is ${JSON.stringify(said)}, which is not read; it is a file of the project, an address (https://..., /favicon.ico, data:...), false or none. The page has Flownet's icon.`);
    return;
  }

  if (/^data:/i.test(said)) {
    features.app_icon = { href: said };
    return;
  }

  // An address at the host of the page (/favicon.ico), or one without a scheme (//cdn...): as written.
  if (said.startsWith('/')) {
    // ... which a path of this machine is not: a file of the project is named from its folder.
    if (!said.startsWith('//') && fs.existsSync(said) && fs.statSync(said).isFile()) {
      console.warn(`Warning: icon: app.icon is ${said}, which is a file of this machine named from its root; in a page that is an address at its host. Name a file of the project from the folder of the project file (./src/icon.svg). The page has Flownet's icon.`);
      return;
    }
    const type = typeOf(said.split(/[?#]/)[0]);
    features.app_icon = { href: said, ...(type ? { type } : {}) };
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
    console.warn(`Warning: icon: app.icon is ${said}, and no file is there (read from the folder of the project file); the page has Flownet's icon.`);
    return;
  }
  if (TAKEN.test(path.basename(file))) {
    console.warn(`Warning: icon: app.icon is ${said}, and a file of that name beside the page is the build's own (${path.basename(file)}); give the icon another name. The page has Flownet's icon.`);
    return;
  }

  // The build runs in .workspace, so the file is copied from there. The path is written
  // relative, as the targets of copy are, so the generated code holds no path of this machine.
  const from = path.relative(path.resolve(context.projectDir), file).split(path.sep).join('/');
  const name = path.basename(file);
  const type = typeOf(name);
  features.app_icon = { href: `./${encodeURIComponent(name)}`, from, name, ...(type ? { type } : {}) };
}
