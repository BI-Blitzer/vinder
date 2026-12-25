// Runs background.js against a pretend YouTube, so scans and pushes can be tested whole.
const { loadScripts, createBrowser } = require('./load.js');
const { page, channelPage, guide, playlistPage } = require('./youtube-data.js');

// What YouTube holds and answers. Change the fields, or give `answer` a function
// (request) => response to take over for some requests.
function createYouTube() {
  const youtube = {
    guide: guide([]),
    channels: {},          // '/@one/videos' -> [lockup, ...]
    videoPages: {},        // videoId -> length in seconds
    history: {},           // the history page's data
    playlists: {},         // playlistId -> [videoId, ...]
    pageSize: 100,
    owner: 'page-1',       // the YouTube channel signed in to; null for none in the headers
    requests: [],          // { path, body } in order
    answer: null,
    created: 0
  };
  const reply = (body, status = 200) => ({
    ok: status >= 200 && status < 300, status, text: async () => typeof body === 'string' ? body : JSON.stringify(body)
  });
  youtube.reply = reply;

  const api = {
    guide: () => reply(youtube.guide),
    browse({ browseId, continuation }) {
      const [id, at] = continuation ? continuation.split('@') : [browseId.slice(2), 0];
      const videos = youtube.playlists[id];
      if (!videos) return reply({ alerts: [{ alertRenderer: { type: 'ERROR' } }] });
      const end = Number(at) + youtube.pageSize;
      return reply(playlistPage(id, videos.slice(at, end), { first: !continuation, next: end < videos.length ? `${id}@${end}` : null }));
    },
    'playlist/create'({ videoIds }) {
      const playlistId = `PLnew${++youtube.created}`;
      youtube.playlists[playlistId] = [...videoIds];
      return reply({ playlistId });
    },
    'browse/edit_playlist'({ playlistId, actions }) {
      if (!youtube.playlists[playlistId]) return reply({ error: 'not found' }, 404);
      youtube.playlists[playlistId].push(actions[0].addedVideoId);
      return reply({ status: 'STATUS_SUCCEEDED' });
    }
  };

  youtube.fetch = async (address, options = {}) => {
    const url = new URL(address);
    const path = url.pathname.replace('/youtubei/v1/', '');
    const request = { path, body: options.body ? JSON.parse(options.body) : null, headers: options.headers, videoId: url.searchParams.get('v') };
    youtube.requests.push(request);
    const answer = await youtube.answer?.(request);
    if (answer) return answer;
    if (api[path]) return api[path](request.body);
    if (path === '/feed/history') return reply('"LOGGED_IN":true' + page(youtube.history));
    if (path === '/watch') {
      const seconds = youtube.videoPages[request.videoId];
      return reply(seconds === undefined ? '' : `"videoDetails":{"videoId":"${request.videoId}","lengthSeconds":"${seconds}"}`);
    }
    const videos = youtube.channels[path];
    const pageType = path.split('/').pop();
    return reply(videos ? channelPage(pageType, videos) : channelPage(pageType, [], 'featured'));
  };
  youtube.asked = path => youtube.requests.filter(request => request.path === path);
  return youtube;
}

function loadBackground(data = {}, { browser = createBrowser(), youtube = createYouTube() } = {}) {
  const { chrome } = browser.globals;
  Object.assign(chrome.storage.local.data, structuredClone(data));

  // Scripts "injected" into a tab really run, against this pretend page
  const window = { ytcfg: { get: key => ({
    INNERTUBE_API_KEY: 'key', INNERTUBE_CLIENT_VERSION: '2.0', USER_DISPLAY_NAME: 'Test user'
  })[key] } };
  const document = { cookie: 'SAPISID=test', querySelector: () => null, querySelectorAll: () => [] };
  chrome.scripting.executeScript = async ({ target, func, args = [] }) => {
    await chrome.tabs.get(target.tabId);
    if (!func) return [{ result: { type: 'videos', items: [] } }]; // content-scraper.js, on an empty page
    const result = await func(...structuredClone(args));
    if (!chrome.openTabs.has(target.tabId)) throw new Error('The tab was closed.');
    return [{ result: structuredClone(result) }];
  };

  // YouTube's own page makes a signed-in request as it loads
  const lastTab = () => [...chrome.openTabs.keys()].at(-1);
  chrome.webRequest.onBeforeSendHeaders.addListener = fn => {
    if (!youtube.owner) return;
    queueMicrotask(() => fn({ tabId: lastTab(), requestHeaders: [
      { name: 'Authorization', value: 'SAPISIDHASH 1_a' }, { name: 'X-Goog-PageId', value: youtube.owner }
    ] }));
  };
  chrome.webRequest.onBeforeRequest.addListener = fn => {
    const body = { context: { client: { clientName: 'WEB', clientVersion: '2.0' } } };
    queueMicrotask(() => fn({ tabId: lastTab(), requestBody: { raw: [{ bytes: new TextEncoder().encode(JSON.stringify(body)).buffer }] } }));
  };

  const get = loadScripts(['storage.js', 'parsers.js', 'background.js'], {
    ...browser.globals, window, document, fetch: youtube.fetch, importScripts() {}
  });

  // Sends a message as the panel would; resolves with the answer
  const send = message => new Promise(resolve => {
    const answers = chrome.runtime.onMessage.emit(message, {}, resolve);
    if (!answers.includes(true)) resolve(undefined);
  });
  const progress = action => chrome.messages.filter(message => message.action === action);

  return { get, send, browser, youtube, chrome, local: chrome.storage.local, progress };
}

module.exports = { loadBackground, createYouTube };
