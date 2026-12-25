// Runs side-panel.js with a bare-bones page: enough to press buttons and read text,
// but it draws nothing and doesn't parse HTML.
const { loadScripts, createBrowser } = require('./load.js');
const { settle } = require('./chrome.js');

class FakeElement {
  constructor(id = '') {
    Object.assign(this, { id, textContent: '', innerHTML: '', value: '', style: {}, dataset: {}, children: [], attributes: {} });
    this.listeners = {};
    const classes = this.classes = new Set();
    this.classList = {
      add: name => classes.add(name),
      remove: name => classes.delete(name),
      contains: name => classes.has(name),
      toggle: (name, on = !classes.has(name)) => { on ? classes.add(name) : classes.delete(name); }
    };
  }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  // Resolves once the listeners are done, so a test can wait for a press to finish
  dispatch(type, event = {}) {
    return Promise.all((this.listeners[type] || []).map(fn => fn({ type, target: this, preventDefault() {}, ...event })));
  }
  click() { return this.dispatch('click', { detail: 1 }); }
  setAttribute(name, value) { this.attributes[name] = value; }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.children.push(node); }
  prepend(node) { this.children.unshift(node); }
  replaceChildren(...nodes) { this.children = nodes; }
  removeChild(node) { this.children = this.children.filter(child => child !== node); }
  get lastChild() { return this.children.at(-1); }
  matches() { return false; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 0 }; }
  cloneNode() { return new FakeElement(); }
  replaceWith() {}
  removeAttribute() {}
  remove() {}
  blur() {}
}

// background: one from loadBackground, to answer what the panel sends
async function loadPanel({ browser = createBrowser(), data = {}, undoStack, background } = {}) {
  const { chrome } = browser.globals;
  if (background) chrome.runtime.sendMessage = background.send;
  Object.assign(chrome.storage.local.data, structuredClone(data));
  if (undoStack) chrome.storage.session.data.undoStack = undoStack;

  const elements = new Map();
  const $ = (id) => {
    if (!elements.has(id)) elements.set(id, new FakeElement(id));
    return elements.get(id);
  };
  const document = Object.assign(new FakeElement(), {
    visibilityState: 'visible',
    getElementById: $,
    createElement: () => new FakeElement(),
    body: new FakeElement()
  });
  const voice = { init() {}, stop() {}, mode: 'off', knows: () => false };
  const get = loadScripts(['storage.js', 'side-panel.js'], {
    ...browser.globals, document, window: new FakeElement(), Image: FakeElement,
    Voice: { ...voice }, VoiceTest: { ...voice }
  });
  await settle();

  return {
    get, $, browser, chrome, settle,
    local: chrome.storage.local,
    async key(key, more = {}) { await document.dispatch('keydown', { key, ...more }); await settle(); },
    // A message from the background
    receive(message) { chrome.runtime.onMessage.emit(message, {}, () => {}); },
    waiting: () => get('queue').slice(get('currentIndex')).map(item => item.videoId)
  };
}

module.exports = { loadPanel };
