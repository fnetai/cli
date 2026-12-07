/**
 * The deploy targets of a project: where it is published, and the version of each target.
 *
 * They are looked for in two places, the first that has them:
 *
 *   1. `targets:` in the project file (fnet.yml, fnode.yml): written there, or taken from a
 *      file with `targets: g::file://./<path>`
 *   2. `fnet/targets.yaml`
 *
 * A deploy writes the new version of a target back to where the target stands.
 */
import path from 'node:path';
import fs from 'node:fs';
import fnetYaml from '@fnet/yaml';
import yaml from 'yaml';

export const TARGETS_FILE = path.join('fnet', 'targets.yaml');

// What a deploy is given to write to. It asks for a target by name and sets its version. It
// gets the map of that target in the file when the file holds the target as it was read:
// under that name, with that version. A target that was read some other way (under a tagged
// key, from a map under a tag, by an expression) has no place there that is surely its own;
// its new version is not written, and save says so. Writing it to a map of the same name
// that was not read would change the wrong target.
function targetsToWrite({ document, map, read }) {
  const versionOf = (target) => {
    const node = target.get('version', true);
    if (yaml.isAlias(node)) return node.resolve(document)?.value;
    return yaml.isScalar(node) ? node.value : node;
  };

  // Looked at once, before a deploy changes a version
  const held = new Map();
  for (const name of Object.keys(read || {})) {
    const target = yaml.isMap(map) ? map.get(name, true) : undefined;
    if (yaml.isMap(target) && String(versionOf(target) ?? '') === String(read[name]?.version ?? '')) held.set(name, target);
  }

  const unwritten = new Set();
  return {
    unwritten,
    get: (name) => held.get(name) || { set: () => unwritten.add(name) }
  };
}

function warnUnwritten({ unwritten, filePath }) {
  if (unwritten.size === 0) return;
  const names = [...unwritten].join(', ');
  console.warn(
    `Warning: the new version of ${names} was not written to ${path.basename(filePath)}: ` +
    `${unwritten.size > 1 ? 'the targets are' : 'the target is'} not there under a plain key ` +
    `(set under a tag or by an expression). Change the version by hand.`
  );
}

// A deploy changes one thing in a target: its version. The new versions are written into
// the text of the file as it is, so that the rest of the file stays byte for byte.
// Returns nothing where that cannot be done (a target that had no version before), or where
// the text would not read back as the document does.
function withNewVersions({ text, document, targets }) {
  const edits = [];
  for (const { value: target } of targets.items) {
    if (!yaml.isMap(target)) continue;
    const version = target.get('version', true);
    if (version === undefined) continue;
    if (!yaml.isScalar(version) || !version.range) return;

    const [start, end] = version.range;
    const was = text.slice(start, end);
    const quote = was[0] === '"' || was[0] === "'" ? was[0] : '';
    const now = `${quote}${version.value}${quote}`;
    if (was !== now) edits.push({ start, end, now });
  }

  let out = text;
  for (const { start, end, now } of edits.sort((a, b) => b.start - a.start))
    out = out.slice(0, start) + now + out.slice(end);

  const read = yaml.parseDocument(out);
  if (read.errors.length > 0 || JSON.stringify(read.toJS()) !== JSON.stringify(document.toJS())) return;
  return out;
}

// The targets as a file holds them: its text, the map of targets in it, and what was read.
// Only the versions are written; where that cannot be done the whole file is written from
// the document, which keeps its content and comments and makes its spacing even.
function targetsIn({ filePath, text, document, map, read, type, toStringOptions }) {
  const yamlDocument = targetsToWrite({ document, map, read });
  return {
    filePath,
    fileContent: text,
    yamlDocument,
    doc: { ...read },
    type,
    save: async () => {
      if (yaml.isMap(map)) {
        const out = withNewVersions({ text, document, targets: map }) ?? document.toString(toStringOptions);
        if (out !== text) fs.writeFileSync(filePath, out);
      }
      warnUnwritten({ unwritten: yamlDocument.unwritten, filePath });
    }
  };
}

// A file that holds the targets, one key each: at its top, or under the path given after #
// (targets: g::file://./deploy/all.yml#/targets).
async function fromFile({ filePath, at = [], read, tags, type }) {
  const { raw, parsed } = await fnetYaml({ file: filePath, tags });
  const document = yaml.parseDocument(raw);
  const map = at.length > 0 ? document.getIn(at, true) : document.contents;
  return targetsIn({ filePath, text: raw, document, map, read: read ?? parsed, type });
}

// The targets under `targets:` of the project file.
async function fromProjectFile({ projectFilePath, projectFileContent, targets, tags, type }) {
  const document = yaml.parseDocument(projectFileContent);
  const node = document.get('targets', true);

  // targets: g::file://./deploy/targets.yml -> the targets are in that file
  if (yaml.isScalar(node) && typeof node.value === 'string') {
    const [, file, fragment] = node.value.match(/^g::file:\/\/([^#]+)(?:#(.*))?$/) || [];
    const filePath = file && path.resolve(path.dirname(projectFilePath), file);
    if (filePath && fs.existsSync(filePath)) {
      const at = (fragment || '').split('/').filter(Boolean);
      return await fromFile({ filePath, at, read: targets, tags, type });
    }
  }

  // Written in the project file (long lines are not folded when the whole file is written).
  // When `targets:` is not a plain map there (under a tag such as t::dev::targets, by an
  // expression), the targets are read and no version is written.
  return targetsIn({
    filePath: projectFilePath,
    text: projectFileContent,
    document,
    map: yaml.isMap(node) ? node : undefined,
    read: targets,
    type,
    toStringOptions: { lineWidth: 0 }
  });
}

// The targets file as it was written before a target had a key of its own: a list under
// `targets:`, the name of an item saying what kind of target it is and its version standing
// in its params.
//
//   targets:                      npm:
//     - name: npm                   type: npm
//       enabled: true        ->     enabled: true
//       params:                     version: 0.1.47
//         name: "@fnet/x"           params:
//         version: 0.1.47             name: "@fnet/x"
//
// A deploy does not read that list. The file is written again as the map it reads, the
// content and the comments of each target kept, and the CLI says that it did so. A file that
// is not that list and nothing else is left as it is, and so is a list with an item of
// another shape.
export function upgradeListOfTargets(filePath, { label = path.basename(filePath) } = {}) {
  const text = fs.readFileSync(filePath, 'utf8');
  const document = yaml.parseDocument(text);
  if (document.errors.length > 0 || !yaml.isMap(document.contents)) return false;
  if (document.contents.items.length !== 1) return false;

  const list = document.get('targets', true);
  if (!yaml.isSeq(list) || list.items.length === 0) return false;

  const keyOf = (pair) => (yaml.isScalar(pair.key) ? pair.key.value : pair.key);
  // version, or version under a tag (t::prod::version)
  const isVersion = (pair) => typeof keyOf(pair) === 'string' && /(^|::)version$/.test(keyOf(pair));

  // Only the shape that is known: a name that says the kind, and params written in the item
  // itself. An item of another shape (no params, params taken from elsewhere with an alias,
  // a type of its own) is not understood, and then the whole file is left as it is.
  const known = (item) => {
    if (!yaml.isMap(item)) return false;
    const name = item.get('name');
    if (typeof name !== 'string' || name === '') return false;
    if (item.has('type')) return false;
    return yaml.isMap(item.get('params', true));
  };
  if (!list.items.every(known)) return false;

  // An anchor or an alias ties two places of the file together; moving one of them could
  // change what the other reads. Such a file is left as it is too.
  let tied = false;
  yaml.visit(document, {
    Alias: () => { tied = true; return yaml.visit.BREAK; },
    Node: (_, node) => { if (node.anchor) { tied = true; return yaml.visit.BREAK; } }
  });
  if (tied) return false;

  const listKey = document.contents.items[0].key;
  const targets = new yaml.YAMLMap();
  for (const item of list.items) {
    const kind = item.get('name');

    // Two targets of one kind: npm, npm-2
    let key = kind;
    for (let n = 2; targets.has(key); n++) key = `${kind}-${n}`;

    // The version comes out of params with its key (plain or under a tag) and its comments,
    // unless the item has a version of its own already
    const params = item.get('params', true);
    const versions = item.items.some(isVersion) ? [] : params.items.filter(isVersion);
    params.items = params.items.filter((pair) => !versions.includes(pair));

    // name: npm becomes type: npm, the pair itself, so that what is written beside it stays
    const target = new yaml.YAMLMap();
    const named = item.items.find((pair) => keyOf(pair) === 'name');
    named.key.value = 'type';
    target.add(named);

    for (const pair of item.items) {
      if (pair === named) continue;
      if (keyOf(pair) === 'params') versions.forEach((version) => target.add(version));
      target.add(pair);
    }

    // The comment above an item of the list stands above the key of its target; the one
    // above `targets:` above the first of them. (The comment above the first item is held
    // by the list.)
    const pair = document.createPair(key, target);
    const first = targets.items.length === 0;
    const above = [first && listKey?.commentBefore, first && list.commentBefore, item.commentBefore].filter(Boolean);
    if (above.length > 0) pair.key.commentBefore = above.join('\n');
    targets.add(pair);
  }

  // What is written after the last item (a target that is commented out, a note) is held
  // by the list, or by the map around it
  const below = [list.comment, document.contents.comment].filter(Boolean);
  if (below.length > 0) targets.comment = below.join('\n');

  document.contents = targets;

  const out = document.toString({ lineWidth: 0 });
  const read = yaml.parseDocument(out);
  if (read.errors.length > 0) return false;

  // Every line of comment of the file must still be there; a file where one would be lost
  // is left as it is
  const comments = (source) => source.split('\n').map((line) => line.match(/#.*$/)?.[0].trim()).filter(Boolean).sort();
  if (JSON.stringify(comments(text.replace(/\r/g, ''))) !== JSON.stringify(comments(out))) return false;

  fs.writeFileSync(filePath, out);
  console.log(
    `Migrated ${label}: the list under targets: is now one key for each target ` +
    `(${targets.items.map((pair) => keyOf(pair)).join(', ')}), as a deploy reads them.`
  );
  return true;
}

/**
 * Load the deploy targets of a project.
 *
 * @param {Object} options
 * @param {string} options.projectDir - The project folder
 * @param {string} options.projectFilePath - The project file
 * @param {string} options.projectFileContent - Its text, as written
 * @param {Object} options.projectFileParsed - Its content, as read
 * @param {Array} options.tags - The tags of this run
 * @param {string} options.type - 'workflow.deploy' or 'library.deploy'
 * @returns {Promise<Object|undefined>} The targets, or nothing when the project has none
 */
export async function loadTargets({ projectDir, projectFilePath, projectFileContent, projectFileParsed, tags, type }) {
  const targets = projectFileParsed?.targets;
  const isMap = targets !== null && typeof targets === 'object' && !Array.isArray(targets);

  // The first place that has targets: an empty map has none
  if (isMap && Object.keys(targets).length > 0)
    return await fromProjectFile({ projectFilePath, projectFileContent, targets, tags, type });

  // Something else under the key (a list, a text): not targets, and said so.
  if (!isMap && targets !== undefined && targets !== null) {
    console.warn(
      `Warning: targets: in ${path.basename(projectFilePath)} is not read: it must be a map with one key for each target ` +
      `(or targets: g::file://./<path>, a file that holds that map).`
    );
  }

  const filePath = path.resolve(projectDir, TARGETS_FILE);
  if (fs.existsSync(filePath)) {
    // A file of an older CLI holds a list; a deploy reads a map
    try {
      upgradeListOfTargets(filePath, { label: TARGETS_FILE });
    } catch (error) {
      console.warn(
        `Warning: ${TARGETS_FILE} holds the list of targets of an older CLI and could not be written again ` +
        `as the map a deploy reads: ${error.message}`
      );
    }
    return await fromFile({ filePath, tags, type });
  }
}
