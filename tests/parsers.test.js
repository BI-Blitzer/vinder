const test = require('node:test');
const assert = require('node:assert/strict');
const parsers = require('../parsers.js');
const { page, badge, lockup, channelPage, guide, guideEntry, NOTHING_NEW, playlistPage } = require('./helpers/youtube-data.js');

const only = (video, pageType = 'videos') => parsers.parseChannelPage(channelPage(pageType, [video]), pageType).items[0];

test('page data is read, and anything else gives null', () => {
  assert.deepEqual(parsers.extractInitialData(page({ a: { b: 1 } })), { a: { b: 1 } });
  assert.equal(parsers.extractInitialData('<html>Before you continue</html>'), null);
  assert.equal(parsers.extractInitialData('<script>var ytInitialData = {broken};</script>'), null);
  assert.equal(parsers.extractInitialData(''), null);
  assert.equal(parsers.extractInitialData(undefined), null);
});

test('a video in the newer layout', () => {
  assert.deepEqual(only(lockup('aaaaaaaaaaa', { title: 'Hello', percent: 41.6 })), {
    videoId: 'aaaaaaaaaaa',
    title: 'Hello',
    thumbnail: 'https://i.example/big.jpg',
    publishedLabel: '2 days ago',
    url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
    type: 'video',
    isLive: false,
    watchedPercent: 42,
    duration: '4:05'
  });
});

test('live, streamed and scheduled videos in the newer layout', () => {
  const live = only(lockup('aaaaaaaaaaa', { meta: ['75 watching'], badges: [badge('LIVE', 'THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE')] }), 'streams');
  assert.deepEqual([live.isLive, live.type, live.duration, live.publishedLabel], [true, 'stream', '', '']);

  const streamed = only(lockup('aaaaaaaaaaa', { meta: ['2K views', 'Streamed 3 weeks ago'] }));
  assert.deepEqual([streamed.isLive, streamed.type, streamed.publishedLabel], [false, 'stream', '3 weeks ago']);

  const waiting = only(lockup('aaaaaaaaaaa', { meta: ['12 waiting', 'Scheduled for 12/21/26, 7:30 AM'], badges: [badge('Upcoming')] }), 'streams');
  assert.deepEqual([waiting.isLive, waiting.type, waiting.duration, waiting.publishedLabel],
    [false, 'stream', '', 'Scheduled for 12/21/26, 7:30 AM']);
});

test('a video in the older layout', () => {
  const item = only({ videoRenderer: {
    videoId: 'bbbbbbbbbbb',
    title: { runs: [{ text: 'Old ' }, { text: 'style' }] },
    publishedTimeText: { simpleText: 'Streamed 5 hours ago' },
    lengthText: { simpleText: '1:02:47' },
    thumbnail: { thumbnails: [{ url: 'https://i.example/t.jpg' }] },
    thumbnailOverlays: [{ thumbnailOverlayResumePlaybackRenderer: { percentDurationWatched: 90 } }]
  } });
  assert.deepEqual([item.title, item.type, item.publishedLabel, item.duration, item.watchedPercent],
    ['Old style', 'stream', '5 hours ago', '1:02:47', 90]);
});

test('an upcoming video in the older layout gets its start time', () => {
  const item = only({ videoRenderer: { videoId: 'bbbbbbbbbbb', upcomingEventData: { startTime: '1800000000' } } });
  assert.equal(item.publishedLabel, 'Scheduled for 2027-01-15T08:00:00.000Z');
});

test('a channel page lists each video once and leaves out playlists', () => {
  const playlist = lockup('PLxxxxxxxxx');
  playlist.lockupViewModel.contentType = 'LOCKUP_CONTENT_TYPE_PLAYLIST';
  const { items, trusted } = parsers.parseChannelPage(
    channelPage('videos', [lockup('aaaaaaaaaaa'), playlist, lockup('aaaaaaaaaaa'), lockup('bbbbbbbbbbb')]), 'videos');
  assert.equal(trusted, true);
  assert.deepEqual(items.map(item => item.videoId), ['aaaaaaaaaaa', 'bbbbbbbbbbb']);
});

test('a channel without the tab asked for has no videos; an unreadable page is not trusted', () => {
  const noStreams = parsers.parseChannelPage(channelPage('streams', [lockup('aaaaaaaaaaa')], 'featured'), 'streams');
  assert.deepEqual(noStreams, { items: [], trusted: true, missingTab: true });
  assert.deepEqual(parsers.parseChannelPage('<html>Before you continue</html>', 'videos'), { items: [], trusted: false });
  assert.deepEqual(parsers.parseChannelPage(page({ contents: {} }), 'videos'), { items: [], trusted: false });
});

test('lengths', () => {
  assert.equal(parsers.formatLength(245), '4:05');
  assert.equal(parsers.formatLength(3767), '1:02:47');
  assert.equal(parsers.formatLength(59.6), '1:00');
  assert.equal(parsers.durationText(' 12:34 '), '12:34');
  assert.equal(parsers.durationText('LIVE'), '');
  assert.equal(parsers.durationText(undefined), '');
});

test('a length from the video page: none while live, null for another or a removed video', () => {
  const html = (id, seconds) => `{"videoDetails":{"videoId":"${id}","title":"x","lengthSeconds":"${seconds}"}}`;
  assert.equal(parsers.parseVideoLength(html('aaaaaaaaaaa', 61), 'aaaaaaaaaaa'), '1:01');
  assert.equal(parsers.parseVideoLength(html('aaaaaaaaaaa', 0), 'aaaaaaaaaaa'), '');
  assert.equal(parsers.parseVideoLength(html('bbbbbbbbbbb', 61), 'aaaaaaaaaaa'), null);
  assert.equal(parsers.parseVideoLength('', 'aaaaaaaaaaa'), null);
});

test('the guide gives subscribed channels that are new or live, "Show more" included', () => {
  const result = parsers.parseGuide(guide(
    [guideEntry('new'), guideEntry('quiet', { style: NOTHING_NEW }), guideEntry('new')],
    [guideEntry('live', { style: NOTHING_NEW, live: true }), guideEntry('all', { browseId: 'FEchannels' })]
  ));
  assert.deepEqual(result.channels, [
    { channelName: 'Channel new', channelUrl: 'https://www.youtube.com/@new', channelId: '@new', isLiveChannel: false },
    { channelName: 'Channel live', channelUrl: 'https://www.youtube.com/@live', channelId: '@live', isLiveChannel: true }
  ]);
  assert.deepEqual([result.totalEntries, result.liveCount, result.readable], [3, 1, true]);
});

test('a guide that does not say what is new is not believed', () => {
  assert.equal(parsers.parseGuide(guide([guideEntry('a'), guideEntry('b', { style: null })])).readable, false);
  assert.equal(parsers.parseGuide({}).readable, false);
  assert.equal(parsers.parseGuide(null).readable, false);
});

test('a playlist page gives its own videos and the next page, not the suggestions', () => {
  const first = parsers.parsePlaylist(playlistPage('PL1', ['aaaaaaaaaaa', 'bbbbbbbbbbb'], { next: 'page2', suggestions: ['zzzzzzzzzzz'] }), 'PL1');
  assert.deepEqual([[...first.videoIds], first.next, first.missing], [['aaaaaaaaaaa', 'bbbbbbbbbbb'], 'page2', false]);

  const last = parsers.parsePlaylist(playlistPage('PL1', ['ccccccccccc'], { first: false }), 'PL1');
  assert.deepEqual([[...last.videoIds], last.next], [['ccccccccccc'], null]);
});

test('a playlist in the older layout', () => {
  const { videoIds, next } = parsers.parsePlaylist({ contents: { playlistVideoListRenderer: { contents: [
    { playlistVideoRenderer: { videoId: 'aaaaaaaaaaa' } },
    { continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: 'more' } } } }
  ] } } }, 'PL1');
  assert.deepEqual([[...videoIds], next], [['aaaaaaaaaaa'], 'more']);
});

test('a deleted playlist is missing; a warning on one that is there does not count', () => {
  const alerts = [{ alertRenderer: { type: 'ERROR' } }];
  assert.equal(parsers.parsePlaylist({ alerts }, 'PL1').missing, true);
  assert.equal(parsers.parsePlaylist({ alerts, contents: {} }, 'PL1').missing, false);
  assert.equal(parsers.parsePlaylist({ alerts: [{ alertRenderer: { type: 'INFO' } }] }, 'PL1').missing, false);
});
