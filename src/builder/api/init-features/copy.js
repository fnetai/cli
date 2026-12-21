const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const clone = (value) => JSON.parse(JSON.stringify(value));

// Target options not supported by the Bun copy runner.
const NOT_UNDER_BUN = ['transform'];

export default function initCopyFeature(apiContext) {

  const { atom } = apiContext;
  const features = atom.doc.features;

  // Legacy form: copy: true + copy_options: { targets }. Read when features.copy has no own options.
  const written = features.copy_options;
  const own = features.copy?.options;
  const options = isMap(written) && !isMap(own) ? clone(written) : {};

  // build.js copies the targets itself after the outputs are built. The app page and icon
  // are copied there already.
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
}
