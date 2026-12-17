const StorageKeys = {
  CHANNEL_SNAPSHOTS: 'channelSnapshots',
  REVIEW_QUEUE: 'reviewQueue',
  PROCESSED_ITEMS: 'processedItems',
  WATCH_LATER: 'watchLater',
  SETTINGS: 'settings',
  SCRAPE_LOG: 'scrapeLog'
};

const DEFAULT_SETTINGS = {
  cadenceMinutes: 60,
  maxAgeDays: 5,
  playlistName: 'vInder',
  playlistId: null,
  accountIndex: 0,
  accountNames: null,
  confirmedAccountName: null,
  hideWatched: false
};

// Watched at or above this percentage counts as "watched"
const WATCHED_THRESHOLD = 90;

function isWatched(item) {
  return (item.watchedPercent || 0) >= WATCHED_THRESHOLD;
}

// Turns a relative label into a timestamp, measured back from `now`. Handles
// "3 days ago" and YouTube's short form, with or without views ("2K 7d ago", "10K1mo ago")
function parsePublishedLabel(label, now = Date.now()) {
  if (!label) return null;
  const match = label.match(/(?<!\d)(\d{1,2})\s*(s|sec|second|m|min|minute|h|hr|hour|d|day|w|wk|week|mo|month|y|yr|year)s?\s+ago/i);
  if (!match) return null;
  const num = parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  const multipliers = {
    s: 1000, m: 60000, h: 3600000,
    d: 86400000, w: 604800000, mo: 2592000000, y: 31536000000
  };
  return now - num * multipliers[unit.startsWith('mo') ? 'mo' : unit[0]];
}

// When a queued video was published. Labels are frozen at scan time, so they're
// read relative to addedAt. Returns null when the date can't be worked out.
function getPublishedTime(item) {
  const label = (item.publishedLabel || '').replace(/\s+/g, ' ').trim();
  const scheduled = label.match(/(?:Scheduled for|Premieres)\s+(.+)$/i);
  if (scheduled) {
    const time = Date.parse(scheduled[1]);
    return Number.isNaN(time) ? null : time;
  }
  if (!item.addedAt) return null;
  return parsePublishedLabel(label, item.addedAt) ?? item.addedAt;
}

async function getSettings() {
  const result = await chrome.storage.local.get(StorageKeys.SETTINGS);
  return { ...DEFAULT_SETTINGS, ...result[StorageKeys.SETTINGS] };
}

async function saveSettings(settings) {
  await chrome.storage.local.set({ [StorageKeys.SETTINGS]: settings });
}

async function getQueue() {
  const [queueResult, processedResult, settings] = await Promise.all([
    chrome.storage.local.get(StorageKeys.REVIEW_QUEUE),
    chrome.storage.local.get(StorageKeys.PROCESSED_ITEMS),
    getSettings()
  ]);
  const queue = queueResult[StorageKeys.REVIEW_QUEUE] || [];
  const processed = processedResult[StorageKeys.PROCESSED_ITEMS] || {};
  return queue.filter(item => {
    const status = processed[item.videoId];
    if (settings.hideWatched && isWatched(item)) return false;
    return status !== 'watched' && status !== 'ignored';
  });
}

// These writes are read-modify-write; run them one at a time so overlapping ones
// (scan + history check, two quick undos) can't overwrite each other.
let lastWrite = Promise.resolve();
function withWriteLock(fn) {
  const run = lastWrite.then(fn);
  lastWrite = run.catch(() => {});
  return run;
}

function addToQueue(items) {
  return withWriteLock(async () => {
    const result = await chrome.storage.local.get(StorageKeys.REVIEW_QUEUE);
    const queue = result[StorageKeys.REVIEW_QUEUE] || [];
    const existingIds = new Set(queue.map(item => item.videoId));
    const newItems = items.filter(item => !existingIds.has(item.videoId));
    if (newItems.length > 0) {
      await chrome.storage.local.set({
        [StorageKeys.REVIEW_QUEUE]: [...queue, ...newItems]
      });
    }
    return newItems.length;
  });
}

// percentById: { videoId: percent }. Returns how many queued videos changed.
function updateWatchedPercents(percentById) {
  return withWriteLock(async () => {
    const result = await chrome.storage.local.get(StorageKeys.REVIEW_QUEUE);
    const queue = result[StorageKeys.REVIEW_QUEUE] || [];
    let changed = 0;
    for (const item of queue) {
      const percent = percentById[item.videoId] || 0;
      if (percent > (item.watchedPercent || 0)) {
        item.watchedPercent = percent;
        changed++;
      }
    }
    if (changed > 0) {
      await chrome.storage.local.set({ [StorageKeys.REVIEW_QUEUE]: queue });
    }
    return changed;
  });
}

// Returns each video's previous status (null if none) so the change can be undone
function markItems(videoIds, status) {
  return withWriteLock(async () => {
    const result = await chrome.storage.local.get(StorageKeys.PROCESSED_ITEMS);
    const processed = result[StorageKeys.PROCESSED_ITEMS] || {};
    const previous = {};
    for (const videoId of videoIds) {
      previous[videoId] = processed[videoId] ?? null;
      processed[videoId] = status;
    }
    await chrome.storage.local.set({ [StorageKeys.PROCESSED_ITEMS]: processed });
    return previous;
  });
}

function restoreItems(previous) {
  return withWriteLock(async () => {
    const result = await chrome.storage.local.get(StorageKeys.PROCESSED_ITEMS);
    const processed = result[StorageKeys.PROCESSED_ITEMS] || {};
    for (const [videoId, status] of Object.entries(previous)) {
      if (status === null) delete processed[videoId];
      else processed[videoId] = status;
    }
    await chrome.storage.local.set({ [StorageKeys.PROCESSED_ITEMS]: processed });
  });
}

async function clearSkipped() {
  const result = await chrome.storage.local.get(StorageKeys.PROCESSED_ITEMS);
  const processed = result[StorageKeys.PROCESSED_ITEMS] || {};
  for (const [videoId, status] of Object.entries(processed)) {
    if (status === 'skipped') {
      delete processed[videoId];
    }
  }
  await chrome.storage.local.set({ [StorageKeys.PROCESSED_ITEMS]: processed });
}

async function getSnapshots() {
  const result = await chrome.storage.local.get(StorageKeys.CHANNEL_SNAPSHOTS);
  return result[StorageKeys.CHANNEL_SNAPSHOTS] || {};
}

async function saveSnapshot(channelId, videoIds) {
  const snapshots = await getSnapshots();
  snapshots[channelId] = {
    lastVideoIds: videoIds,
    lastRun: Date.now()
  };
  await chrome.storage.local.set({ [StorageKeys.CHANNEL_SNAPSHOTS]: snapshots });
}

async function getWatchLater() {
  const result = await chrome.storage.local.get(StorageKeys.WATCH_LATER);
  return result[StorageKeys.WATCH_LATER] || [];
}

async function addToWatchLater(item) {
  const list = await getWatchLater();
  if (list.some(v => v.videoId === item.videoId)) return false;
  list.push({ ...item, addedToWatchAt: Date.now() });
  await chrome.storage.local.set({ [StorageKeys.WATCH_LATER]: list });
  return true;
}

async function removeFromWatchLater(videoIds) {
  const idSet = new Set(videoIds);
  const list = await getWatchLater();
  const filtered = list.filter(item => !idSet.has(item.videoId));
  await chrome.storage.local.set({ [StorageKeys.WATCH_LATER]: filtered });
  return videoIds.length - (list.length - filtered.length);
}

async function addScrapeLog(entry) {
  const result = await chrome.storage.local.get(StorageKeys.SCRAPE_LOG);
  const log = result[StorageKeys.SCRAPE_LOG] || [];
  log.unshift(entry);
  await chrome.storage.local.set({
    [StorageKeys.SCRAPE_LOG]: log.slice(0, 5)
  });
}

async function getScrapeLog() {
  const result = await chrome.storage.local.get(StorageKeys.SCRAPE_LOG);
  return result[StorageKeys.SCRAPE_LOG] || [];
}

if (typeof module !== 'undefined') {
  module.exports = {
    StorageKeys, DEFAULT_SETTINGS, getSettings, saveSettings,
    getQueue, addToQueue, markItems, restoreItems, clearSkipped,
    updateWatchedPercents, isWatched, parsePublishedLabel, getPublishedTime,
    getWatchLater, addToWatchLater, removeFromWatchLater,
    getSnapshots, saveSnapshot, addScrapeLog, getScrapeLog
  };
}
