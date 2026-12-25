// A small stand-in for the browser: chrome.* APIs, the storage lock and timers.
const copy = value => value === undefined ? undefined : structuredClone(value);

// chrome.storage.local / session. Like the real one, it hands out copies.
// refuse: set to a function(changes) that returns true to make a write fail.
function createStorage() {
  const area = {
    data: {},
    refuse: null,
    writes: 0,
    async get(keys) {
      if (keys === null || keys === undefined) return copy(area.data);
      const wanted = typeof keys === 'string' ? [keys] : keys;
      return copy(Object.fromEntries(wanted.filter(key => key in area.data).map(key => [key, area.data[key]])));
    },
    async set(changes) {
      if (area.refuse?.(changes)) throw new Error('Resource::kQuotaBytes quota exceeded');
      area.writes++;
      Object.assign(area.data, copy(changes));
    },
    async remove(key) { delete area.data[key]; },
    async getBytesInUse() { return JSON.stringify(area.data).length; }
  };
  return area;
}

function createEvent() {
  const listeners = new Set();
  return {
    listeners,
    addListener: fn => listeners.add(fn),
    removeListener: fn => listeners.delete(fn),
    emit: (...args) => [...listeners].map(fn => fn(...args))
  };
}

function createChrome() {
  let nextTabId = 1;
  const chrome = {
    messages: [],     // everything sent with runtime.sendMessage
    openTabs: new Map(),
    storage: { local: createStorage(), session: createStorage(), onChanged: createEvent() },
    runtime: {
      onMessage: createEvent(), onInstalled: createEvent(), onStartup: createEvent(),
      sendMessage: async (message) => { chrome.messages.push(copy(message)); }
    },
    sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
    action: { onClicked: createEvent() },
    cookies: { get: async () => null },
    webRequest: { onBeforeRequest: createEvent(), onBeforeSendHeaders: createEvent() },
    scripting: { executeScript: async () => [] },
    tabs: {
      onUpdated: createEvent(),
      create(options, callback) {
        const tab = { id: nextTabId++, url: options.url, active: !!options.active, status: 'complete' };
        chrome.openTabs.set(tab.id, tab);
        callback?.(tab);
        return Promise.resolve(tab);
      },
      async get(id) {
        if (!chrome.openTabs.has(id)) throw new Error(`No tab with id: ${id}.`);
        return chrome.openTabs.get(id);
      },
      async remove(id) { await chrome.tabs.get(id); chrome.openTabs.delete(id); },
      async update(id, changes) { return Object.assign(await chrome.tabs.get(id), changes); },
      async reload(id) { await chrome.tabs.get(id); },
      async query() { return []; }
    }
  };
  return chrome;
}

// navigator.locks: one at a time per name
function createLocks() {
  const last = new Map();
  return {
    request(name, fn) {
      const run = (last.get(name) || Promise.resolve()).then(() => fn());
      last.set(name, run.catch(() => {}));
      return run;
    }
  };
}

// Timers that don't wait: whenever nothing else is left to do, the next one due runs.
function createTimers() {
  let now = 0;
  let nextId = 1;
  let scheduled = false;
  let paused = false;
  const waiting = new Map();
  const schedule = () => {
    if (scheduled || paused || !waiting.size) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      if (paused || !waiting.size) return;
      const [id, timer] = [...waiting].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      waiting.delete(id);
      now = timer.at;
      timer.fn();
      schedule();
    });
  };
  return {
    setTimeout(fn, ms = 0) {
      const id = nextId++;
      waiting.set(id, { fn, at: now + ms });
      schedule();
      return id;
    },
    clearTimeout: id => waiting.delete(id),
    // For tests that look at what happens before a timer runs
    pause() { paused = true; },
    resume() { paused = false; schedule(); }
  };
}

// Lets everything that is ready to run finish
const settle = async (rounds = 20) => {
  for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve));
};

module.exports = { createChrome, createLocks, createTimers, settle };
