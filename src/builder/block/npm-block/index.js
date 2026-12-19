import callBlock from '../call/index.js';

class NpmWrapper {
  #key;
  #npm;
  #master;
  #extras;
  #arrayToMaster;

  constructor({ key, npm, master, extras, arrayToMaster = false }) {
    this.#key = key;
    this.#npm = npm;
    this.#master = master;
    this.#extras = extras;
    this.#arrayToMaster = Boolean(arrayToMaster);
  }

  // The key that makes a step this block: shell, config, ai ...
  get key() {
    return this.#key;
  }

  hits({ node }) {
    return node.definition.hasOwnProperty(this.#key);
  }

  async init(api) {
    const { node } = api;

    const name = this.#key;
    const definition = node.definition;
    const value = definition[name];
    const valueType = typeof value;

    definition.call = `npm:${this.#npm}`;
    if (valueType !== 'object' || (this.#arrayToMaster && Array.isArray(value))) {
      definition.args = { ...definition.args, [`${this.#master}`]: value };
    } else {
      definition.args = value;
    }
    delete definition[name];

    if (this.#extras) {
      for (const extra in this.#extras) {
        definition[extra] = this.#extras[extra];
      }
    }

    node.context = node.context || {};
    node.context.shorthand = this.#key;
    console.log(`[npm-block] ${this.#key} --> ${this.#npm}`);
    await callBlock.init(api);
  }
}

export default function createNpmWrapper(args) {
  return new NpmWrapper(args);
}