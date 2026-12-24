const StorageKeys = {
  CHANNEL_SNAPSHOTS: 'channelSnapshots',
  REVIEW_QUEUE: 'reviewQueue',
  PROCESSED_ITEMS: 'processedItems',
  WATCH_LATER: 'watchLater',
  SETTINGS: 'settings',
  SCRAPE_LOG: 'scrapeLog',
  TAUGHT_WORDS: 'taughtWords'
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

// YouTube only says "3 days ago", which is true on the day it's read. Work out the
// actual date once and keep it with the video as publishedAt (null if not shown,
// e.g. while live), so its age can always be checked against today.
function withPublishedAt(item) {
  if (item.publishedAt !== undefined) return item;
  const label = (item.publishedLabel || '').replace(/\s+/g, ' ').trim();
  const scheduled = label.match(/(?:Scheduled for|Premieres)\s+(.+)$/i);
  const time = scheduled ? Date.parse(scheduled[1])
    : item.addedAt ? parsePublishedLabel(label, item.addedAt) : null;
  return { ...item, publishedAt: Number.isFinite(time) ? time : null };
}

// Without a publish date, when it was found is the closest thing
function getPublishedTime(item) {
  return item.publishedAt ?? item.addedAt ?? null;
}

// "3 days ago", in the same steps YouTube uses
function formatAgo(time, now = Date.now()) {
  const minutes = Math.max(0, Math.floor((now - time) / 60000));
  const days = Math.floor(minutes / 1440);
  const [count, unit] =
    days >= 365 ? [Math.floor(days / 365), 'year'] :
    days >= 30 ? [Math.min(11, Math.floor(days / 30)), 'month'] :
    days >= 14 ? [Math.floor(days / 7), 'week'] :
    days >= 1 ? [days, 'day'] :
    minutes >= 60 ? [Math.floor(minutes / 60), 'hour'] :
    [minutes, 'minute'];
  return count === 0 ? 'just now' : `${count} ${unit}${count === 1 ? '' : 's'} ago`;
}

// A queued video's age as of now
function getPublishedText(item, now = Date.now()) {
  const label = item.publishedLabel || '';
  if (item.publishedAt) {
    return item.publishedAt > now ? label : formatAgo(item.publishedAt, now);
  }
  const foundRecently = !item.addedAt || now - item.addedAt < 86400000;
  return foundRecently ? label : `Found ${formatAgo(item.addedAt, now)}`;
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
  }).map(withPublishedAt);
}

// These writes are read-modify-write; run them one at a time so overlapping ones
// (scan + history check, two quick undos) can't overwrite each other. A browser lock, so it
// also holds between the panel and the background (swiping while a push clears videos).
function withWriteLock(fn) {
  return navigator.locks.request('vinder-storage', fn);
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

// Gives videos queued by earlier versions a stored publish date
function storePublishedDates() {
  return withWriteLock(async () => {
    const result = await chrome.storage.local.get(StorageKeys.REVIEW_QUEUE);
    const queue = result[StorageKeys.REVIEW_QUEUE] || [];
    if (queue.every(item => item.publishedAt !== undefined)) return;
    await chrome.storage.local.set({ [StorageKeys.REVIEW_QUEUE]: queue.map(withPublishedAt) });
  });
}

// Queued streams that were live or scheduled get their real date once YouTube shows it,
// and videos queued before lengths were read (or while live) get their length
function updatePublishedDates(scannedItems) {
  return withWriteLock(async () => {
    const result = await chrome.storage.local.get(StorageKeys.REVIEW_QUEUE);
    const queue = (result[StorageKeys.REVIEW_QUEUE] || []).map(withPublishedAt);
    const scannedById = new Map(scannedItems.map(item => [item.videoId, item]));
    let changed = 0;
    for (const item of queue) {
      const scanned = scannedById.get(item.videoId);
      if (scanned?.duration && scanned.duration !== item.duration) {
        item.duration = scanned.duration;
        changed++;
      }
      const unsettled = item.publishedAt === null || item.publishedAt > Date.now();
      if (!unsettled || !scanned?.publishedAt || scanned.publishedAt === item.publishedAt) continue;
      item.publishedAt = scanned.publishedAt;
      item.publishedLabel = scanned.publishedLabel;
      item.isLive = scanned.isLive;
      changed++;
    }
    if (changed > 0) {
      await chrome.storage.local.set({ [StorageKeys.REVIEW_QUEUE]: queue });
    }
    return changed;
  });
}

// Videos in the queue or Watch Later that could have a length but have none yet.
// Ones checked without success recently (removed or private videos) are left for a while.
const LENGTH_RETRY_MS = 7 * 86400000;
async function getVideosWithoutLength() {
  const data = await chrome.storage.local.get([StorageKeys.REVIEW_QUEUE, StorageKeys.WATCH_LATER]);
  const now = Date.now();
  const byId = new Map();
  for (const item of [...(data[StorageKeys.REVIEW_QUEUE] || []), ...(data[StorageKeys.WATCH_LATER] || [])]) {
    if (!item?.videoId || item.duration || item.videoId === TEST_VIDEO_ID) continue;
    if (item.lengthCheckedAt && now - item.lengthCheckedAt < LENGTH_RETRY_MS) continue;
    const dated = withPublishedAt(item);
    if (dated.publishedAt > now) continue; // scheduled, not streamed yet
    byId.set(item.videoId, dated);
  }
  return [...byId.values()];
}

// lengths: { videoId: "4:05" }; checkedIds: looked up but no length found.
// Updates the queue and Watch Later; returns how many videos got a length.
function storeLengths(lengths, checkedIds = []) {
  return withWriteLock(async () => {
    const data = await chrome.storage.local.get([StorageKeys.REVIEW_QUEUE, StorageKeys.WATCH_LATER]);
    const checked = new Set(checkedIds);
    const filled = new Set();
    const changes = {};
    for (const key of [StorageKeys.REVIEW_QUEUE, StorageKeys.WATCH_LATER]) {
      const list = data[key] || [];
      let changed = false;
      for (const item of list) {
        if (lengths[item.videoId] && item.duration !== lengths[item.videoId]) {
          item.duration = lengths[item.videoId];
          item.isLive = false; // a stream only has a length once it has ended
          delete item.lengthCheckedAt;
          filled.add(item.videoId);
          changed = true;
        } else if (checked.has(item.videoId) && !item.duration) {
          item.lengthCheckedAt = Date.now();
          changed = true;
        }
      }
      if (changed) changes[key] = list;
    }
    if (Object.keys(changes).length) await chrome.storage.local.set(changes);
    return filled.size;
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

// Channels not seen in a scan for this long are forgotten
const SNAPSHOT_MAX_AGE_MS = 60 * 86400000;
// The id the voice test puts in the queue for a moment
const TEST_VIDEO_ID = 'vinder-voice-test';

// Keeps stored data consistent and stops it growing forever. Runs after each scan, at
// startup, and from Settings. Never removes a video still waiting to be reviewed.
function reconcileData() {
  return withWriteLock(async () => {
    const data = await chrome.storage.local.get([
      StorageKeys.REVIEW_QUEUE, StorageKeys.PROCESSED_ITEMS,
      StorageKeys.CHANNEL_SNAPSHOTS, StorageKeys.WATCH_LATER
    ]);
    const queue = data[StorageKeys.REVIEW_QUEUE] || [];
    const processed = data[StorageKeys.PROCESSED_ITEMS] || {};
    const snapshots = data[StorageKeys.CHANNEL_SNAPSHOTS] || {};
    const watchLater = data[StorageKeys.WATCH_LATER] || [];
    const counts = { duplicates: 0, reviewed: 0, statuses: 0, channels: 0, watchLaterDuplicates: 0, dates: 0 };

    // Videos the undo button can still bring back must keep their data
    const undoIds = new Set();
    try {
      const { undoStack = [] } = await chrome.storage.session.get('undoStack');
      for (const entry of undoStack) {
        if (entry.videoId) undoIds.add(entry.videoId);
        for (const id of Object.keys(entry.previous || {})) undoIds.add(id);
      }
    } catch (e) {}

    // Queue: one entry per video, keeping the furthest watched; reviewed videos leave
    const byId = new Map();
    for (const item of queue) {
      if (!item?.videoId || item.videoId === TEST_VIDEO_ID) { counts.duplicates++; continue; }
      const kept = byId.get(item.videoId);
      if (kept) {
        counts.duplicates++;
        kept.watchedPercent = Math.max(kept.watchedPercent || 0, item.watchedPercent || 0);
        continue;
      }
      byId.set(item.videoId, item);
    }
    const newQueue = [];
    for (const item of byId.values()) {
      const status = processed[item.videoId];
      if ((status === 'watched' || status === 'ignored') && !undoIds.has(item.videoId)) {
        counts.reviewed++;
        continue;
      }
      const dated = withPublishedAt(item);
      if (dated !== item) counts.dates++;
      newQueue.push(dated);
    }

    // Channels that haven't shown up in a scan for a long time
    const now = Date.now();
    for (const [channelId, snapshot] of Object.entries(snapshots)) {
      if (!snapshot?.lastRun || now - snapshot.lastRun > SNAPSHOT_MAX_AGE_MS) {
        delete snapshots[channelId];
        counts.channels++;
      }
    }

    // Watch later: one entry per video
    const watchIds = new Set();
    const newWatchLater = watchLater.filter(item => {
      if (!item?.videoId || item.videoId === TEST_VIDEO_ID || watchIds.has(item.videoId)) {
        counts.watchLaterDuplicates++;
        return false;
      }
      watchIds.add(item.videoId);
      return true;
    });

    // A status is only needed while its video can still turn up: in the queue, in watch
    // later, on a channel page from the last scan, or in the undo history
    const neededIds = new Set([...undoIds, ...watchIds, ...newQueue.map(item => item.videoId)]);
    for (const snapshot of Object.values(snapshots)) {
      for (const id of snapshot.lastVideoIds || []) neededIds.add(id);
    }
    for (const id of Object.keys(processed)) {
      if (!neededIds.has(id)) {
        delete processed[id];
        counts.statuses++;
      }
    }

    const changes = {};
    if (counts.duplicates || counts.reviewed || counts.dates) changes[StorageKeys.REVIEW_QUEUE] = newQueue;
    if (counts.statuses) changes[StorageKeys.PROCESSED_ITEMS] = processed;
    if (counts.channels) changes[StorageKeys.CHANNEL_SNAPSHOTS] = snapshots;
    if (counts.watchLaterDuplicates) changes[StorageKeys.WATCH_LATER] = newWatchLater;
    if (Object.keys(changes).length) await chrome.storage.local.set(changes);

    let bytes = null;
    try { bytes = await chrome.storage.local.getBytesInUse(null); } catch (e) {}
    return { ...counts, queued: newQueue.length, kept: Object.keys(processed).length, bytes };
  });
}

async function getSnapshots() {
  const result = await chrome.storage.local.get(StorageKeys.CHANNEL_SNAPSHOTS);
  return result[StorageKeys.CHANNEL_SNAPSHOTS] || {};
}

function saveSnapshot(channelId, videoIds) {
  return withWriteLock(async () => {
    const snapshots = await getSnapshots();
    snapshots[channelId] = {
      lastVideoIds: videoIds,
      lastRun: Date.now()
    };
    await chrome.storage.local.set({ [StorageKeys.CHANNEL_SNAPSHOTS]: snapshots });
  });
}

async function getWatchLater() {
  const result = await chrome.storage.local.get(StorageKeys.WATCH_LATER);
  return result[StorageKeys.WATCH_LATER] || [];
}

function addToWatchLater(item) {
  return withWriteLock(async () => {
    const list = await getWatchLater();
    if (list.some(v => v.videoId === item.videoId)) return false;
    list.push({ ...item, addedToWatchAt: Date.now() });
    await chrome.storage.local.set({ [StorageKeys.WATCH_LATER]: list });
    return true;
  });
}

function removeFromWatchLater(videoIds) {
  return withWriteLock(async () => {
    const idSet = new Set(videoIds);
    const list = await getWatchLater();
    const filtered = list.filter(item => !idSet.has(item.videoId));
    await chrome.storage.local.set({ [StorageKeys.WATCH_LATER]: filtered });
  });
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
    getQueue, addToQueue, markItems, restoreItems, reconcileData,
    updateWatchedPercents, getVideosWithoutLength, storeLengths, isWatched, parsePublishedLabel, getPublishedTime, getPublishedText,
    withPublishedAt, storePublishedDates, updatePublishedDates,
    getWatchLater, addToWatchLater, removeFromWatchLater,
    getSnapshots, saveSnapshot, addScrapeLog, getScrapeLog
  };
}
