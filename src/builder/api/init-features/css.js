export default function initCssFeature(apiContext) {

  const { atom } = apiContext;
  const features = atom.doc.features;

  const cssEnabled = !!features.css && features.css.enabled !== false;

  // The bun build needs no plugin for CSS: build.js reads style sheets with Bun's own
  // bundler and puts them into the code (see build.js.njk).
  features.css_enabled = cssEnabled;
  const options = features.css?.options;
  if (cssEnabled && options !== null && typeof options === 'object') {
    for (const key of Object.keys(options)) {
      console.warn(`Warning: css: the option "${key}" is not applied by the bun runtime; the style sheets go into the code as written.`);
    }
  }
}
