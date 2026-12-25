const test = require('node:test');
const assert = require('node:assert/strict');
const { settle } = require('./helpers/chrome.js');
const { loadBackground } = require('./helpers/background.js');
const { guide, guideEntry, lockup, NOTHING_NEW } = require('./helpers/youtube-data.js');

const ids = items => (items || []).map(item => item.videoId);

// A background whose YouTube has these channels: { one: ['videoId', ...] }
function setUp(channels, data = {}) {
  const loaded = loadBackground(data);
  const { youtube, local, send, progress } = loaded;
  youtube.guide = guide(Object.keys(channels).map(name => guideEntry(name)));
  for (const [name, videos] of Object.entries(channels)) {
    youtube.channels[`/@${name}/videos`] = videos.map(video => typeof video === 'string' ? lockup(video) : video);
  }
  return {
    ...loaded,
    scan: () => send({ action: 'RUN_NOW' }),
    queued: () => ids(local.data.reviewQueue),
    lastMessage: () => progress('SCRAPE_PROGRESS').at(-1)
  };
}

test('a scan queues new videos with their channel, date and length', async () => {
  const { scan, local, chrome, lastMessage } = setUp({ one: ['a'], two: ['b'] });
  assert.deepEqual(await scan(), { success: true });
  assert.deepEqual(ids(local.data.reviewQueue).sort(), ['a', 'b']);
  const a = local.data.reviewQueue.find(item => item.videoId === 'a');
  assert.deepEqual([a.channelId, a.channelName, a.duration], ['@one', 'Channel one', '4:05']);
  assert.ok(Math.abs(Date.now() - 2 * 86400000 - a.publishedAt) < 60000);
  assert.match(lastMessage().message, /^Done — 2 new videos from 2 channels/);
  assert.equal(chrome.openTabs.size, 0);
  assert.equal(local.data.scrapeLog[0].newItemsFound, 2);
});

test('a second scan only finds what is new since', async () => {
  const { scan, queued, youtube, lastMessage } = setUp({ one: ['a'] });
  await scan();
  youtube.channels['/@one/videos'].unshift(lockup('b'));
  await scan();
  assert.deepEqual(queued(), ['a', 'b']);
  assert.match(lastMessage().message, /1 new video /);
});

test('channels without new videos and muted channels are not read; favourites are read first', async () => {
  const { scan, youtube, queued } = setUp({ one: ['a'], two: ['b'], fav: ['f'], muted: ['m'], quiet: ['q'] },
    { settings: { favouriteChannels: { '@fav': 'Fav' }, mutedChannels: { '@muted': 'Muted' } } });
  youtube.guide = guide([...['one', 'two', 'fav', 'muted'].map(name => guideEntry(name)), guideEntry('quiet', { style: NOTHING_NEW })]);
  await scan();
  assert.equal(queued()[0], 'f');
  assert.deepEqual(queued().sort(), ['a', 'b', 'f']);
  assert.equal(youtube.asked('/@muted/videos').length + youtube.asked('/@quiet/videos').length, 0);
});

test('old and reviewed videos are left out', async () => {
  const { scan, queued } = setUp({ one: ['new', 'done', lockup('old', { meta: ['1K views', '3 weeks ago'] })] },
    { processedItems: { done: 'ignored' } });
  await scan();
  assert.deepEqual(queued(), ['new']);
});

test('an ignored video stays gone in later scans', async () => {
  const { scan, get, queued } = setUp({ one: ['a', 'b'] });
  await scan();
  await get('markItems')(['a'], 'ignored');
  await scan();
  await scan();
  assert.deepEqual(queued(), ['b']);
});

test('watched progress comes from channel pages and from history', async () => {
  const { scan, youtube, local } = setUp({ one: [lockup('a', { percent: 95 }), 'b'] });
  youtube.history = { items: [{ lockupViewModel: { contentId: 'b', overlay: { thumbnailOverlayProgressBarViewModel: { startPercent: 40 } } } }] };
  await scan();
  assert.deepEqual(local.data.reviewQueue.map(item => [item.videoId, item.watchedPercent]), [['a', 95], ['b', 40]]);
});

test('a history page that cannot be read does not stop the scan', async () => {
  const { scan, youtube, queued, local } = setUp({ one: ['a'] });
  youtube.answer = ({ path }) => path === '/feed/history' && youtube.reply('Before you continue');
  await scan();
  assert.deepEqual(queued(), ['a']);
  assert.match(local.data.scrapeLog[0].errors[0], /not signed in/);
});

test('one channel failing does not stop the others', async () => {
  const { scan, youtube, get, queued } = setUp({ one: ['a'], two: ['b'] });
  youtube.answer = ({ path }) => path.startsWith('/@one/') && youtube.reply('', 500);
  await scan();
  assert.deepEqual(queued(), ['b']);
  assert.equal(get('scrapeInProgress'), false);
});

test('missing lengths are looked up on the channel page, then the video page', async () => {
  const { send, youtube, local } = setUp({ one: ['a'] }, {
    reviewQueue: [{ videoId: 'a', channelId: '@one' }, { videoId: 'b', channelId: '@one' }],
    watchLater: [{ videoId: 'removed', channelId: '@one' }]
  });
  youtube.videoPages.b = 61;
  const result = await send({ action: 'TIDY_DATA' });
  assert.deepEqual(result.lengths, { filled: 2, left: 0 });
  assert.deepEqual(local.data.reviewQueue.map(item => item.duration), ['4:05', '1:01']);
  assert.ok(local.data.watchLater[0].lengthCheckedAt);
});

test('lengths found so far are kept when the browser stops the background part-way', async () => {
  const waiting = Array.from({ length: 12 }, (_, i) => ({ videoId: `v${i}` }));
  const { get, youtube, local } = setUp({ one: ['a'], two: ['b'] },
    { reviewQueue: [{ videoId: 'a', channelId: '@one' }], watchLater: waiting });
  for (const { videoId } of waiting) youtube.videoPages[videoId] = 61;
  // The last page never comes, as if the background had been stopped there
  youtube.answer = ({ videoId }) => videoId === 'v11' && new Promise(() => {});
  get('fillInLengths')();
  await settle(500);
  assert.equal(youtube.asked('/watch').length, 12);
  assert.equal(local.data.reviewQueue[0].duration, '4:05');
  assert.ok(local.data.watchLater.filter(item => item.duration).length >= 10);
});

test('lengths saved at the same moment are all counted', async () => {
  const { send } = setUp({ one: ['a'], two: ['b'], three: ['c'] },
    { watchLater: [{ videoId: 'a', channelId: '@one' }, { videoId: 'b', channelId: '@two' }, { videoId: 'c', channelId: '@three' }] });
  assert.deepEqual((await send({ action: 'TIDY_DATA' })).lengths, { filled: 3, left: 0 });
});

test('confirming an account uses the one picked', async () => {
  const accounts = [{ index: 0, name: 'First' }, { index: 1, name: 'Second' }];
  const { send, local } = setUp({}, { settings: { accountNames: accounts } });
  assert.deepEqual(await send({ action: 'CONFIRM_ACCOUNT', selectedIndex: 1 }), { name: 'Second', authuser: 1 });
  assert.equal(local.data.settings.confirmedAccountName, 'Second');
});

test('an ignored video stays gone after a scan is stopped part-way', async () => {
  const { scan, send, get, queued, youtube } = setUp({ one: ['a', 'b'] });
  await scan();
  await get('markItems')(['a'], 'ignored');
  youtube.answer = async ({ path }) => { if (path === '/@one/videos') await send({ action: 'STOP_SCAN' }); };
  await scan();
  youtube.answer = null;
  await scan();
  assert.deepEqual(queued(), ['b']);
});

test('an ignored video stays gone after its page could not be read', async () => {
  const { scan, get, queued, youtube } = setUp({ one: ['a', 'b'] });
  await scan();
  await get('markItems')(['a'], 'ignored');
  youtube.answer = ({ path }) => path === '/@one/videos' && youtube.reply('', 500);
  await scan();
  youtube.answer = null;
  await scan();
  assert.deepEqual(queued(), ['b']);
});

test('new videos that could not be saved are found again by the next scan', async () => {
  const { scan, queued, local } = setUp({ one: ['a'] });
  local.refuse = changes => 'reviewQueue' in changes;
  await scan();
  assert.deepEqual(queued(), []);
  local.refuse = null;
  await scan();
  assert.deepEqual(queued(), ['a']);
});

test('raising the max video age finds the older videos', async () => {
  const { scan, get, queued } = setUp({ one: ['a', lockup('older', { meta: ['1K views', '10 days ago'] })] });
  await scan();
  assert.deepEqual(queued(), ['a']);
  await get('updateSettings')({ maxAgeDays: 14 });
  await scan();
  assert.deepEqual(queued(), ['a', 'older']);
});

test('a video on both of a channel\'s pages is queued and counted once', async () => {
  const { scan, queued, youtube, lastMessage, chrome, local } = setUp({ one: ['a'] });
  youtube.channels['/@one/streams'] = [lockup('a')];
  let queuedDuringScan;
  const { sendMessage } = chrome.runtime;
  chrome.runtime.sendMessage = (message) => {
    if (message.action === 'QUEUE_UPDATED') queuedDuringScan ??= ids(local.data.reviewQueue);
    return sendMessage(message);
  };
  await scan();
  assert.deepEqual(queuedDuringScan, ['a']);
  assert.deepEqual(queued(), ['a']);
  assert.match(lastMessage().message, /1 new video /);
});

test('storage is still tidied after a scan, or an update, when it is too full to save to', async () => {
  const data = { reviewQueue: [{ videoId: 'done', channelId: '@x' }], processedItems: { done: 'ignored' } };
  const full = changes => 'scrapeLog' in changes || changes.reviewQueue?.length > 0;

  const scanned = setUp({ one: ['a'] }, data);
  scanned.local.refuse = full;
  assert.deepEqual(await scanned.scan(), { success: true });
  assert.deepEqual(scanned.queued(), []);

  const updated = setUp({}, data);
  updated.local.refuse = full;
  await Promise.all(updated.chrome.runtime.onInstalled.emit());
  assert.deepEqual(updated.queued(), []);
});

test('scanning with the panel closed leaves no errors behind', async () => {
  const { scan, chrome } = setUp({ one: ['a'] });
  const unhandled = [];
  // Chrome's answer when nothing is listening. Notes the ones nobody deals with.
  chrome.runtime.sendMessage = ({ action }) => {
    const answer = Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'));
    const { catch: handle } = answer;
    unhandled.push(action);
    answer.catch = function (fn) { unhandled.pop(); return handle.call(this, fn); };
    handle.call(answer, () => {});
    return answer;
  };
  await scan();
  assert.deepEqual(unhandled, []);
});

test('stopping while subscriptions are being read says so, not that something failed', async () => {
  const { scan, send, youtube, lastMessage, local } = setUp({ one: ['a'] });
  youtube.answer = async ({ path }) => { if (path === 'guide') await send({ action: 'STOP_SCAN' }); };
  await scan();
  assert.deepEqual([lastMessage().phase, lastMessage().message], ['done', 'Stopped — 0 videos from 0 channels']);
  assert.deepEqual(local.data.scrapeLog[0].errors, []);
});

test('a Detect that finds nothing keeps the accounts found before', async () => {
  const accountNames = [{ index: 0, name: 'First' }, { index: 1, name: 'Second' }];
  const { send, local } = setUp({}, { settings: { accountNames, accountIndex: 1, confirmedAccountName: 'Second' } });
  assert.deepEqual(await send({ action: 'DETECT_ACCOUNTS' }), { accounts: [] });
  const { settings } = local.data;
  assert.deepEqual([settings.accountNames, settings.accountIndex, settings.confirmedAccountName], [accountNames, 1, 'Second']);
});

test('an ignored video stays gone after a page whose videos could not be recognised', async () => {
  const unknown = ['a', 'b'].map(contentId => ({ someNewViewModel: { contentId } }));
  // Alone, and next to a page that could be read
  for (const streams of [[], [lockup('s')]]) {
    const { scan, get, queued, youtube } = setUp({ one: ['a', 'b'] });
    youtube.channels['/@one/streams'] = streams;
    await scan();
    await get('markItems')(['a'], 'ignored');
    youtube.channels['/@one/videos'] = unknown;
    await scan();
    youtube.channels['/@one/videos'] = [lockup('a'), lockup('b')];
    await scan();
    assert.equal(queued().includes('a'), false);
  }
});

test('an ignored video stays gone when YouTube shows another page instead', async () => {
  const { scan, get, queued, youtube } = setUp({ one: ['a', 'b'] });
  await scan();
  await get('markItems')(['a'], 'ignored');
  delete youtube.channels['/@one/videos']; // the home page comes instead, as for a missing tab
  await scan();
  youtube.channels['/@one/videos'] = [lockup('a'), lockup('b')];
  await scan();
  assert.deepEqual(queued(), ['b']);
});

test('videos gone from a channel are still forgotten when it has no Live tab', async () => {
  const { scan, youtube, local } = setUp({ one: ['a', 'b'] });
  await scan();
  youtube.channels['/@one/videos'] = [lockup('b')];
  await scan();
  assert.deepEqual(local.data.channelSnapshots['@one'].lastVideoIds, ['b']);
});

test('an ignored video older than the max age stays gone when the age is raised', async () => {
  // Queued, but not noted as known: as after Reset Snapshots
  const old = { videoId: 'old', channelId: '@one', addedAt: Date.now(), publishedAt: Date.now() - 8 * 86400000 };
  const { scan, get, queued } = setUp({ one: ['a', lockup('old', { meta: ['1K views', '8 days ago'] })] }, { reviewQueue: [old] });
  await scan();
  await get('markItems')(['old'], 'ignored');
  await get('reconcileData')();
  await get('updateSettings')({ maxAgeDays: 14 });
  await scan();
  assert.deepEqual(queued(), ['a']);
});

test('Reset Snapshots finds unreviewed videos again, but not reviewed ones', async () => {
  const { scan, get, queued, local } = setUp({ one: ['ignored', 'lost', 'waiting'] });
  await scan();
  await get('markItems')(['ignored'], 'ignored');
  await get('reconcileData')();
  local.data.reviewQueue = local.data.reviewQueue.filter(item => item.videoId !== 'lost');
  await get('resetSnapshots')();
  // Reviewed between the reset and the next scan
  await get('markItems')(['waiting'], 'ignored');
  await get('reconcileData')();
  await scan();
  assert.deepEqual(queued(), ['lost']);
});
