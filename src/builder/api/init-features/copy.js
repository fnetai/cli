import merge from '../../../utils/deep-merge.js';
import featureTemplate from './feature-template.js';

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const clone = (value) => JSON.parse(JSON.stringify(value));

// The options of the project go over those the build starts with, key by key. The targets
// are two lists of things to copy, not one list written twice: those of the project come
// after those of the build. (Merged item by item, the first target of the project took the
// place of the app's index.html, and the app was built without its page.)
function withTargetsAfter(base, own) {
  const { targets: ownTargets, ...rest } = own;
  const merged = merge(base, rest);
  if (Array.isArray(ownTargets)) merged.targets = [...(Array.isArray(merged.targets) ? merged.targets : []), ...clone(ownTargets)];
  else if (isMap(ownTargets)) {
    // One target written without the dash: not a list, so it is not read; what the build
    // copies itself stays
    console.warn('Warning: copy: targets is not a list and is not read; write each target as an item (- src: ..., dest: ...).');
  }
  else if (ownTargets !== undefined) merged.targets = ownTargets;
  return merged;
}

// What rollup-plugin-copy takes in a target and the copy of the bun build does not do.
const NOT_UNDER_BUN = ['transform'];

export default function initCopyFeature(apiContext) {

  const { atom, packageDevDependencies } = apiContext;
  const features = atom.doc.features;

  // What is copied was once written next to the switch (copy: true, copy_options: { targets }).
  // Projects of that time still say it so. It is read where features.copy has no options of
  // its own; the two are not mixed.
  const written = features.copy_options;
  const own = features.copy?.options;
  const options = isMap(written) && !isMap(own) ? clone(written) : {};

  // The bun build has no rollup and no plugin: build.js copies the targets itself, after
  // the outputs are built. The page of an app is copied there already.
  if (features.runtime.type === 'bun') {
    // As under the node runtime: a project with an app page and no word about copy has it on
    const byApp = features.app?.enabled === true && !Reflect.has(features.app, 'copy') && !Reflect.has(features, 'copy');
    const on = byApp || (!!features.copy && features.copy?.enabled !== false);
    const said = isMap(own) ? own : options;
    if (on && isMap(said.targets)) {
      console.warn('Warning: copy: targets is not a list and is not read; write each target as an item (- src: ..., dest: ...).');
    }
    const listed = on && Array.isArray(said.targets) ? clone(said.targets) : [];
    const whole = (target) => isMap(target) && target.src !== undefined && target.dest !== undefined;
    for (const target of listed) {
      if (!whole(target)) console.warn(`Warning: copy: a target needs src and dest and is not copied: ${JSON.stringify(target)}`);
    }
    const targets = listed.filter(whole);

    features.copy_enabled = targets.length > 0;
    features.copy_targets = targets;

    for (const key of Object.keys(isMap(said) ? said : {})) {
      if (key !== 'targets' && on) console.warn(`Warning: copy: the option "${key}" is not applied by the bun runtime; the targets are copied.`);
    }
    for (const target of targets) {
      for (const key of NOT_UNDER_BUN) {
        if (Reflect.has(target, key)) console.warn(`Warning: copy: "${key}" of a target is not applied by the bun runtime (target ${JSON.stringify(target.src)}).`);
      }
    }
    return;
  }

  // TODO: remove it later
  // app specific
  if (features.app?.enabled === true) {
    options.targets = options.targets || [];
    options.targets.push({ src: "./src/app/index.html", dest: features.app.dir });
    // app.icon names a file of the project: it goes beside the page, as the page does
    // (init-features/app-icon.js). Under the bun runtime build.js copies it with the page.
    // The copy of the node runtime reads src as a pattern: the signs of one in the name of the
    // file (icon (2).svg, as a download is named) are written as themselves, or the pattern
    // would name no file and the page would ask for an icon that is not there.
    if (features.app_icon?.from) options.targets.push({ src: features.app_icon.from.replace(/[()[\]{}*?!+@|]/g, '\\$&'), dest: features.app.dir });
    if (!Reflect.has(features.app, "copy")) {
      if (!Reflect.has(features, "copy")) {
        features.copy = true;
      }
    }
  }

  featureTemplate({
    feature: {
      name: "copy",
      packages: [["rollup-plugin-copy", "^3"], ["chokidar", "^3"]],
      options,
      mergeOptions: withTargetsAfter
      // extraCheck
    }, features, packageDevDependencies
  });
};
