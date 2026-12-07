// play.mjs <flows file>
//
// Plays the app of a built reference flow and checks what its forms show.
//
// A flow with a form step cannot be checked with `fnet cli`: its forms need a page. This tool
// gives the built app a DOM (jsdom) inside this process, then does what the `play` list in the
// `$meta` of the flows file says: look at the screen, type, click. `fnet app` shows the same app
// in a real browser.
//
//   $meta:
//     play:
//       entry: app            # app (default): dist/app/esm, the way the page starts it.
//                             # library: dist/default/esm, to see what the flow returns.
//       server:               # optional: start the command line program first, and let the
//         port: 8791          # page ask it (the app of a flow whose main is a server).
//       steps:
//         - screen: "What is your name? | Send"    # the texts on the screen, joined with " | "
//         - type: Ada                              # type into an input ...
//           into: "#name"                          # ... found by a CSS selector
//         - click: Send                            # a button, an option or a link by its words, or a CSS selector
//         - choose: { name: cv.pdf, type: application/pdf, text: "..." }   # give a file (or a list of
//           into: "[data-picker]"                  # files) to a file input, as the dialog of a browser would
//         - field: Ada                             # what an input holds now ...
//           of: "#name"                            # ... found by a CSS selector
//         - progress: 50                           # how far the screen says it is, in percent; none: no line
//         - there: ".asya-back"                    # something is on the screen, by a CSS selector
//         - gone: ".asya-back"                     # ... or is not
//         - transition: push                       # how the last screen came: the name of the transition
//                                                  # (with " back" when the person went back), or none
//         - browser: back                          # the back of the browser (or forward), as a person presses it
//         - returns: { name: Ada }                 # entry: library only: what the flow returned
//
// Run it from fnet-reference: `frun form-01` (which is `frun play --category form --index 01`:
// a build, then this file with the flows file).

import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { JSDOM } from 'jsdom';
import { parse } from 'yaml';

const flowsFile = process.argv[2];
if (!flowsFile) {
  console.error('Usage: play.mjs <flows file>');
  process.exit(2);
}

const play = parse(readFileSync(flowsFile, 'utf8'))?.$meta?.play;
if (!play?.steps) {
  console.error(`${flowsFile} has no $meta.play.steps`);
  process.exit(2);
}

const workspace = resolve('.workspace');
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// Tries until check() gives something, for at most `ms`.
const until = async (check, ms = 5000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value || Date.now() > end) return value;
    await sleep(50);
  }
};

// The command line program of the flow, when the app needs its server.
let server;
let address = 'http://localhost/';
if (play.server) {
  address = `http://127.0.0.1:${play.server.port}/`;
  server = spawn('bun', ['./dist/cli/esm/index.js', '--port', String(play.server.port)], { cwd: workspace, stdio: 'inherit' });
  const up = await until(() => fetch(address).then(() => true, () => false), 10000);
  if (!up) {
    console.error(`The server did not answer at ${address}`);
    server.kill();
    process.exit(1);
  }
}

// A page: a container, as dist/app/esm/index.html has it.
const { window } = new JSDOM('<!doctype html><html><head></head><body><div id="container" style="height:100%"></div></body></html>', {
  url: address,
  pretendToBeVisual: true,
});
window.matchMedia ||= () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
window.ResizeObserver ||= class { observe() {} unobserve() {} disconnect() {} };

// A DOM without a screen has no view transitions. A stand-in takes their place: the app goes
// the way it goes in a browser that has them, nothing moves, and the play can ask how the last
// screen came. (The way of a browser without them is checked by the tests of @fnet/react-app.)
let came = 'none';
window.document.startViewTransition = (update) => {
  const root = window.document.documentElement;
  came = [root.getAttribute('data-fnet-transition') || 'unnamed', root.getAttribute('data-fnet-way') === 'back' ? 'back' : null].filter(Boolean).join(' ');
  const done = Promise.resolve().then(update);
  return { ready: done, updateCallbackDone: done, finished: done };
};

// The app is written for a browser: what it reads from the global scope comes from the page.
for (const key of Object.getOwnPropertyNames(window)) {
  if (key in globalThis || key === 'window' || key === 'document') continue;
  try {
    Object.defineProperty(globalThis, key, { configurable: true, get: () => window[key], set: (value) => { try { window[key] = value; } catch {} } });
  } catch {}
}
for (const [key, value] of Object.entries({ window, document: window.document, navigator: window.navigator })) {
  Object.defineProperty(globalThis, key, { configurable: true, value });
}

// A page asks its own server with a path; fetch outside a browser needs the whole address.
const plainFetch = globalThis.fetch;
const pageFetch = (input, init) => plainFetch(typeof input === 'string' ? new URL(input, window.location.href).href : input, init);
Object.defineProperty(globalThis, 'fetch', { configurable: true, writable: true, value: pageFetch });
window.fetch = pageFetch;

const container = window.document.getElementById('container');

// The texts on the screen, in order, joined with " | ".
const screen = () => {
  const texts = [];
  const walker = window.document.createTreeWalker(container, window.NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = walker.currentNode.textContent.replace(/\s+/g, ' ').trim();
    if (text) texts.push(text);
  }
  return texts.join(' | ');
};

// What a person clicks: a button, or anything that says by its role that it is clicked (an
// option of a list, a box to tick, a link).
const CLICKED = 'button, a, [role="button"], [role="radio"], [role="checkbox"], [role="option"], [role="link"]';

// The words of an element as they are read out: its aria-label when it has one (a star is
// "3 of 5"), else its text without the parts that are only decoration (aria-hidden), such as
// the letter key before an option.
const wordsOf = (element) => {
  const label = element.getAttribute('aria-label');
  if (label) return label.trim();
  const copy = element.cloneNode(true);
  copy.querySelectorAll('[aria-hidden="true"]').forEach((hidden) => hidden.remove());
  return copy.textContent.trim();
};

const find = (target) => {
  let element = null;
  try { element = window.document.querySelector(target); } catch {}
  return element || [...window.document.querySelectorAll(CLICKED)].find((clicked) => wordsOf(clicked) === target);
};

// Start the flow.
let returned;
let hasReturned = false;
if (play.entry === 'library') {
  const { default: Engine } = await import(pathToFileURL(resolve(workspace, 'dist/default/esm/index.js')).href);
  new Engine().run({ container }).then((value) => { returned = value; hasReturned = true; });
} else {
  const { createApp } = await import(pathToFileURL(resolve(workspace, 'dist/app/esm/index.js')).href);
  createApp({ container })();
}

let failed = 0;
const report = (ok, line, detail) => {
  console.log(`${ok ? 'ok     ' : 'DIFFERS'} ${line}`);
  if (!ok) {
    failed += 1;
    console.log(`        ${detail}`);
  }
};

for (const step of play.steps) {
  if ('screen' in step) {
    const same = await until(() => screen() === step.screen);
    report(same, `screen: ${step.screen}`, `the screen shows: ${screen()}`);
  } else if ('type' in step) {
    came = 'none';
    const input = await until(() => find(step.into));
    if (input) {
      // React watches the value setter of the element, so the value is set through it. A
      // field with lines (a textarea) has a setter of its own.
      const kind = input.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement : window.HTMLInputElement;
      Object.getOwnPropertyDescriptor(kind.prototype, 'value').set.call(input, String(step.type));
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    }
    report(!!input, `type: ${step.type} into ${step.into}`, 'no such input on the screen');
  } else if ('click' in step) {
    const button = await until(() => find(step.click));
    // What the person does next starts anew: a screen that then simply takes the place says none.
    came = 'none';
    if (button) button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    report(!!button, `click: ${step.click}`, `nothing to click; the screen shows: ${screen()}`);
  } else if ('choose' in step) {
    const input = await until(() => find(step.into));
    const chosen = Array.isArray(step.choose) ? step.choose : [step.choose];
    if (input) {
      // What a person would pick in the dialog of the browser, which a DOM without a screen
      // does not have: the files are made here and given to the file input.
      const files = chosen.map((one) => new window.File([one.text ?? ''], one.name, { type: one.type ?? '' }));
      Object.defineProperty(input, 'files', { configurable: true, value: files });
      input.dispatchEvent(new window.Event('change', { bubbles: true }));
    }
    report(!!input, `choose: ${chosen.map((one) => one.name).join(', ')} into ${step.into}`, 'no such file input on the screen');
  } else if ('field' in step) {
    const holds = () => find(step.of)?.value;
    const same = await until(() => holds() === String(step.field));
    report(!!same, `field: ${JSON.stringify(String(step.field))} of ${step.of}`,
      holds() === undefined ? 'no such input on the screen' : `the field holds: ${JSON.stringify(holds())}`);
  } else if ('progress' in step) {
    // How far, as the line of the screen says it to a screen reader.
    const far = () => {
      const line = window.document.querySelector('[role="progressbar"]');
      return line ? (line.getAttribute('aria-valuenow') ?? 'busy') : 'none';
    };
    const same = await until(() => far() === String(step.progress));
    report(!!same, `progress: ${step.progress}`, `the screen says: ${far()}`);
  } else if ('there' in step) {
    const found = await until(() => window.document.querySelector(step.there));
    report(!!found, `there: ${step.there}`, 'not on the screen');
  } else if ('gone' in step) {
    const none = await until(() => !window.document.querySelector(step.gone));
    report(!!none, `gone: ${step.gone}`, 'it is on the screen');
  } else if ('browser' in step) {
    came = 'none';
    const way = step.browser === 'forward' ? 'forward' : 'back';
    window.history[way]();
    // The browser moves a moment later, and tells the page then.
    await sleep(100);
    report(step.browser === 'back' || step.browser === 'forward', `browser: ${step.browser}`, 'back or forward');
  } else if ('transition' in step) {
    // How the screen came since the last thing the person did (a click, typing).
    const same = await until(() => came === String(step.transition), 1000);
    report(!!same, `transition: ${step.transition}`, `the last screen came with: ${came}`);
  } else if ('returns' in step) {
    await until(() => hasReturned);
    report(hasReturned && isDeepStrictEqual(returned, step.returns), `returns: ${JSON.stringify(step.returns)}`,
      hasReturned ? `the flow returned: ${JSON.stringify(returned)}` : 'the flow has not returned');
  } else {
    report(false, JSON.stringify(step), 'not a play step: screen, type, click, choose, field, progress, there, gone, transition, browser or returns');
  }
}

server?.kill();
console.log(failed ? `${failed} step(s) differ` : 'All steps as written');
process.exit(failed ? 1 : 0);
