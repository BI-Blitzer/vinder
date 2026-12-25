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
  playlistId: null,      // the playlist used last
  playlistIds: {},       // the playlist to keep adding to, per YouTube channel
  accountIndex: 0,
  accountNames: null,
  confirmedAccountName: null,
  hideWatched: false,
  mutedChannels: {},     // channelId -> name; their videos aren't scanned or shown
  favouriteChannels: {}, // channelId -> name; their videos come first
  sortOrder: 'found'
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

// changes: the settings to change, or a function that works them out from the current ones.
// Never call this from inside another withWriteLock: it would wait for itself.
function updateSettings(changes) {
  return withWriteLock(async () => {
    const settings = await getSettings();
    Object.assign(settings, typeof changes === 'function' ? changes(settings) : changes);
    await chrome.storage.local.set({ [StorageKeys.SETTINGS]: settings });
    return settings;
  });
}

function getChannelPreference(settings, channelId) {
  if (settings.mutedChannels[channelId]) return 'muted';
  if (settings.favouriteChannels[channelId]) return 'favourite';
  return null;
}

// preference: 'muted', 'favourite' or null. Returns what it was, so it can be undone.
async function setChannelPreference({ channelId, channelName }, preference) {
  let previous = null;
  await updateSettings(settings => {
    previous = getChannelPreference(settings, channelId);
    const mutedChannels = { ...settings.mutedChannels };
    const favouriteChannels = { ...settings.favouriteChannels };
    delete mutedChannels[channelId];
    delete favouriteChannels[channelId];
    if (preference === 'muted') mutedChannels[channelId] = channelName || channelId;
    if (preference === 'favourite') favouriteChannels[channelId] = channelName || channelId;
    return { mutedChannels, favouriteChannels };
  });
  return previous;
}

// "1:02:47" -> 3767, null without a length
function durationSeconds(duration) {
  return duration ? duration.split(':').reduce((total, part) => total * 60 + Number(part), 0) : null;
}

// What each order compares. Videos without a value go last either way round.
const SORT_ORDERS = {
  newest: { value: getPublishedTime, descending: true },
  oldest: { value: getPublishedTime },
  channel: { value: item => item.channelName || null },
  shortest: { value: item => durationSeconds(item.duration) },
  longest: { value: item => durationSeconds(item.duration), descending: true },
  live: { value: item => item.isLive ? 0 : item.type === 'stream' ? 1 : 2 }
};

// Favourite channels first, then the chosen order; otherwise as found
function sortQueue(items, settings) {
  const order = SORT_ORDERS[settings.sortOrder];
  const rows = items.map(item => ({
    item,
    favourite: !!settings.favouriteChannels[item.channelId],
    value: order ? order.value(item) : null
  }));
  rows.sort((a, b) => {
    if (a.favourite !== b.favourite) return a.favourite ? -1 : 1;
    if (a.value === b.value) return 0;
    if (a.value === null) return 1;
    if (b.value === null) return -1;
    const compared = typeof a.value === 'string' ? a.value.localeCompare(b.value) : a.value - b.value;
    return order.descending ? -compared : compared;
  });
  return rows.map(row => row.item);
}

async function getQueue() {
  const [queueResult, processedResult, settings] = await Promise.all([
    chrome.storage.local.get(StorageKeys.REVIEW_QUEUE),
    chrome.storage.local.get(StorageKeys.PROCESSED_ITEMS),
    getSettings()
  ]);
  const queue = queueResult[StorageKeys.REVIEW_QUEUE] || [];
  const processed = processedResult[StorageKeys.PROCESSED_ITEMS] || {};
  const waiting = queue.filter(item => {
    const status = processed[item.videoId];
    if (settings.hideWatched && isWatched(item)) return false;
    if (settings.mutedChannels[item.channelId]) return false;
    return status !== 'watched' && status !== 'ignored';
  }).map(withPublishedAt);
  return sortQueue(waiting, settings);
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
    // Adding each id as it's kept: a scan can list the same video twice
    const newItems = items.filter(item => !existingIds.has(item.videoId) && existingIds.add(item.videoId));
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

// Queued streams are marked live while they are, and get their real date once YouTube shows it,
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
      if (scanned && !!scanned.isLive !== !!item.isLive) {
        item.isLive = !!scanned.isLive;
        changed++;
      }
      const unsettled = item.publishedAt === null || item.publishedAt > Date.now();
      if (!unsettled || !scanned?.publishedAt || scanned.publishedAt === item.publishedAt) continue;
      item.publishedAt = scanned.publishedAt;
      item.publishedLabel = scanned.publishedLabel;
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

// Forgets the videos seen so far, so the next scan finds them again. Reviewed ones and those
// still queued stay noted: the tidy-up drops a mark once nothing refers to its video.
function resetSnapshots() {
  return withWriteLock(async () => {
    const data = await chrome.storage.local.get([StorageKeys.PROCESSED_ITEMS, StorageKeys.REVIEW_QUEUE]);
    const keep = new Set((data[StorageKeys.REVIEW_QUEUE] || []).map(item => item.videoId));
    for (const [id, status] of Object.entries(data[StorageKeys.PROCESSED_ITEMS] || {})) {
      if (status === 'watched' || status === 'ignored') keep.add(id);
    }
    const snapshots = await getSnapshots();
    for (const snapshot of Object.values(snapshots)) {
      snapshot.lastVideoIds = (snapshot.lastVideoIds || []).filter(id => keep.has(id));
    }
    await chrome.storage.local.set({ [StorageKeys.CHANNEL_SNAPSHOTS]: snapshots, [StorageKeys.SCRAPE_LOG]: [] });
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

// --- Backup ---

const BACKUP_FORMAT = 1;
// Settings that make sense on another computer. The YouTube account and its playlists stay out.
const BACKUP_SETTINGS = ['maxAgeDays', 'playlistName', 'hideWatched', 'mutedChannels', 'favouriteChannels', 'sortOrder'];

async function createBackup() {
  const data = await chrome.storage.local.get([
    StorageKeys.REVIEW_QUEUE, StorageKeys.PROCESSED_ITEMS,
    StorageKeys.WATCH_LATER, StorageKeys.CHANNEL_SNAPSHOTS
  ]);
  const settings = await getSettings();
  return {
    app: 'vInder',
    format: BACKUP_FORMAT,
    savedAt: Date.now(),
    reviewQueue: data[StorageKeys.REVIEW_QUEUE] || [],
    processedItems: data[StorageKeys.PROCESSED_ITEMS] || {},
    watchLater: data[StorageKeys.WATCH_LATER] || [],
    channelSnapshots: data[StorageKeys.CHANNEL_SNAPSHOTS] || {},
    settings: Object.fromEntries(BACKUP_SETTINGS.map(key => [key, settings[key]]))
  };
}

// Checks a backup file and keeps only what vInder itself would have stored, since a file
// can hold anything. Throws an Error with a message for the user.
function readBackup(text) {
  let file;
  try { file = JSON.parse(text); } catch (e) { throw new Error("This file isn't a vInder backup."); }
  if (file?.app !== 'vInder' || !Array.isArray(file.reviewQueue)) throw new Error("This file isn't a vInder backup.");
  if (!(file.format <= BACKUP_FORMAT)) throw new Error('This backup was made by a newer version of vInder. Update vInder first.');

  const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
  const string = value => typeof value === 'string' ? value.slice(0, 1000) : '';
  const isVideoId = value => typeof value === 'string' && /^[\w-]{1,30}$/.test(value);

  const readItem = raw => {
    if (!isObject(raw) || !isVideoId(raw.videoId)) return null;
    const item = {
      videoId: raw.videoId,
      title: string(raw.title) || 'Untitled',
      thumbnail: /^https:\/\//.test(raw.thumbnail) ? string(raw.thumbnail) : '',
      publishedLabel: string(raw.publishedLabel),
      url: 'https://www.youtube.com/watch?v=' + raw.videoId,
      type: raw.type === 'stream' ? 'stream' : 'video',
      isLive: raw.isLive === true,
      watchedPercent: Number.isFinite(raw.watchedPercent) ? Math.min(100, Math.max(0, raw.watchedPercent)) : 0,
      duration: /^\d{1,3}(:\d{2}){1,2}$/.test(raw.duration) ? string(raw.duration) : '', // a list can pass too
      channelName: string(raw.channelName),
      channelId: string(raw.channelId)
    };
    for (const key of ['addedAt', 'publishedAt', 'lengthCheckedAt', 'addedToWatchAt']) {
      if (Number.isFinite(raw[key])) item[key] = raw[key];
    }
    if (raw.publishedAt === null) item.publishedAt = null;
    return item;
  };
  const readItems = list => {
    const byId = new Map();
    for (const item of (Array.isArray(list) ? list : []).map(readItem)) {
      if (item && !byId.has(item.videoId)) byId.set(item.videoId, item);
    }
    return [...byId.values()];
  };
  const readObject = (value, readEntry) => Object.fromEntries(
    Object.entries(isObject(value) ? value : {}).map(readEntry).filter(Boolean));
  const readChannels = value => readObject(value, ([id, name]) => [id, string(name) || id]);

  const saved = isObject(file.settings) ? file.settings : {};
  const settings = {
    mutedChannels: readChannels(saved.mutedChannels),
    favouriteChannels: readChannels(saved.favouriteChannels),
    sortOrder: Object.hasOwn(SORT_ORDERS, saved.sortOrder) ? saved.sortOrder : DEFAULT_SETTINGS.sortOrder,
    hideWatched: saved.hideWatched === true
  };
  if ([1, 3, 5, 7, 14].includes(saved.maxAgeDays)) settings.maxAgeDays = saved.maxAgeDays;
  if (string(saved.playlistName).trim()) settings.playlistName = string(saved.playlistName).trim();

  return {
    savedAt: Number.isFinite(file.savedAt) ? file.savedAt : null,
    settings,
    data: {
      [StorageKeys.REVIEW_QUEUE]: readItems(file.reviewQueue),
      [StorageKeys.WATCH_LATER]: readItems(file.watchLater),
      [StorageKeys.PROCESSED_ITEMS]: readObject(file.processedItems, ([id, status]) =>
        isVideoId(id) && ['watched', 'ignored', 'skipped'].includes(status) && [id, status]),
      [StorageKeys.CHANNEL_SNAPSHOTS]: readObject(file.channelSnapshots, ([id, snapshot]) =>
        Array.isArray(snapshot?.lastVideoIds) && Number.isFinite(snapshot.lastRun)
        && [id, { lastVideoIds: snapshot.lastVideoIds.filter(isVideoId), lastRun: snapshot.lastRun }])
    }
  };
}

// Replaces what's stored with a backup from readBackup
function restoreBackup(backup) {
  return withWriteLock(async () => {
    const settings = await getSettings();
    const renamed = backup.settings.playlistName && backup.settings.playlistName !== settings.playlistName;
    Object.assign(settings, backup.settings, renamed ? { playlistId: null, playlistIds: {} } : {});
    await chrome.storage.local.set({ ...backup.data, [StorageKeys.SETTINGS]: settings });
  });
}

if (typeof module !== 'undefined') {
  module.exports = {
    StorageKeys, DEFAULT_SETTINGS, getSettings, updateSettings,
    getChannelPreference, setChannelPreference, sortQueue, createBackup, readBackup, restoreBackup,
    getQueue, addToQueue, markItems, restoreItems, reconcileData,
    updateWatchedPercents, getVideosWithoutLength, storeLengths, isWatched, parsePublishedLabel, getPublishedTime, getPublishedText,
    withPublishedAt, storePublishedDates, updatePublishedDates,
    getWatchLater, addToWatchLater, removeFromWatchLater,
    getSnapshots, saveSnapshot, resetSnapshots, addScrapeLog, getScrapeLog
  };
}
