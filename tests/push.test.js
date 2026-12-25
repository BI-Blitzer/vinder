const test = require('node:test');
const assert = require('node:assert/strict');
const { loadBackground } = require('./helpers/background.js');

const video = videoId => ({ videoId, title: `Title ${videoId}` });
const list = (...ids) => ids.map(video);
const remembered = { playlistId: 'PL1', playlistIds: { 'page-1': 'PL1' } };

// The background with these videos in Watch Later, and a push of all of them
function setUp(watchLater, settings = {}) {
  const loaded = loadBackground({ watchLater, settings });
  return {
    ...loaded,
    push: (videos = watchLater) => loaded.send({ action: 'PUSH_TO_PLAYLIST', videos, playlistName: 'vInder' }),
    left: () => loaded.local.data.watchLater.map(item => item.videoId),
    lastMessage: () => loaded.progress('PUSH_PROGRESS').at(-1)
  };
}

test('the first push makes a playlist, adds everything and clears Watch Later', async () => {
  const { push, youtube, local, left, chrome, lastMessage } = setUp(list('a', 'b', 'c'));
  assert.deepEqual(await push(), { saved: 3, failed: 0, errors: [] });
  assert.deepEqual(youtube.playlists, { PLnew1: ['a', 'b', 'c'] });
  assert.deepEqual(left(), []);
  assert.deepEqual([local.data.settings.playlistId, local.data.settings.playlistIds], ['PLnew1', { 'page-1': 'PLnew1' }]);
  assert.equal(chrome.openTabs.size, 0, 'its tab is closed');
  assert.equal(lastMessage().phase, 'done');
});

test('the next push uses the same playlist', async () => {
  const { push, youtube } = setUp(list('a'));
  await push();
  await push(list('b'));
  assert.deepEqual(youtube.playlists, { PLnew1: ['a', 'b'] });
});

test('videos already in the playlist are not added again, but do leave Watch Later', async () => {
  const { push, youtube, left, lastMessage } = setUp(list('a', 'b', 'c'), remembered);
  youtube.playlists.PL1 = ['c', 'a'];
  await push();
  assert.deepEqual(youtube.playlists.PL1, ['c', 'a', 'b']);
  assert.deepEqual(left(), []);
  assert.match(lastMessage().message, /^Done — 1 added to "vInder", 2 already there/);
});

test('duplicates are found on every page of a long playlist', async () => {
  const { push, youtube } = setUp(list('v0', 'v150', 'v249', 'new'), remembered);
  youtube.playlists.PL1 = Array.from({ length: 250 }, (_, i) => `v${i}`);
  await push();
  assert.equal(youtube.asked('browse').length, 3);
  assert.deepEqual(youtube.playlists.PL1.slice(250), ['new']);
});

test('a playlist that can only be read in part is still pushed to, with a warning', async () => {
  const { push, youtube, progress } = setUp(list('v0', 'new'), remembered);
  youtube.playlists.PL1 = Array.from({ length: 150 }, (_, i) => `v${i}`);
  youtube.answer = ({ path, body }) => path === 'browse' && body.continuation && youtube.reply('oops', 500);
  assert.equal((await push()).saved, 2);
  assert.deepEqual(youtube.playlists.PL1.slice(150), ['new']);
  assert.ok(progress('PUSH_PROGRESS').some(m => /Could only check 100 videos/.test(m.message)));
});

test('a playlist that keeps giving the same page does not loop forever', async () => {
  const { push, youtube } = setUp(list('new'), remembered);
  youtube.playlists.PL1 = Array.from({ length: 150 }, (_, i) => `v${i}`);
  youtube.answer = ({ path, body }) => path === 'browse' && body.continuation
    && youtube.reply({ onResponseReceivedActions: [{ items: [
      { playlistVideoRenderer: { videoId: 'v100' } },
      { continuationItemRenderer: { continuationCommand: { token: body.continuation } } }] }] });
  assert.equal((await push()).saved, 1);
  assert.equal(youtube.asked('browse').length, 2);
});

test('a playlist deleted on YouTube is replaced by a new one', async () => {
  const { push, youtube, local } = setUp(list('a', 'b'), remembered);
  await push();
  assert.deepEqual(youtube.playlists, { PLnew1: ['a', 'b'] });
  assert.equal(local.data.settings.playlistIds['page-1'], 'PLnew1');
});

test('each YouTube channel has its own playlist', async () => {
  const { push, youtube, local } = setUp(list('a'), { playlistId: 'PL1', playlistIds: { 'page-2': 'PL1' } });
  youtube.playlists.PL1 = [];
  await push();
  assert.deepEqual(youtube.playlists, { PL1: [], PLnew1: ['a'] });
  assert.deepEqual(local.data.settings.playlistIds, { 'page-2': 'PL1', 'page-1': 'PLnew1' });
});

test('the playlist from before 1.2 is kept, unless this channel cannot add to it', async () => {
  const kept = setUp(list('a'), { playlistId: 'PL1' });
  kept.youtube.playlists.PL1 = [];
  await kept.push();
  assert.deepEqual(kept.youtube.playlists, { PL1: ['a'] });
  assert.deepEqual(kept.local.data.settings.playlistIds, { 'page-1': 'PL1' });

  const refused = setUp(list('a', 'b'), { playlistId: 'PL1' });
  refused.youtube.playlists.PL1 = [];
  refused.youtube.answer = ({ path, body }) => path === 'browse/edit_playlist' && body.playlistId === 'PL1' && refused.youtube.reply({}, 403);
  await refused.push();
  assert.deepEqual(refused.youtube.playlists, { PL1: [], PLnew1: ['a', 'b'] });
});

test('a refused video stays in Watch Later and the rest go on', async () => {
  const { push, youtube, left, lastMessage } = setUp(list('a', 'bad', 'c'), remembered);
  youtube.playlists.PL1 = [];
  youtube.answer = ({ path, body }) => path === 'browse/edit_playlist' && body.actions[0].addedVideoId === 'bad'
    && youtube.reply({ status: 'STATUS_FAILED' });
  const result = await push();
  assert.deepEqual([result.saved, result.failed], [2, 1]);
  assert.match(result.errors[0], /didn't confirm it \(STATUS_FAILED\)/);
  assert.deepEqual(left(), ['bad']);
  assert.match(lastMessage().message, /1 failed and kept/);
});

test('expired sign-in is refreshed once and the video tried again', async () => {
  const { push, youtube } = setUp(list('a'), remembered);
  youtube.playlists.PL1 = [];
  let refusals = 0;
  youtube.answer = ({ path }) => path === 'browse/edit_playlist' && refusals++ === 0 && youtube.reply({}, 401);
  assert.equal((await push()).saved, 1);
  assert.deepEqual(youtube.playlists.PL1, ['a']);
});

test('nothing is cleared when the playlist cannot be made', async () => {
  const { push, youtube, left } = setUp(list('a', 'b'));
  youtube.answer = ({ path }) => path === 'playlist/create' && youtube.reply({ error: 'no' }, 500);
  assert.deepEqual(await push(), { error: 'Playlist creation failed' });
  assert.deepEqual(left(), ['a', 'b']);
});

test('a second push while one is running is refused', async () => {
  const { push } = setUp(list('a'));
  const [first, second] = await Promise.all([push(), push()]);
  assert.equal(first.saved, 1);
  assert.deepEqual(second, { error: 'Push already in progress' });
});

test('stopping part-way keeps what was not added yet', async () => {
  const { push, send, youtube, left, lastMessage, chrome } = setUp(list('a', 'b', 'c'), remembered);
  youtube.playlists.PL1 = [];
  youtube.answer = async ({ path, body }) => {
    if (path === 'browse/edit_playlist' && body.actions[0].addedVideoId === 'b') await send({ action: 'STOP_PUSH' });
  };
  await push();
  assert.equal(left().includes('c'), true);
  assert.deepEqual(youtube.playlists.PL1, ['a', 'b']);
  assert.match(lastMessage().message, /^Stopped/);
  assert.equal(chrome.openTabs.size, 0);
});

test('when YouTube makes no signed-in request in the background, the tab is shown', async () => {
  const { push, youtube, chrome, local } = setUp(list('a'));
  youtube.owner = null;
  let shown = false;
  const { update } = chrome.tabs;
  chrome.tabs.update = (id, changes) => { shown ||= changes.active; return update(id, changes); };
  assert.equal((await push()).saved, 1);
  assert.equal(shown, true);
  assert.deepEqual(local.data.settings.playlistIds, { 'Test user': 'PLnew1' });
});

test('stopping while the playlist is being read says so, not that something failed', async () => {
  const { push, send, youtube, left, lastMessage } = setUp(list('a'), remembered);
  youtube.playlists.PL1 = [];
  youtube.answer = async ({ path }) => { if (path === 'browse') await send({ action: 'STOP_PUSH' }); };
  await push();
  assert.equal(lastMessage().phase, 'done');
  assert.match(lastMessage().message, /^Stopped — 0 cleared/);
  assert.deepEqual(left(), ['a']);
});
