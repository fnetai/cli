// What an atom target asks of the Atom beyond publishing (since 1.41.0): that the version may
// run (params.runs), and the addresses that serve it (params.address). Both are off unless the
// target says them: publishing runs nothing and opens nothing.
//
// Two readings, in two moments of a deploy:
//   askedOf   what the target says, checked for its form alone. It needs no build, so a deploy
//             asks it of every enabled target before any target runs.
//   planOf    what will be sent, once the build is known: the flows that can run, the file,
//             the folder of the page. It is asked before anything is packed or sent.
//
// This file imports nothing of the Atom's client, so that reading a target costs nothing.

import semver from 'semver';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const ADDRESS_KEYS = ['at', 'flow', 'page', 'methods', 'version', 'index', 'fallback', 'replace'];

const isName = (value) => typeof value === 'string' && value.trim() !== '';
const list = (names) => names.map(name => JSON.stringify(name)).join(', ');

/** Where the host file and the page of a build are in its archive: package/ before the path. */
const inArchive = (file) => `package/${file}`;

/**
 * What the target says, in one form: `runs` (undefined, true or a list of names) and
 * `addresses` (a list, empty when none). Throws, naming the target and the key, for what is
 * said in a form the target does not have.
 * @param {Object} target - A target of type atom, with its name.
 * @returns {{ runs: (true|string[]|undefined), addresses: Object[] }}
 */
export function askedOf(target) {
  const params = target?.params || {};
  const where = `The target '${target?.name}' (atom)`;

  let runs;
  if (params.runs === true) runs = true;
  else if (Array.isArray(params.runs)) {
    if (params.runs.length < 1 || params.runs.length > 64 || !params.runs.every(isName) || new Set(params.runs).size !== params.runs.length)
      throw new Error(`${where} has params.runs as a list that is not 1 to 64 names of flows, each once. Say runs: true for the flows the build can run, or name them: runs: [quote, pay].`);
    runs = [...params.runs];
  }
  else if (params.runs !== undefined && params.runs !== null && params.runs !== false)
    throw new Error(`${where} has params.runs: ${JSON.stringify(params.runs)}. Say runs: true for the flows the build can run, or a list of their names (runs: [quote, pay]); leave it out to publish and let nothing run.`);

  const said = params.address === undefined || params.address === null ? [] : Array.isArray(params.address) ? params.address : [params.address];
  const addresses = said.map((one, index) => {
    const which = said.length > 1 ? `${where}, address ${index + 1}` : `${where}, params.address`;
    if (one === null || typeof one !== 'object' || Array.isArray(one))
      throw new Error(`${which} is not an address: say at: (a host, and a path when it has one: api.localhost/quote) and what it serves, flow: <name> or page: true.`);
    const unknown = Object.keys(one).filter(key => !ADDRESS_KEYS.includes(key));
    if (unknown.length) throw new Error(`${which} says ${list(unknown)}, which an address of a target does not have. It has: ${ADDRESS_KEYS.join(', ')}.`);
    if (!isName(one.at)) throw new Error(`${which} has no at: the host, and the path when it has one (shop.localhost, api.localhost/quote).`);

    const servesFlow = one.flow !== undefined && one.flow !== null && one.flow !== false;
    const servesPage = one.page === true;
    if (one.page !== undefined && one.page !== null && one.page !== true && one.page !== false)
      throw new Error(`${which} has page: ${JSON.stringify(one.page)}. Say page: true for the page of the build.`);
    if (servesFlow === servesPage)
      throw new Error(`${which} (${one.at}) ${servesFlow ? 'says both flow: and page:; an address serves one thing' : 'does not say what it serves: flow: <name> runs a flow of the build, page: true serves its page'}.`);
    if (servesFlow && !isName(one.flow))
      throw new Error(`${which} (${one.at}) has flow: ${JSON.stringify(one.flow)}, which is not the name of a flow.`);

    if (one.methods !== undefined) {
      if (!servesFlow) throw new Error(`${which} (${one.at}) says methods: and serves a page; a page is asked with GET.`);
      const methods = Array.isArray(one.methods) ? one.methods : [one.methods];
      if (methods.length < 1 || !methods.every(method => METHODS.includes(method)) || new Set(methods).size !== methods.length)
        throw new Error(`${which} (${one.at}) has methods: ${JSON.stringify(one.methods)}. It is a list of ${METHODS.join(', ')}, each once; POST alone when it is not said.`);
    }
    for (const key of ['index', 'fallback']) {
      if (one[key] === undefined) continue;
      if (!servesPage) throw new Error(`${which} (${one.at}) says ${key}: and runs a flow; ${key}: belongs to an address that serves a page.`);
      if (!isName(one[key])) throw new Error(`${which} (${one.at}) has ${key}: ${JSON.stringify(one[key])}, which is not a path of a file.`);
    }
    if (one.version !== undefined && (!isName(String(one.version)) || semver.validRange(String(one.version)) === null))
      throw new Error(`${which} (${one.at}) has version: ${JSON.stringify(one.version)}, which is neither a version nor a range (1.2.0, ^1.0.0, *). Without it the address gives the highest version there is.`);
    if (one.replace !== undefined && typeof one.replace !== 'boolean')
      throw new Error(`${which} (${one.at}) has replace: ${JSON.stringify(one.replace)}. Say replace: true to change an address that serves something else.`);

    return {
      at: one.at.trim(),
      ...(servesFlow ? { flow: one.flow.trim() } : { page: true }),
      ...(one.methods !== undefined ? { methods: Array.isArray(one.methods) ? [...one.methods] : [one.methods] } : {}),
      ...(one.version !== undefined ? { version: String(one.version).trim() } : {}),
      ...(one.index !== undefined ? { index: one.index } : {}),
      ...(one.fallback !== undefined ? { fallback: one.fallback } : {}),
      ...(one.replace === true ? { replace: true } : {}),
    };
  });

  const twice = addresses.map(one => one.at.toLowerCase().replace(/\/+$/, '')).find((at, index, all) => all.indexOf(at) !== index);
  if (twice) throw new Error(`${where} names the address ${twice} twice; an address serves one thing.`);

  return { runs, addresses };
}

/** Whether what is asked needs a token that names flow.run: letting run, or an address that runs a flow. */
export function asksToRun(asked) {
  return asked.runs !== undefined || asked.addresses.some(one => one.flow !== undefined);
}

/**
 * What will be sent, from what the target asks and what the build is (the doc of the version):
 * `runs` as the Atom takes it ({ file, flows }) or undefined, and each address with its
 * `serves`. Throws, before anything is sent, for what the build cannot give.
 * @param {Object} input
 * @param {Object} input.target
 * @param {{ runs: (true|string[]|undefined), addresses: Object[] }} input.asked - From askedOf.
 * @param {string} input.name - The name in the registry, @scope/name.
 * @param {Object} input.doc - What the version says of itself (entries.host, entries.app).
 */
export function planOf({ target, asked, name, doc }) {
  const where = `The target '${target.name}' (atom)`;
  const host = doc?.entries?.host;
  const can = Array.isArray(host?.flows) ? host.flows : [];
  const noFile = `the build has no file an Atom runs. Say features: host: true in the project file (the bun runtime), build, and read the warnings of the build: a file that an Atom could not run is not kept (dist/host/esm/index.js).`;
  const noFlows = `the file an Atom runs holds no flow to run: every flow of the project shows a form or sets a schedule.`;

  let runs;
  if (asked.runs !== undefined) {
    if (!host?.file) throw new Error(`${where} asks that the version may run (params.runs), and ${noFile}`);
    if (can.length === 0) throw new Error(`${where} asks that the version may run (params.runs), and ${noFlows}`);
    const flows = asked.runs === true ? can : asked.runs;
    const missing = flows.filter(flow => !can.includes(flow));
    if (missing.length) throw new Error(`${where} asks to let run ${list(missing)}, which the build cannot run in an Atom. It can run: ${list(can)} (a flow with a form or a schedule step, and one that calls such a flow, is left out).`);
    runs = { file: inArchive(host.file), flows };
  }

  const addresses = asked.addresses.map(one => {
    const version = one.version !== undefined ? { version: one.version } : {};
    if (one.flow !== undefined) {
      if (!host?.file) throw new Error(`${where} asks for an address that runs the flow ${JSON.stringify(one.flow)} (${one.at}), and ${noFile}`);
      if (!can.includes(one.flow)) throw new Error(`${where} asks for an address (${one.at}) that runs ${JSON.stringify(one.flow)}, which the build cannot run in an Atom. It can run: ${can.length ? list(can) : 'nothing'}.`);
      if (runs && !runs.flows.includes(one.flow)) throw new Error(`${where} asks for an address (${one.at}) that runs ${JSON.stringify(one.flow)}, and params.runs does not let that flow run (it names ${list(runs.flows)}).`);
      return { at: one.at, replace: one.replace === true, what: `runs ${one.flow}`, serves: { flow: { of: name, ...version, flow: one.flow, ...(one.methods ? { methods: one.methods } : {}) } } };
    }
    const page = doc?.entries?.app;
    if (typeof page !== 'string' || !page.includes('/'))
      throw new Error(`${where} asks for an address that serves the page of the build (${one.at}), and the build has no page (dist/app). A flow project with form steps builds one.`);
    const folder = inArchive(page.slice(0, page.lastIndexOf('/')));
    return { at: one.at, replace: one.replace === true, what: `serves the page (${folder})`, serves: { files: { of: name, ...version, folder, ...(one.index ? { index: one.index } : {}), ...(one.fallback ? { fallback: one.fallback } : {}) } } };
  });

  return { runs, addresses };
}
