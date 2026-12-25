// Runs the extension's own scripts, unchanged, with the browser replaced by stand-ins.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createChrome, createLocks, createTimers } = require('./chrome.js');

const root = path.join(__dirname, '..', '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

// Scripts loaded together share one scope, as in the browser. Returns get(name), which
// reads anything declared at the top of them.
function loadScripts(files, globals) {
  const names = Object.keys(globals);
  const code = files.map(read).join('\n') + '\nreturn name => eval(name);';
  return vm.compileFunction(code, names, { filename: files.at(-1) })(...names.map(name => globals[name]));
}

const quiet = { log() {}, warn() {}, error() {} };

// The browser's side of things. Pass the same one to two pages to have them share storage.
function createBrowser() {
  const timers = createTimers();
  return {
    timers,
    globals: {
      chrome: createChrome(),
      navigator: { locks: createLocks() },
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      setInterval() {},
      console: quiet,
      module: undefined
    }
  };
}

function loadStorage(browser = createBrowser()) {
  const get = loadScripts(['storage.js'], browser.globals);
  return { get, browser, chrome: browser.globals.chrome, local: browser.globals.chrome.storage.local };
}

module.exports = { loadScripts, loadStorage, createBrowser };
