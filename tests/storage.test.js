const test = require('node:test');
const assert = require('node:assert/strict');
const { loadStorage } = require('./helpers/load.js');

const DAY = 86400000;
const video = (videoId, more = {}) => ({ videoId, title: videoId, channelId: '@one', channelName: 'One', ...more });
const ids = items => items.map(item => item.videoId);

// Storage with some data already in it
function withData(data = {}) {
  const loaded = loadStorage();
  Object.assign(loaded.local.data, structuredClone(data));
  return loaded;
}

// --- Dates ---

test('relative ages become dates, in long and short form', () => {
  const parse = label => loadStorage().get('parsePublishedLabel')(label, 1000 * DAY) / DAY;
  assert.equal(parse('3 days ago'), 997);
  assert.equal(parse('2K views 7d ago'), 993);
  assert.equal(parse('10K1mo ago'), 970);
  assert.equal(parse('12 hours ago'), 999.5);
  assert.equal(parse('1 year ago'), 635);
  assert.equal(loadStorage().get('parsePublishedLabel')('75 watching'), null);
  assert.equal(loadStorage().get('parsePublishedLabel')(''), null);
});

test('a video gets its publish date once and keeps it', () => {
  const withPublishedAt = loadStorage().get('withPublishedAt');
  assert.equal(withPublishedAt(video('a', { publishedLabel: '2 days ago', addedAt: 10 * DAY })).publishedAt, 8 * DAY);
  assert.equal(withPublishedAt(video('a', { publishedLabel: '2 days ago', addedAt: 10 * DAY, publishedAt: 5 })).publishedAt, 5);
  assert.equal(withPublishedAt(video('a', { publishedLabel: 'Scheduled for 2027-01-15T08:00:00.000Z' })).publishedAt, Date.UTC(2027, 0, 15, 8));
  assert.equal(withPublishedAt(video('a', { publishedLabel: '' })).publishedAt, null);
});

test('ages are worked out from today', () => {
  const getPublishedText = loadStorage().get('getPublishedText');
  const now = 1000 * DAY;
  const age = days => getPublishedText({ publishedAt: now - days * DAY }, now);
  assert.deepEqual([0, 1 / 24, 1, 13, 14, 29, 30, 364, 365, 800].map(age),
    ['just now', '1 hour ago', '1 day ago', '13 days ago', '2 weeks ago', '4 weeks ago', '1 month ago', '11 months ago', '1 year ago', '2 years ago']);
  assert.equal(getPublishedText({ publishedAt: now + DAY, publishedLabel: 'Scheduled for tomorrow' }, now), 'Scheduled for tomorrow');
  assert.equal(getPublishedText({ publishedAt: null, addedAt: now - 3 * DAY }, now), 'Found 3 days ago');
});

// --- Queue order, favourites and mute ---

test('every sort order, with videos missing the value last', () => {
  const { get } = loadStorage();
  const items = [
    video('b', { channelName: 'beta', publishedAt: 200, duration: '1:00:00', type: 'stream' }),
    video('a', { channelName: 'Alpha', publishedAt: 300, duration: '0:59', type: 'video' }),
    video('x', { channelName: '', duration: '', type: 'video' }),
    video('c', { channelName: 'gamma', publishedAt: 100, duration: '10:00', type: 'stream', isLive: true })
  ];
  const order = sortOrder => ids(get('sortQueue')(items, { ...get('DEFAULT_SETTINGS'), sortOrder })).join('');
  assert.equal(order('found'), 'baxc');
  assert.equal(order('newest'), 'abcx');
  assert.equal(order('oldest'), 'cbax');
  assert.equal(order('channel'), 'abcx');
  assert.equal(order('shortest'), 'acbx');
  assert.equal(order('longest'), 'bcax');
  assert.equal(order('live'), 'cbax');
  assert.equal(order('no such order'), 'baxc');
});

test('favourite channels come first, each part in the chosen order', () => {
  const { get } = loadStorage();
  const items = [video('a', { publishedAt: 4 }), video('b', { channelId: '@fav', publishedAt: 1 }),
    video('c', { publishedAt: 5 }), video('d', { channelId: '@fav', publishedAt: 2 })];
  const settings = { ...get('DEFAULT_SETTINGS'), favouriteChannels: { '@fav': 'Fav' } };
  assert.deepEqual(ids(get('sortQueue')(items, settings)), ['b', 'd', 'a', 'c']);
  assert.deepEqual(ids(get('sortQueue')(items, { ...settings, sortOrder: 'newest' })), ['d', 'b', 'c', 'a']);
});

test('the queue leaves out reviewed, muted and (if asked) watched videos, but keeps skipped ones', async () => {
  const { get } = withData({
    reviewQueue: [video('ignored'), video('watched'), video('skipped'), video('muted', { channelId: '@muted' }), video('seen', { watchedPercent: 90 }), video('new')],
    processedItems: { ignored: 'ignored', watched: 'watched', skipped: 'skipped' },
    settings: { mutedChannels: { '@muted': 'Muted' } }
  });
  assert.deepEqual(ids(await get('getQueue')()), ['skipped', 'seen', 'new']);
  await get('updateSettings')({ hideWatched: true });
  assert.deepEqual(ids(await get('getQueue')()), ['skipped', 'new']);
});

test('a channel is favourite or muted, never both, and the change can be undone', async () => {
  const { get } = withData();
  const channel = { channelId: '@one', channelName: 'One' };
  const setPreference = get('setChannelPreference');
  assert.equal(await setPreference(channel, 'favourite'), null);
  assert.equal(await setPreference(channel, 'muted'), 'favourite');
  let settings = await get('getSettings')();
  assert.deepEqual([settings.mutedChannels, settings.favouriteChannels], [{ '@one': 'One' }, {}]);

  assert.equal(await setPreference(channel, 'favourite'), 'muted');
  await setPreference(channel, null);
  settings = await get('getSettings')();
  assert.deepEqual([settings.mutedChannels, settings.favouriteChannels], [{}, {}]);
  assert.deepEqual(get('DEFAULT_SETTINGS').mutedChannels, {});
});

// --- Queue, review marks and Watch Later ---

test('videos already queued are not added again', async () => {
  const { get, local } = withData({ reviewQueue: [video('a')] });
  assert.equal(await get('addToQueue')([video('a'), video('b')]), 1);
  assert.deepEqual(ids(local.data.reviewQueue), ['a', 'b']);
});

test('a video listed twice in one go is added once', async () => {
  const { get, local } = withData();
  assert.equal(await get('addToQueue')([video('a'), video('a'), video('b')]), 2);
  assert.deepEqual(ids(local.data.reviewQueue), ['a', 'b']);
});

test('marks can be undone, back to what they were', async () => {
  const { get, local } = withData({ processedItems: { a: 'skipped' } });
  const previous = await get('markItems')(['a', 'b'], 'ignored');
  assert.deepEqual(local.data.processedItems, { a: 'ignored', b: 'ignored' });
  await get('restoreItems')(previous);
  assert.deepEqual(local.data.processedItems, { a: 'skipped' });
});

test('changes made at the same time do not overwrite each other', async () => {
  const { get, local } = withData();
  await Promise.all([
    get('addToQueue')([video('a')]), get('addToQueue')([video('b')]),
    get('updateSettings')({ hideWatched: true }), get('updateSettings')({ maxAgeDays: 7 }),
    get('addToWatchLater')(video('w')), get('addToWatchLater')(video('w'))
  ]);
  assert.deepEqual(ids(local.data.reviewQueue), ['a', 'b']);
  assert.deepEqual([local.data.settings.hideWatched, local.data.settings.maxAgeDays], [true, 7]);
  assert.deepEqual(ids(local.data.watchLater), ['w']);
});

test('a failed write does not block the ones after it', async () => {
  const { get, local } = withData();
  local.refuse = () => true;
  await assert.rejects(get('addToQueue')([video('a')]), /quota/);
  local.refuse = null;
  assert.equal(await get('addToQueue')([video('a')]), 1);
});

test('watched progress only goes up', async () => {
  const { get, local } = withData({ reviewQueue: [video('a', { watchedPercent: 50 }), video('b')] });
  assert.equal(await get('updateWatchedPercents')({ a: 20, b: 30, other: 90 }), 1);
  assert.deepEqual(local.data.reviewQueue.map(item => item.watchedPercent), [50, 30]);
});

test('a stream gets its real date and length once it has ended', async () => {
  const { get, local } = withData({ reviewQueue: [
    video('live', { publishedAt: null, isLive: true }), video('dated', { publishedAt: 5 })
  ] });
  await get('updatePublishedDates')([
    video('live', { publishedAt: 99, publishedLabel: '1 hour ago', isLive: false, duration: '2:00:00' }),
    video('dated', { publishedAt: 77 })
  ]);
  const [live, dated] = local.data.reviewQueue;
  assert.deepEqual([live.publishedAt, live.isLive, live.duration, dated.publishedAt], [99, false, '2:00:00', 5]);
});

test('a scheduled stream is marked live once it starts, and no longer once it has ended', async () => {
  const start = Date.now() - 3600000;
  const { get, local } = withData({ reviewQueue: [video('s', { publishedAt: start, isLive: false })] });
  await get('updatePublishedDates')([video('s', { publishedAt: null, publishedLabel: '', isLive: true })]);
  assert.deepEqual([local.data.reviewQueue[0].isLive, local.data.reviewQueue[0].publishedAt], [true, start]);
  await get('updatePublishedDates')([video('s', { publishedAt: start + 60000, isLive: false, duration: '50:00' })]);
  assert.equal(local.data.reviewQueue[0].isLive, false);
});

test('videos without a length: found once, not while scheduled or lately checked', async () => {
  const now = Date.now();
  const { get, local } = withData({
    reviewQueue: [video('a'), video('has', { duration: '1:00' }), video('later', { publishedAt: now + DAY }),
      video('checked', { lengthCheckedAt: now - DAY }), video('old-check', { lengthCheckedAt: now - 8 * DAY })],
    watchLater: [video('a'), video('b')]
  });
  assert.deepEqual(ids(await get('getVideosWithoutLength')()), ['a', 'old-check', 'b']);
  assert.equal(await get('storeLengths')({ a: '3:00' }, ['b']), 1);
  assert.equal(local.data.reviewQueue[0].duration, '3:00');
  assert.equal(local.data.watchLater[0].duration, '3:00');
  assert.ok(local.data.watchLater[1].lengthCheckedAt >= now);
});

test('only the last five scans are logged', async () => {
  const { get } = withData();
  for (let i = 1; i <= 7; i++) await get('addScrapeLog')({ timestamp: i });
  assert.deepEqual((await get('getScrapeLog')()).map(entry => entry.timestamp), [7, 6, 5, 4, 3]);
});

// --- Tidying up and older data ---

test('tidying removes duplicates, reviewed videos and stale records, and dates old entries', async () => {
  const now = Date.now();
  const { get, local } = withData({
    reviewQueue: [video('dup', { watchedPercent: 10 }), video('dup', { watchedPercent: 60 }), video('done'), video('old', { publishedLabel: '1 day ago', addedAt: now }), null],
    processedItems: { done: 'ignored', gone: 'ignored', recent: 'ignored', dup: 'skipped' },
    channelSnapshots: { '@now': { lastVideoIds: ['recent', 'done'], lastRun: now }, '@old': { lastVideoIds: ['gone'], lastRun: now - 61 * DAY } },
    watchLater: [video('w'), video('w')]
  });
  const counts = await get('reconcileData')();
  assert.deepEqual(ids(local.data.reviewQueue), ['dup', 'old']);
  assert.equal(local.data.reviewQueue[0].watchedPercent, 60);
  assert.equal(local.data.reviewQueue[1].publishedAt, now - DAY);
  assert.deepEqual(local.data.processedItems, { done: 'ignored', recent: 'ignored', dup: 'skipped' });
  assert.deepEqual(Object.keys(local.data.channelSnapshots), ['@now']);
  assert.deepEqual(ids(local.data.watchLater), ['w']);
  assert.deepEqual([counts.duplicates, counts.reviewed, counts.statuses, counts.channels, counts.watchLaterDuplicates], [2, 1, 1, 1, 1]);

  local.writes = 0;
  await get('reconcileData')();
  assert.equal(local.writes, 0, 'nothing left to change');
});

test('tidying keeps videos the undo button can bring back', async () => {
  const { get, local, chrome } = withData({ reviewQueue: [video('a'), video('b')], processedItems: { a: 'ignored', b: 'ignored' } });
  chrome.storage.session.data.undoStack = [{ action: 'cleared', videoId: 'a', previous: { a: null, b: null } }];
  await get('reconcileData')();
  assert.deepEqual(ids(local.data.reviewQueue), ['a', 'b']);
});

test('a queue from before publish dates gets them', async () => {
  const { get, local } = withData({ reviewQueue: [video('a', { publishedLabel: '3 days ago', addedAt: 10 * DAY })] });
  await get('storePublishedDates')();
  assert.equal(local.data.reviewQueue[0].publishedAt, 7 * DAY);
});

test('settings from an older version get the newer defaults', async () => {
  const { get } = withData({ settings: { maxAgeDays: 7, playlistId: 'PLold' } });
  const settings = await get('getSettings')();
  assert.deepEqual([settings.maxAgeDays, settings.playlistId, settings.playlistIds, settings.sortOrder, settings.mutedChannels],
    [7, 'PLold', {}, 'found', {}]);
});

// --- Backup and restore ---

const fullItem = (videoId, more = {}) => ({
  videoId, title: 'T', thumbnail: 'https://i.example/t.jpg', publishedLabel: '1 day ago',
  url: 'https://www.youtube.com/watch?v=' + videoId, type: 'video', isLive: false, watchedPercent: 5,
  duration: '4:05', channelName: 'One', channelId: '@one', addedAt: 100, publishedAt: 50, ...more
});

test('a backup restores the same data on another computer, without account or playlist', async () => {
  const data = {
    reviewQueue: [fullItem('aaaaaaaaaaa'), fullItem('bbbbbbbbbbb', { type: 'stream', isLive: true, publishedAt: null, duration: '' })],
    watchLater: [fullItem('ccccccccccc', { addedToWatchAt: 200 })],
    processedItems: { ccccccccccc: 'watched', ddddddddddd: 'ignored', bbbbbbbbbbb: 'skipped' },
    channelSnapshots: { '@one': { lastVideoIds: ['aaaaaaaaaaa'], lastRun: 300 } }
  };
  const from = withData({ ...data, settings: {
    maxAgeDays: 14, playlistName: 'Later', hideWatched: true, sortOrder: 'newest',
    mutedChannels: { '@m': 'M' }, favouriteChannels: { '@f': 'F' },
    playlistId: 'PLsecret', playlistIds: { someone: 'PLsecret' }, confirmedAccountName: 'Someone', accountIndex: 2
  } });
  const text = JSON.stringify(await from.get('createBackup')());
  assert.doesNotMatch(text, /PLsecret|Someone|someone/);

  const to = withData({ reviewQueue: [video('zzzzzzzzzzz')], settings: { playlistName: 'Mine', playlistId: 'PLmine', playlistIds: { me: 'PLmine' }, confirmedAccountName: 'Me' } });
  await to.get('restoreBackup')(to.get('readBackup')(text));
  const { settings, ...rest } = to.local.data;
  assert.deepEqual(rest, data);
  assert.deepEqual([settings.maxAgeDays, settings.playlistName, settings.hideWatched, settings.sortOrder, settings.mutedChannels, settings.favouriteChannels],
    [14, 'Later', true, 'newest', { '@m': 'M' }, { '@f': 'F' }]);
  assert.deepEqual([settings.confirmedAccountName, settings.playlistId, settings.playlistIds], ['Me', null, {}]);
});

test('restoring with the same playlist name keeps the playlist', async () => {
  const { get, local } = withData({ settings: { playlistName: 'Same', playlistId: 'PL1', playlistIds: { me: 'PL1' } } });
  await get('restoreBackup')(get('readBackup')(JSON.stringify(await get('createBackup')())));
  assert.deepEqual([local.data.settings.playlistId, local.data.settings.playlistIds], ['PL1', { me: 'PL1' }]);
});

test('files that are not backups are refused', () => {
  const readBackup = loadStorage().get('readBackup');
  for (const text of ['', 'hello', 'null', '[]', '{}', '{"app":"vInder"}', '{"app":"other","format":1,"reviewQueue":[]}']) {
    assert.throws(() => readBackup(text), /isn't a vInder backup/, text);
  }
  assert.throws(() => readBackup('{"app":"vInder","format":2,"reviewQueue":[]}'), /newer version/);
});

test('a backup with damaged or hostile contents is cleaned', () => {
  const readBackup = loadStorage().get('readBackup');
  const { data, settings, savedAt } = readBackup(JSON.stringify({
    app: 'vInder', format: 1, savedAt: 'yesterday',
    reviewQueue: [null, 5, 'x', [], {}, { videoId: '<img>' }, { videoId: 'aaaaaaaaaaa', thumbnail: 'javascript:1', url: 'https://evil.example', watchedPercent: 900, title: 7, extra: 1 }, { videoId: 'aaaaaaaaaaa', title: 'again' }],
    watchLater: 'nope',
    processedItems: { aaaaaaaaaaa: 'ignored', bbbbbbbbbbb: 'hacked', '<b>': 'ignored' },
    channelSnapshots: { a: null, b: { lastVideoIds: 'x', lastRun: 1 }, c: { lastVideoIds: ['aaaaaaaaaaa', 5, '<b>'], lastRun: 1 } },
    settings: { maxAgeDays: 9999, sortOrder: 'constructor', hideWatched: 'yes', playlistName: '   ', mutedChannels: { '@a': 5 }, favouriteChannels: [1] }
  }));
  assert.equal(savedAt, null);
  assert.deepEqual(data.reviewQueue, [{
    videoId: 'aaaaaaaaaaa', title: 'Untitled', thumbnail: '', publishedLabel: '', url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
    type: 'video', isLive: false, watchedPercent: 100, duration: '', channelName: '', channelId: ''
  }]);
  assert.deepEqual(data.watchLater, []);
  assert.deepEqual(data.processedItems, { aaaaaaaaaaa: 'ignored' });
  assert.deepEqual(data.channelSnapshots, { c: { lastVideoIds: ['aaaaaaaaaaa'], lastRun: 1 } });
  assert.deepEqual(settings, { mutedChannels: { '@a': '@a' }, favouriteChannels: {}, sortOrder: 'found', hideWatched: false });
});

test('a queue from a damaged backup can still be sorted and shown', async () => {
  const { get } = withData();
  const damaged = { videoId: 'aaaaaaaaaaa', duration: ['4:05'], thumbnail: ['https://i.example/t.jpg'], title: {}, publishedLabel: 5, channelName: null, addedAt: '1' };
  await get('restoreBackup')(get('readBackup')(JSON.stringify({
    app: 'vInder', format: 1, reviewQueue: [damaged, fullItem('bbbbbbbbbbb')], settings: { sortOrder: 'longest' }
  })));
  const queue = await get('getQueue')();
  assert.deepEqual(ids(queue), ['bbbbbbbbbbb', 'aaaaaaaaaaa']);
  assert.equal(queue[1].duration, '');
  assert.equal(get('getPublishedText')(queue[1]), '');
});
