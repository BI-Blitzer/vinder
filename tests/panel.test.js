const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPanel } = require('./helpers/panel.js');
const { loadBackground } = require('./helpers/background.js');

const video = (videoId, channel = 'one', more = {}) =>
  ({ videoId, title: `Title ${videoId}`, channelId: `@${channel}`, channelName: channel, publishedAt: null, addedAt: 1, ...more });
const three = [video('a'), video('b', 'two'), video('c')];

test('keys watch, ignore and skip, and undo takes them back in order', async () => {
  const { key, waiting, local } = await loadPanel({ data: { reviewQueue: three } });
  await key('w');
  await key('ArrowLeft');
  await key('s');
  assert.deepEqual(waiting(), []);
  assert.deepEqual(local.data.processedItems, { a: 'watched', b: 'ignored', c: 'skipped' });
  assert.deepEqual(local.data.watchLater.map(item => item.videoId), ['a']);

  await key('z');
  assert.deepEqual(waiting(), ['c']);
  await key('z');
  await key('z');
  assert.deepEqual(waiting(), ['a', 'b', 'c']);
  assert.deepEqual([local.data.processedItems, local.data.watchLater], [{}, []]);
});

test('undo still works after the panel was closed', async () => {
  const first = await loadPanel({ data: { reviewQueue: three } });
  await first.key('x');
  const second = await loadPanel({ browser: first.browser });
  assert.deepEqual(second.waiting(), ['b', 'c']);
  await second.key('z');
  assert.deepEqual(second.waiting(), ['a', 'b', 'c']);
});

test('favouriting a channel moves its other videos up next', async () => {
  const { key, waiting, local, $ } = await loadPanel({ data: { reviewQueue: three } });
  await key('f');
  assert.deepEqual(waiting(), ['a', 'c', 'b']);
  assert.deepEqual(local.data.settings.favouriteChannels, { '@one': 'one' });
  assert.equal($('btnFavourite').attributes['aria-pressed'], true);
  await key('f');
  assert.deepEqual(local.data.settings.favouriteChannels, {});
});

test('muting hides the channel, and undo brings it back as it was', async () => {
  const { key, waiting, local, $ } = await loadPanel({ data: { reviewQueue: three, settings: { favouriteChannels: { '@one': 'one' } } } });
  await key('m');
  assert.deepEqual(waiting(), ['b']);
  assert.deepEqual([local.data.settings.mutedChannels, local.data.settings.favouriteChannels], [{ '@one': 'one' }, {}]);
  assert.equal($('undoBarText').textContent, 'Muted one (2 videos)');
  await key('z');
  assert.deepEqual(waiting().sort(), ['a', 'b', 'c']);
  assert.deepEqual([local.data.settings.mutedChannels, local.data.settings.favouriteChannels], [{}, { '@one': 'one' }]);
});

test('clearing a channel is one step to undo', async () => {
  const { key, waiting, $ } = await loadPanel({ data: { reviewQueue: three } });
  await key('X', { shiftKey: true });
  assert.deepEqual(waiting(), ['b']);
  assert.equal($('undoBarText').textContent, 'Cleared 2 videos');
  await key('z');
  assert.deepEqual(waiting(), ['a', 'b', 'c']);
});

test('what each clear option would remove', async () => {
  const now = Date.now();
  const { get } = await loadPanel({ data: { reviewQueue: [
    video('seen', 'one', { addedAt: now, watchedPercent: 95 }),
    video('old', 'two', { addedAt: now, publishedAt: now - 9 * 86400000 }),
    video('live', 'one', { addedAt: now, isLive: true })
  ] } });
  get('(clearAgeDays = 5)');
  const targets = kind => get('getClearTargets')(kind).map(item => item.videoId);
  assert.deepEqual(targets('watched'), ['seen']);
  assert.deepEqual(targets('old'), ['old']);
  assert.deepEqual(targets('channel'), ['seen', 'live']);
  assert.deepEqual(targets('streams'), ['live']);
  assert.equal(targets('all').length, 3);
});

test('new videos and a new order never hide the current card or bring back a passed one', async () => {
  const { get, key, waiting, local, receive, settle } = await loadPanel({ data: { reviewQueue: three } });
  await key('s');
  local.data.reviewQueue.unshift(video('new', 'three', { addedAt: 9 }));
  receive({ action: 'QUEUE_UPDATED' });
  await settle();
  assert.deepEqual(waiting(), ['b', 'new', 'c']);
  await get('updateSettings')({ sortOrder: 'newest' });
  await get('refreshQueue')();
  assert.equal(waiting()[0], 'b');
  assert.equal(waiting().includes('a'), false);
});

test('titles are shown as text, not as markup', async () => {
  const { key, $ } = await loadPanel({ data: { reviewQueue: [video('a', 'one', { title: '<img src=x onerror=alert(1)>' })] } });
  await key('l');
  assert.doesNotMatch($('queueListRows').innerHTML, /<img src=x/);
  assert.match($('queueListRows').innerHTML, /&lt;img src=x/);
});

test('restoring asks first, then replaces everything and forgets the old undo', async () => {
  const { get, $, waiting, chrome, settle } = await loadPanel({ data: { reviewQueue: three }, undoStack: [{ action: 'ignored', videoId: 'a', previous: { a: null } }] });
  const backup = { ...await get('createBackup')(), reviewQueue: [video('from-backup')] };
  $('restoreFile').files = [{ text: async () => JSON.stringify(backup) }];
  await $('restoreFile').dispatch('change');
  assert.match($('backupStatus').textContent, /1 in the queue, 0 in Watch Later/);
  assert.deepEqual(waiting(), ['a', 'b', 'c']);
  await $('btnRestoreConfirm').click();
  await settle();
  assert.equal($('backupStatus').textContent, 'Restored.');
  assert.deepEqual(waiting(), ['from-backup']);
  assert.deepEqual(chrome.storage.session.data.undoStack, []);
});

test('Detect and Confirm say when they found nothing', async () => {
  const { $, chrome, browser } = await loadPanel();
  browser.timers.pause(); // before the text goes back to normal
  chrome.runtime.sendMessage = async ({ action }) => action === 'DETECT_ACCOUNTS' ? { accounts: [] } : { name: null };
  await $('btnDetectAccounts').click();
  assert.equal($('btnDetectAccounts').textContent, 'None found');
  await $('btnConfirmAccount').click();
  assert.equal($('btnConfirmAccount').textContent, 'Not found');
  assert.equal($('btnConfirmAccount').disabled, false);

  chrome.runtime.sendMessage = async () => { throw new Error('gone'); };
  await $('btnDetectAccounts').click();
  await $('btnConfirmAccount').click();
  assert.deepEqual([$('btnDetectAccounts').textContent, $('btnConfirmAccount').textContent], ['Error', 'Error']);
});

test('when a scan ends its button is ready at once, and an earlier scan ending does not touch a new one', async () => {
  const { $, chrome, browser, receive, settle } = await loadPanel();
  const button = $('btnRunNow');
  browser.timers.pause(); // the moments after the scan, while its result is still showing
  await button.click();
  assert.equal(button.textContent, 'Stop');
  receive({ action: 'SCRAPE_PROGRESS', phase: 'done', message: 'Done' });
  assert.equal(button.textContent, 'Scan', 'pressing Stop here would start another scan');

  await button.click();
  receive({ action: 'SCRAPE_PROGRESS', phase: 'starting', message: 'Checking' });
  browser.timers.resume();
  await settle();
  assert.equal(button.textContent, 'Stop');
  assert.equal($('progressPanel').classList.contains('visible'), true);
  assert.deepEqual(chrome.messages.map(message => message.action), ['RUN_NOW', 'RUN_NOW']);
});

test('when a push ends its button is ready at once, and an earlier push ending does not touch a new one', async () => {
  const { $, chrome, browser, receive, settle } = await loadPanel({ data: { watchLater: three } });
  const button = $('btnPushPlaylist');
  chrome.runtime.sendMessage = () => new Promise(() => {}); // still pushing
  browser.timers.pause();
  button.click();
  await settle();
  assert.equal(button.textContent, 'Stop');
  receive({ action: 'PUSH_PROGRESS', phase: 'done', message: 'Done' });
  assert.equal(button.textContent, '▶ YouTube', 'pressing Stop here would push again');

  button.click();
  await settle();
  receive({ action: 'PUSH_PROGRESS', phase: 'starting', message: 'Connecting' });
  browser.timers.resume();
  await settle();
  assert.equal(button.textContent, 'Stop');
  assert.equal($('progressPanel').classList.contains('visible'), true);
});

test('a scan the background never finished does not leave the button stuck', async () => {
  const { $, chrome, settle } = await loadPanel();
  // Chrome's answer when the background is stopped or reloaded part-way
  chrome.runtime.sendMessage = async () => { throw new Error('A listener indicated an asynchronous response, but the message channel closed'); };
  $('btnRunNow').click().catch(() => {});
  await settle();
  assert.equal($('btnRunNow').textContent, 'Scan');
  assert.match($('progressStatus').textContent, /message channel closed/);

  chrome.runtime.sendMessage = async () => ({ success: false });
  await $('btnRunNow').click();
  await settle();
  assert.equal($('btnRunNow').textContent, 'Scan');
});

test('a panel opened during a scan or push offers Stop', async () => {
  const { $, chrome, browser, receive } = await loadPanel({ data: { watchLater: three } });
  receive({ action: 'SCRAPE_PROGRESS', phase: 'scraping', message: 'Scanning one' });
  receive({ action: 'PUSH_PROGRESS', phase: 'pushing', message: 'Adding a' });
  assert.equal($('btnRunNow').textContent, 'Stop');
  assert.equal($('btnPushPlaylist').textContent, 'Stop');
  const { sendMessage } = chrome.runtime;
  chrome.runtime.sendMessage = async (message) => { await sendMessage(message); return { inProgress: true }; };
  browser.timers.pause(); // before it asks again whether they have stopped
  await $('btnRunNow').click();
  await $('btnPushPlaylist').click();
  assert.deepEqual(chrome.messages.map(message => message.action), ['STOP_SCAN', 'STOP_PUSH']);

  receive({ action: 'SCRAPE_PROGRESS', phase: 'scraping', message: 'Scanning two' });
  assert.deepEqual([$('btnRunNow').textContent, $('btnRunNow').disabled], ['Stopping...', true]);
  receive({ action: 'SCRAPE_PROGRESS', phase: 'done', message: 'Stopped' });
  receive({ action: 'PUSH_PROGRESS', phase: 'done', message: 'Stopped' });
  assert.deepEqual([$('btnRunNow').textContent, $('btnRunNow').disabled], ['Scan', false]);
  assert.deepEqual([$('btnPushPlaylist').textContent, $('btnPushPlaylist').disabled], ['▶ YouTube', false]);
});

// A panel opened during a scan or push, whose background was stopped by Chrome: it starts
// again when asked something, but knows nothing of the scan or push, so no "done" comes
for (const [what, action, id, label] of [
  ['scan', 'SCRAPE_PROGRESS', 'btnRunNow', 'Scan'],
  ['push', 'PUSH_PROGRESS', 'btnPushPlaylist', '▶ YouTube']
]) {
  test(`Stop frees the button when the background no longer knows of the ${what}`, async () => {
    const { $, receive, settle } = await loadPanel({ background: loadBackground() });
    receive({ action, phase: 'working', message: 'Busy' });
    assert.equal($(id).textContent, 'Stop');
    await $(id).click();
    await settle();
    assert.deepEqual([$(id).textContent, $(id).disabled], [label, false]);
  });

  test(`Stop frees the button when the background goes away while stopping a ${what}`, async () => {
    const { $, chrome, receive, settle } = await loadPanel();
    let asked = 0;
    chrome.runtime.sendMessage = async () => {
      if (++asked > 3) throw new Error('Could not establish connection');
      return { inProgress: true };
    };
    receive({ action, phase: 'working', message: 'Busy' });
    await $(id).click();
    await settle(100);
    assert.equal(asked, 4);
    assert.deepEqual([$(id).textContent, $(id).disabled], [label, false]);
  });
}

// Pressing the button again in the instant the result shows
for (const [what, action, id, label] of [
  ['scan', 'SCRAPE_PROGRESS', 'btnRunNow', 'Scan'],
  ['push', 'PUSH_PROGRESS', 'btnPushPlaylist', '▶ YouTube']
]) {
  test(`a ${what} started the moment the last one ends runs, and its button does not stick`, async () => {
    const background = loadBackground({ watchLater: [video('bad')] });
    const { $, chrome, receive, settle } = await loadPanel({ data: { watchLater: three }, background });
    // The first one fails, so there is something left to do again
    background.youtube.answer = ({ path }) => path !== '/feed/history' && background.youtube.reply('', 500);
    let ended = 0;
    background.chrome.runtime.sendMessage = async (message) => {
      receive(message);
      if (message.action === action && ['done', 'error'].includes(message.phase) && ++ended === 1) $(id).click();
    };
    await $(id).click();
    await settle(3000);
    assert.equal(ended, 2);
    assert.deepEqual([$(id).textContent, $(id).disabled], [label, false]);
  });
}

test('Reset Snapshots keeps what was reviewed known, and empties the scan log', async () => {
  const { $, local } = await loadPanel({ data: {
    processedItems: { a: 'ignored' }, scrapeLog: [{ timestamp: 1, errors: [] }],
    channelSnapshots: { '@one': { lastVideoIds: ['a', 'b'], lastRun: 5 } }
  } });
  await $('btnClearSnapshots').click();
  assert.deepEqual(local.data.channelSnapshots, { '@one': { lastVideoIds: ['a'], lastRun: 5 } });
  assert.deepEqual(local.data.scrapeLog, []);
});

// Chrome refuses to save once storage is full
const full = key => changes => key in changes;

test('a swipe that could not be saved says so and brings the card back', async () => {
  const { key, waiting, local, $ } = await loadPanel({ data: { reviewQueue: three } });
  local.refuse = full('processedItems');
  await key('w');
  assert.deepEqual(waiting(), ['a', 'b', 'c']);
  assert.match($('saveError').textContent, /^Not saved: storage is full/);
  assert.equal($('saveError').classList.contains('hidden'), false);
  assert.deepEqual(local.data.watchLater, [], 'not left in Watch Later either');

  local.refuse = null;
  await key('x');
  assert.deepEqual(waiting(), ['b', 'c']);
  assert.equal($('saveError').classList.contains('hidden'), true);
  await key('z');
  assert.deepEqual(waiting(), ['a', 'b', 'c']);
});

test('of several quick swipes, only the ones that were not saved come back', async () => {
  const { get, waiting, local, settle, $ } = await loadPanel({ data: { reviewQueue: [...three, video('d')] } });
  let writes = 0;
  local.refuse = changes => 'processedItems' in changes && ++writes !== 2; // only the second is saved
  for (let i = 0; i < 3; i++) get('handleAction')('ignored');
  await settle(100);
  assert.deepEqual(waiting(), ['a', 'c', 'd']);
  assert.equal($('saveError').classList.contains('hidden'), false);
});

test('a clear, mute, favourite or undo that could not be saved says so and changes nothing', async () => {
  const { key, waiting, local, get, $ } = await loadPanel({ data: { reviewQueue: three } });
  const failed = () => {
    const shown = !$('saveError').classList.contains('hidden');
    $('saveError').classList.add('hidden');
    return shown;
  };
  local.refuse = () => true;
  for (const press of [['X', { shiftKey: true }], ['m'], ['f']]) {
    await key(...press);
    assert.deepEqual([failed(), waiting()], [true, ['a', 'b', 'c']], press[0]);
  }
  assert.deepEqual(get('favourites'), {});

  local.refuse = null;
  await key('x');
  local.refuse = () => true;
  await key('z');
  assert.deepEqual([failed(), waiting()], [true, ['b', 'c']]);
  local.refuse = null;
  await key('z');
  assert.deepEqual(waiting(), ['a', 'b', 'c']);
});
