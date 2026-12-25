importScripts('storage.js', 'parsers.js');

// Open the side panel when the user clicks the toolbar icon
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

const CONSECUTIVE_STALE_THRESHOLD = 7;
let scrapeInProgress = false;
let scrapeAborted = false;
let userTabId = null;
let activeScrapeTabs = []; // tabs opened by a scan or the diagnostics
let pushTabs = [];         // the tab a playlist push works in

// --- Randomness helpers ---

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function randomDelay(minMs, maxMs) {
  const ms = randomInt(minMs, maxMs);
  return new Promise(resolve => setTimeout(resolve, ms));
}

function shuffleArray(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(0, i);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// --- Progress messaging ---

// Fails when the panel is closed, which is fine
function tellPanel(message) {
  chrome.runtime.sendMessage(message).catch(() => {});
}

function sendProgress(data) {
  tellPanel({ action: 'SCRAPE_PROGRESS', ...data });
}

// --- Tab helpers ---

// Opens a scan tab. Background tabs (active: false) don't take the user away from what
// they're doing; YouTube only draws its pages in a visible tab, so DOM reads need active.
function createTab(url, active, list = activeScrapeTabs) {
  return new Promise((resolve, reject) => {
    chrome.tabs.create({ url, active }, tab => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      list.push(tab.id);
      resolve(tab);
    });
  });
}

function waitForComplete(tabId, timeoutMs = 30000) {
  return new Promise(resolve => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    const listener = (id, changeInfo) => {
      if (id === tabId && changeInfo.status === 'complete') finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
    // It may have finished loading before the listener was added
    chrome.tabs.get(tabId).then(t => { if (t.status === 'complete') finish(); }).catch(finish);
  });
}

async function openTab(url, { active = true } = {}) {
  const tab = await createTab(url, active);
  await waitForComplete(tab.id);
  return tab;
}

// Brings a background scan tab to the front, for reads that need YouTube to draw the page
async function showTab(tabId) {
  try { await chrome.tabs.update(tabId, { active: true }); } catch (e) {}
}

// Only hand focus back if the closed tab had it, so a user who has moved to
// another tab in the meantime isn't pulled back.
async function closeTabs(tabIds) {
  let hadFocus = false;
  for (const tabId of tabIds) {
    activeScrapeTabs = activeScrapeTabs.filter(id => id !== tabId);
    pushTabs = pushTabs.filter(id => id !== tabId);
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.active) hadFocus = true;
      await chrome.tabs.remove(tabId);
    } catch (e) {}
  }
  if (hadFocus && userTabId) {
    try { await chrome.tabs.update(userTabId, { active: true }); } catch (e) {}
  }
}

async function closeTab(tabId) {
  await closeTabs([tabId]);
}

async function forceCloseAllScrapeTabs() {
  await closeTabs([...activeScrapeTabs]);
}

async function rememberUserTab() {
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    userTabId = activeTab?.id || null;
  } catch (e) { userTabId = null; }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function injectScraper(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content-scraper.js']
    });
    return results?.[0]?.result || null;
  } catch (err) {
    console.error(`[vInder] Scraper injection failed:`, err.message);
    return null;
  }
}

// --- Sidebar reading ---

async function waitForSidebar(tabId) {
  for (let i = 0; i < 15; i++) {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const sections = document.querySelectorAll('ytd-guide-section-renderer');
        for (const s of sections) {
          for (const a of s.querySelectorAll('a')) {
            if (a.href && a.href.includes('/feed/subscriptions')) return true;
          }
        }
        return false;
      }
    });
    if (results?.[0]?.result) return true;
    await new Promise(r => setTimeout(r, 1000));
  }
  return false;
}

async function expandAndReadSidebar(tabId) {
  // Step 1: Open guide + click "Show more"
  await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      // Ensure guide drawer is open
      const drawer = document.querySelector('tp-yt-app-drawer');
      if (drawer && !drawer.hasAttribute('opened')) {
        const btn = document.querySelector('#guide-button button');
        if (btn) btn.click();
      }
      // Find subscriptions section by /feed/subscriptions link and click expander
      const sections = document.querySelectorAll('ytd-guide-section-renderer');
      for (const section of sections) {
        for (const a of section.querySelectorAll('a')) {
          if (a.href && a.href.includes('/feed/subscriptions')) {
            const expander = section.querySelector('ytd-guide-collapsible-entry-renderer #expander-item');
            if (expander) expander.click();
            return;
          }
        }
      }
    }
  });

  await randomDelay(1500, 2000);

  // Step 2: Read all entries
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: (threshold) => {
      // Find subscriptions section
      const sections = document.querySelectorAll('ytd-guide-section-renderer');
      let subSection = null;
      for (const section of sections) {
        for (const a of section.querySelectorAll('a')) {
          if (a.href && a.href.includes('/feed/subscriptions')) {
            subSection = section;
            break;
          }
        }
        if (subSection) break;
      }
      if (!subSection) return { error: 'Subscriptions section not found', channels: [] };

      const entries = subSection.querySelectorAll('ytd-guide-entry-renderer');
      const channels = [];
      let consecutiveStale = 0;

      for (const entry of entries) {
        const title = entry.querySelector('yt-formatted-string')?.textContent?.trim() || '';
        const link = entry.querySelector('a')?.href || '';
        if (!link || link.includes('/feed/') || !title || title === 'Show more' || title === 'Show less' || title === 'Subscriptions') continue;

        // "dot" = new content, "badge" = live streaming, "none"/other = stale
        const lineEndStyle = entry.getAttribute('line-end-style');
        const isActive = lineEndStyle === 'dot' || lineEndStyle === 'badge';
        const isLive = lineEndStyle === 'badge';

        if (isActive) {
          consecutiveStale = 0;
          try {
            channels.push({
              channelName: title,
              channelUrl: link,
              channelId: new URL(link).pathname.replace(/^\//, ''),
              isLiveChannel: isLive
            });
          } catch (e) {}
        } else {
          consecutiveStale++;
          if (consecutiveStale >= threshold) break;
        }
      }

      const liveCount = channels.filter(c => c.isLiveChannel).length;
      return { channels, totalEntries: entries.length, liveCount };
    },
    args: [CONSECUTIVE_STALE_THRESHOLD]
  });

  const data = results?.[0]?.result;
  if (!data || data.error) return data || { error: 'Script failed', channels: [] };

  console.log(`[vInder] Sidebar: ${data.totalEntries} entries, ${data.channels.length} active (${data.liveCount} live)`);
  return data;
}

// --- Subscriptions without a visible tab ---

// Opens youtube.com (in the background unless asked) and listens for the headers and
// context YouTube's own requests carry, which route calls to the right brand account.
async function openYouTubeSession({ active = false, list = activeScrapeTabs } = {}) {
  const tab = await createTab('https://www.youtube.com/', active, list);
  const session = { tab };
  await captureSession(session, () => waitForComplete(tab.id));
  return session;
}

async function captureSession(session, load) {
  const tabId = session.tab.id;
  const headersPromise = captureYouTubeHeaders(tabId);
  const contextPromise = captureYouTubeInnerTubeContext(tabId);
  await load();
  await randomDelay(1500, 2000);
  session.capturedHeaders = await Promise.race([headersPromise, sleep(1000).then(() => null)]);
  session.capturedContext = await Promise.race([contextPromise, sleep(500).then(() => null)]);
}

// Last resort when a background tab made no signed-in requests to learn from:
// bring it to the front and load it again, as vInder always used to.
async function recaptureVisible(session) {
  await showTab(session.tab.id);
  await captureSession(session, async () => {
    await chrome.tabs.reload(session.tab.id);
    await sleep(300);
    await waitForComplete(session.tab.id);
  });
}

// Fresh auth for the session's tab, keeping what was captured from YouTube's requests
async function sessionAuth(session) {
  const auth = await getYouTubeAuth(session.tab.id);
  if (!auth) return null;
  if (session.capturedHeaders) {
    auth.capturedHeaders = session.capturedHeaders;
    const authUserHdr = session.capturedHeaders.find(h => h.name.toLowerCase() === 'x-goog-authuser');
    if (authUserHdr?.value !== undefined) auth.authUser = authUserHdr.value;
  }
  if (session.capturedContext) auth.innerTubeContext = session.capturedContext;
  return auth;
}

// The sidebar's list, asked for directly instead of read off the page
async function readGuide(session) {
  const auth = await sessionAuth(session);
  if (!auth) return { error: 'not signed in to YouTube', signedOut: true };
  const res = await innerTubeRequest(session.tab.id, auth, 'guide', {});
  if (!res?.ok) return { error: `guide request failed (HTTP ${res?.status ?? '?'})` };
  let json;
  try { json = JSON.parse(res.text); } catch (e) { return { error: 'guide answer could not be read' }; }
  const guide = parseGuide(json);
  if (!guide.readable) {
    return { error: guide.totalEntries ? 'guide did not say which channels are new' : 'no subscriptions in guide' };
  }
  return { ...guide, displayName: auth.displayName, method: 'guide' };
}

// Channels with new videos. Uses one background tab; only if YouTube's answer can't be
// read does it show that tab and read the sidebar as before.
async function readSubscriptions(onStatus = () => {}) {
  const session = await openYouTubeSession();
  try {
    const guide = await readGuide(session).catch(err => ({ error: err.message }));
    if (!guide.error) {
      console.log(`[vInder] Guide: ${guide.totalEntries} subscriptions, ${guide.channels.length} active (${guide.liveCount} live)`);
      return guide;
    }
    if (guide.signedOut) return guide;

    console.warn('[vInder] Guide read failed, reading the sidebar instead:', guide.error);
    onStatus(`Reading the sidebar instead (${guide.error})...`);
    await showTab(session.tab.id);
    await randomDelay(1500, 2500);
    if (!await waitForSidebar(session.tab.id)) return { error: 'YouTube sidebar did not load', channels: [] };
    const sidebar = await expandAndReadSidebar(session.tab.id);
    return { ...sidebar, method: 'sidebar', guideError: guide.error };
  } finally {
    await closeTab(session.tab.id);
  }
}

// --- Watch history ---

// Finds the page's embedded data and returns { videoId: percentWatched }
function extractWatchedPercents(html) {
  const data = extractInitialData(html);
  if (!data) throw new Error('could not read the history page');

  const percents = {};
  const walk = (node, videoId) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(child => walk(child, videoId)); return; }
    // Current layout uses contentId on each video, the older one videoId
    const id = (typeof node.contentId === 'string' && node.contentId)
            || (typeof node.videoId === 'string' && node.videoId)
            || videoId;
    const percent = node.thumbnailOverlayProgressBarViewModel?.startPercent
                 ?? node.thumbnailOverlayResumePlaybackRenderer?.percentDurationWatched;
    if (id && percent > 0) percents[id] = Math.max(percents[id] || 0, Math.round(percent));
    for (const child of Object.values(node)) walk(child, id);
  };
  walk(data, null);
  return percents;
}

// Reads recent YouTube history (no tab needed) and updates queued videos
async function refreshWatched() {
  const response = await fetch('https://www.youtube.com/feed/history', { credentials: 'include' });
  if (!response.ok) throw new Error(`history page returned HTTP ${response.status}`);
  const html = await response.text();
  if (!html.includes('"LOGGED_IN":true')) throw new Error('not signed in to YouTube');

  const percents = extractWatchedPercents(html);
  const updated = await updateWatchedPercents(percents);
  if (updated > 0) {
    tellPanel({ action: 'QUEUE_UPDATED' });
  }
  console.log(`[vInder] History: ${Object.keys(percents).length} watched videos, ${updated} queued videos updated`);
  return { percents, updated };
}

// --- Channel scraping ---

async function inlineVideoScrape(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const elements = document.querySelectorAll('ytd-rich-item-renderer');
        const items = [];
        const seen = new Set();
        elements.forEach(el => {
          const linkEl = el.querySelector('a.ytLockupMetadataViewModelTitle') || el.querySelector('a#video-title-link, a#video-title');
          if (!linkEl) return;
          const href = linkEl.getAttribute('href') || '';
          const m = href.match(/[?&]v=([^&]+)/);
          if (!m || seen.has(m[1])) return;
          seen.add(m[1]);
          const metaParts = [...el.querySelectorAll('.ytContentMetadataViewModelMetadataText')];
          const rawMeta = metaParts.length > 0
            ? metaParts.map(part => part.getAttribute('aria-label') || part.textContent.trim()).join(' • ')
            : el.querySelector('#metadata-line span:last-child')?.textContent?.trim() || '';
          const parts = rawMeta.split('•').map(s => s.trim());
          const timePart = parts.length > 1 ? parts[parts.length - 1] : rawMeta;
          const publishedLabel = timePart.replace(/^Streamed\s+/i, '').trim();
          const isLive = /\bLIVE\b|watching now/i.test(rawMeta);
          const isStreamed = /\bStreamed\b/i.test(rawMeta);
          const img = el.querySelector('img');
          const progressEl = el.querySelector(
            '.ytThumbnailOverlayProgressBarHostWatchedProgressBarSegment, ' +
            '.ytwThumbnailOverlayResumePlaybackRendererThumbnailOverlayResumePlaybackProgress, ' +
            'ytd-thumbnail-overlay-resume-playback-renderer #progress'
          );
          items.push({
            videoId: m[1],
            title: linkEl.textContent.trim() || 'Untitled',
            thumbnail: img ? (img.getAttribute('src') || '') : '',
            publishedLabel,
            url: 'https://www.youtube.com/watch?v=' + m[1],
            type: (isLive || isStreamed) ? 'stream' : 'video',
            isLive,
            watchedPercent: progressEl ? (parseInt(progressEl.style.width, 10) || 1) : 0,
            duration: isLive ? '' : [...el.querySelectorAll('.ytBadgeShapeText, .badge-shape-wiz__text, ytd-thumbnail-overlay-time-status-renderer #text')]
              .map(b => b.textContent.trim()).find(t => /^\d{1,3}(:\d{2}){1,2}$/.test(t)) || ''
          });
        });
        return { items, rendererCount: elements.length };
      }
    });
    return results?.[0]?.result || null;
  } catch (err) {
    console.error('[vInder] Inline scrape failed:', err.message);
    return null;
  }
}

// Reads a channel page straight from YouTube, no tab needed. Signed-in cookies go
// along, so watched progress comes back too. null if the page couldn't be read.
async function fetchChannelPage(channelUrl, pageType) {
  const url = channelUrl.replace(/\/$/, '') + '/' + pageType;
  try {
    const response = await fetch(url, { credentials: 'include' });
    if (!response.ok) {
      console.warn(`[vInder] ${url} returned HTTP ${response.status}`);
      return null;
    }
    const result = parseChannelPage(await response.text(), pageType);
    if (!result.trusted) {
      console.warn(`[vInder] Could not read ${url}`);
      return null;
    }
    return { type: pageType, items: result.items, missingTab: !!result.missingTab };
  } catch (err) {
    console.warn(`[vInder] Fetch failed: ${url}:`, err.message);
    return null;
  }
}

// --- Video lengths for videos queued before lengths were read ---

const LENGTH_PAGES_PER_RUN = 150; // video pages are about 1 MB each; the rest wait for the next run
const LENGTHS_PER_SAVE = 5;
let fillingLengths = null;

// Fills in lengths for the queue and Watch Later without opening tabs: each channel's
// page first (one request covers its latest 30 or so), then each remaining video's own page.
function fillInLengths() {
  fillingLengths ||= (async () => {
    try {
      const missing = await getVideosWithoutLength();
      if (missing.length === 0) return { filled: 0, left: 0 };
      const lengths = {};
      const checked = []; // answered, but no length
      let filled = 0;
      // Saved along the way: the browser stops the background after 30 seconds without a
      // chrome.* call, which these calls also prevent
      const save = async () => {
        const count = await storeLengths(lengths, checked);
        filled += count; // on its own line: several saves can be waiting at once
      };
      const wanted = new Set(missing.map(item => item.videoId));
      const found = () => missing.filter(item => lengths[item.videoId] !== undefined).length;

      const channels = [...new Set(missing.map(item => item.channelId).filter(Boolean))];
      await inBatches(channels, 3, async channelId => {
        const channelUrl = 'https://www.youtube.com/' + channelId.replace(/^\//, '');
        for (const pageType of ['videos', 'streams']) {
          const data = await fetchChannelPage(channelUrl, pageType);
          for (const item of data?.items || []) {
            if (wanted.has(item.videoId) && item.duration) lengths[item.videoId] = item.duration;
          }
        }
        await save();
      });
      console.log(`[vInder] Lengths: ${found()} of ${missing.length} from ${channels.length} channel pages`);

      const remaining = missing.filter(item => lengths[item.videoId] === undefined);
      let asked = 0;
      await inBatches(remaining.slice(0, LENGTH_PAGES_PER_RUN), 3, async item => {
        const length = await fetchVideoLength(item.videoId);
        if (length) lengths[item.videoId] = length;
        else if (length !== undefined) checked.push(item.videoId);
        if (++asked % LENGTHS_PER_SAVE === 0) await save();
        await randomDelay(200, 500);
      });

      await save();
      const left = missing.length - found() - checked.length;
      console.log(`[vInder] Lengths: ${filled} filled in, ${left} still to look up`);
      if (filled > 0) {
        tellPanel({ action: 'QUEUE_UPDATED' });
      }
      return { filled, left };
    } finally {
      fillingLengths = null;
    }
  })();
  return fillingLengths;
}

// A length string, '' or null if YouTube answered without one, undefined if it couldn't be asked
async function fetchVideoLength(videoId) {
  try {
    const response = await fetch('https://www.youtube.com/watch?v=' + encodeURIComponent(videoId), { credentials: 'include' });
    if (!response.ok) return undefined;
    return parseVideoLength(await response.text(), videoId);
  } catch (err) {
    return undefined;
  }
}

// Runs fn over items, `size` at a time
async function inBatches(items, size, fn) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
}

// Backup: open the page in a visible tab and read what YouTube draws
async function scrapeChannelPage(channelUrl, pageType) {
  if (scrapeAborted) return null;
  const url = channelUrl.replace(/\/$/, '') + '/' + pageType;
  let tab;
  try {
    tab = await openTab(url);
    await randomDelay(2000, 3000);

    // Try file-based scraper first
    let data = await injectScraper(tab.id);
    let count = data?.items?.length || 0;

    // If file scraper returned nothing, try inline fallback
    if (count === 0) {
      console.log(`[vInder] File scraper returned 0 for ${url}, trying inline...`);
      await randomDelay(1000, 2000);
      const inline = await inlineVideoScrape(tab.id);
      if (inline && inline.items.length > 0) {
        console.log(`[vInder] Inline scraper found ${inline.items.length} items (renderers: ${inline.rendererCount})`);
        data = { type: pageType, items: inline.items };
        count = inline.items.length;
      } else {
        console.log(`[vInder] Inline also returned 0 (renderers: ${inline?.rendererCount || 0})`);
      }
    }

    console.log(`[vInder] ${url} → ${count} items`);
    return data;
  } catch (err) {
    console.error(`[vInder] Failed: ${url}:`, err.message);
    return null;
  } finally {
    if (tab) await closeTab(tab.id);
  }
}

async function scrapeChannelAndQueue(channel, logEntry, settings, historyPercents) {
  const scraped = [];
  const pageTypes = ['videos', 'streams'];
  const fetched = await Promise.all(pageTypes.map(pageType => fetchChannelPage(channel.channelUrl, pageType)));
  let usedTab = false;
  let complete = true; // false if stopped, or a page may not have been read properly

  for (let k = 0; k < pageTypes.length; k++) {
    if (scrapeAborted) { complete = false; break; }
    let data = fetched[k];
    if (!data) {
      usedTab = true;
      complete = false;
      logEntry.tabFallbacks = (logEntry.tabFallbacks || 0) + 1;
      data = await scrapeChannelPage(channel.channelUrl, pageTypes[k]);
      await randomDelay(500, 1000);
    } else if (!data.items.length && !data.missingTab) {
      complete = false; // a page without videos may be one whose layout YouTube has changed
    }
    if (data?.items) {
      data.items.forEach(item => {
        item.channelName = channel.channelName;
        item.channelId = channel.channelId;
        item.watchedPercent = Math.max(item.watchedPercent || 0, historyPercents[item.videoId] || 0);
      });
      scraped.push(...data.items);
    }
  }
  if (!scraped.length) complete = false;

  const now = Date.now();
  const allItems = scraped.map(item => withPublishedAt({ ...item, addedAt: now }));

  logEntry.channelsProcessed++;
  console.log(`[vInder] ${channel.channelName}: ${allItems.length} items scraped`);

  // Already-queued videos may have been watched since they were added
  await updateWatchedPercents(Object.fromEntries(allItems.map(i => [i.videoId, i.watchedPercent])));

  await updatePublishedDates(allItems);

  // Delta detection
  const maxAgeMs = settings.maxAgeDays * 86400000;
  const snapshots = await getSnapshots();
  const snapshot = snapshots[channel.channelId];
  const previousIds = new Set(snapshot?.lastVideoIds || []);

  const stored = await chrome.storage.local.get([StorageKeys.PROCESSED_ITEMS, StorageKeys.REVIEW_QUEUE]);
  const processedItems = stored[StorageKeys.PROCESSED_ITEMS] || {};
  const queuedIds = new Set((stored[StorageKeys.REVIEW_QUEUE] || []).map(item => item.videoId));

  const newItems = [];
  const tooOld = new Set(); // not noted as known, so they turn up if the max age is raised
  let skipKnown = 0, skipProcessed = 0, skipOld = 0;
  for (const item of allItems) {
    if (previousIds.has(item.videoId)) { skipKnown++; continue; }
    if (processedItems[item.videoId] === 'watched' || processedItems[item.videoId] === 'ignored') { skipProcessed++; continue; }
    if (item.publishedAt && now - item.publishedAt > maxAgeMs) {
      skipOld++;
      if (!queuedIds.has(item.videoId)) tooOld.add(item.videoId);
      continue;
    }
    newItems.push(item);
  }
  console.log(`[vInder] Delta: ${allItems.length} total, ${newItems.length} new, ${skipKnown} known, ${skipProcessed} processed, ${skipOld} old`);

  logEntry.channelResults.push({
    name: channel.channelName,
    scraped: allItems.length,
    new: newItems.length,
    known: skipKnown,
    old: skipOld
  });

  let added = 0;
  if (newItems.length > 0) {
    added = await addToQueue(newItems);
    logEntry.newItemsFound += added;
    tellPanel({ action: 'QUEUE_UPDATED' });
  }

  // Only once they're queued: a known video is never queued again.
  // Forgetting a video that is still on the channel would bring it back once reviewed.
  const currentIds = allItems.map(i => i.videoId).filter(id => !tooOld.has(id));
  await saveSnapshot(channel.channelId, complete ? currentIds : [...new Set([...currentIds, ...previousIds])]);

  return { newCount: added, usedTab };
}

// --- Main scan ---

async function runScrape() {
  if (scrapeInProgress) {
    console.log('[vInder] Scrape already in progress');
    return;
  }
  scrapeInProgress = true;
  scrapeAborted = false;

  const logEntry = { timestamp: Date.now(), channelsProcessed: 0, newItemsFound: 0, errors: [], channelResults: [] };
  let ending = null; // the last message: sent once another scan can start, as the panel may ask at once
  // Stopping closes the tab, so whatever was using it fails; that isn't worth reporting
  const stopped = () => ({
    phase: 'done', message: `Stopped — ${logEntry.newItemsFound} videos from ${logEntry.channelsProcessed} channels`,
    percent: 100, newItems: logEntry.newItemsFound
  });

  // Remembered so focus can go back to it if a backup tab ever has to be shown
  await rememberUserTab();

  const scrapeSettings = await getSettings();
  const scrapeAccountName = scrapeSettings.confirmedAccountName || null;
  // Best effort: a history problem shouldn't stop the scan
  let historyPercents = {};
  sendProgress({ phase: 'starting', message: 'Checking watch history...' });
  try {
    historyPercents = (await refreshWatched()).percents;
  } catch (err) {
    console.warn('[vInder] Watch history check failed:', err.message);
    logEntry.errors.push(`Watch history: ${err.message}`);
  }

  sendProgress({ phase: 'reading_sidebar', message: `Reading subscriptions${scrapeAccountName ? ` for "${scrapeAccountName}"` : ''}...` });

  try {
    // Step 1: Which channels have new videos (one background tab)
    const sidebar = await readSubscriptions(message => {
      if (!scrapeAborted) sendProgress({ phase: 'reading_sidebar', message });
    });
    if (scrapeAborted) { ending = stopped(); return; }
    logEntry.subscriptionsRead = sidebar.method || null;
    if (sidebar.guideError) logEntry.errors.push(`Read the sidebar instead: ${sidebar.guideError}`);

    if (sidebar.error) {
      logEntry.errors.push(sidebar.error);
      ending = { phase: 'error', message: sidebar.error };
      return;
    }

    const settings = await getSettings();
    const channels = sidebar.channels.filter(c => !settings.mutedChannels[c.channelId]);
    const muted = sidebar.channels.length - channels.length;
    const mutedNote = muted ? ` (${muted} muted)` : '';
    if (channels.length === 0) {
      ending = { phase: 'done', message: `No channels with new content${mutedNote}`, percent: 100 };
      return;
    }

    console.log(`[vInder] Found ${channels.length} channels with newness dots`);
    const who = sidebar.displayName ? ` (${sidebar.displayName})` : '';
    sendProgress({ phase: 'channels_found', message: `Found ${channels.length} channels with new content${who}${mutedNote}`, totalChannels: channels.length });

    // Step 2: Scan each channel, favourites first
    const isFavourite = c => !!settings.favouriteChannels[c.channelId];
    const shuffled = shuffleArray(channels).sort((a, b) => isFavourite(b) - isFavourite(a));

    for (let i = 0; i < shuffled.length; i++) {
      if (scrapeAborted) break;

      const channel = shuffled[i];
      const progress = {
        phase: 'scraping',
        channelsDone: i + 1,
        totalChannels: shuffled.length,
        percent: Math.round(((i + 1) / shuffled.length) * 100)
      };
      sendProgress({ ...progress, message: `Scanning ${channel.channelName}` });

      let usedTab = false;
      try {
        const result = await scrapeChannelAndQueue(channel, logEntry, settings, historyPercents);
        usedTab = result.usedTab;
        if (result.newCount > 0) {
          sendProgress({ ...progress, message: `+${result.newCount} new from ${channel.channelName}` });
        }
      } catch (err) {
        logEntry.errors.push(`${channel.channelName}: ${err.message}`);
        console.error(`[vInder] Error: ${channel.channelName}:`, err);
      }

      // Page reads are two quick requests; keep a human-ish pace between channels
      if (i < shuffled.length - 1 && !scrapeAborted) {
        await (usedTab ? randomDelay(2000, 4000) : randomDelay(800, 1600));
      }
    }

    if (scrapeAborted) { ending = stopped(); return; }
    const msg = `Done — ${logEntry.newItemsFound} new video${logEntry.newItemsFound !== 1 ? 's' : ''} from ${logEntry.channelsProcessed} channels`;
    ending = { phase: 'done', message: msg, percent: 100, newItems: logEntry.newItemsFound };

  } catch (err) {
    if (scrapeAborted) { ending = stopped(); return; }
    logEntry.errors.push(`Fatal: ${err.message}`);
    console.error('[vInder] Fatal error:', err);
    ending = { phase: 'error', message: `Error: ${err.message}` };
  } finally {
    await forceCloseAllScrapeTabs();
    userTabId = null;
    scrapeInProgress = false;
    if (ending) sendProgress(ending);
    // If storage is full, the tidy-up below is what makes room again
    await addScrapeLog(logEntry).catch(err => console.warn('[vInder] Scan log not saved:', err.message));
    await reconcileData().catch(err => console.warn('[vInder] Tidy-up failed:', err.message));
    console.log('[vInder] Scan complete:', logEntry);
    tellPanel({ action: 'QUEUE_UPDATED' });
    fillInLengths().catch(err => console.warn('[vInder] Filling in lengths failed:', err.message));
  }
}

// --- YouTube Playlist Push (API-based, no tabs needed) ---

let pushInProgress = false;
let pushAborted = false;

function sendPushProgress(data) {
  tellPanel({ action: 'PUSH_PROGRESS', ...data });
}

// Capture the exact InnerTube request BODY that YouTube builds for this session/channel.
// YouTube dynamically constructs the context (including brand-account routing) at request time,
// so reading ytcfg fields like DELEGATED_SESSION_ID or INNERTUBE_CONTEXT.user is not enough —
// the live request body is the only reliable source of truth.
function captureYouTubeInnerTubeContext(tabId) {
  return new Promise((resolve) => {
    const tid = setTimeout(() => {
      try { chrome.webRequest.onBeforeRequest.removeListener(onRequest); } catch (e) {}
      resolve(null);
    }, 12000);

    function onRequest(details) {
      if (details.tabId !== tabId) return;
      const raw = details.requestBody?.raw;
      if (!raw?.length) return;
      try {
        const bytes = raw.reduce((acc, chunk) => {
          const part = new Uint8Array(chunk.bytes);
          const merged = new Uint8Array(acc.length + part.length);
          merged.set(acc); merged.set(part, acc.length);
          return merged;
        }, new Uint8Array(0));
        const body = JSON.parse(new TextDecoder().decode(bytes));
        // Only accept a fully-formed context with at least a client object
        if (body?.context?.client?.clientName) {
          clearTimeout(tid);
          try { chrome.webRequest.onBeforeRequest.removeListener(onRequest); } catch (e) {}
          resolve(body.context);
        }
      } catch (e) {}
    }

    chrome.webRequest.onBeforeRequest.addListener(
      onRequest,
      { urls: ['https://www.youtube.com/youtubei/v1/*'] },
      ['requestBody']
    );
  });
}

// Capture ALL request headers from YouTube's first authenticated InnerTube request on this tab.
// This preserves brand-account-specific routing headers like X-Goog-PageId that we can't
// derive from ytcfg alone, and that the InnerTube API uses to route requests to the right channel.
function captureYouTubeHeaders(tabId) {
  return new Promise((resolve) => {
    const tid = setTimeout(() => {
      try { chrome.webRequest.onBeforeSendHeaders.removeListener(onHeaders); } catch (e) {}
      resolve(null);
    }, 12000);

    function onHeaders(details) {
      if (details.tabId !== tabId) return;
      const hdrs = details.requestHeaders || [];
      // Only accept requests with a SAPISIDHASH Authorization header (authenticated InnerTube calls)
      if (!hdrs.some(h => h.name.toLowerCase() === 'authorization' && h.value?.startsWith('SAPISIDHASH'))) return;
      clearTimeout(tid);
      try { chrome.webRequest.onBeforeSendHeaders.removeListener(onHeaders); } catch (e) {}
      resolve(hdrs);
    }

    chrome.webRequest.onBeforeSendHeaders.addListener(
      onHeaders,
      { urls: ['https://www.youtube.com/youtubei/v1/*'] },
      ['requestHeaders', 'extraHeaders']
    );
  });
}

async function getYouTubeAuth(tabId) {
  // Compute everything in the page's MAIN world so SAPISID is read from the live session cookies.
  // Service-worker cookie access can be stale when the session switches accounts (?authuser=N).
  // SAPISID is not HttpOnly on youtube.com — YouTube's own scripts read it for SAPISIDHASH.
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: async () => {
      const apiKey = window.ytcfg?.get?.('INNERTUBE_API_KEY');
      const clientVersion = window.ytcfg?.get?.('INNERTUBE_CLIENT_VERSION');
      const sessionIndex = window.ytcfg?.get?.('SESSION_INDEX') ?? 0;
      if (!apiKey) return null;

      const origin = 'https://www.youtube.com';

      // Read SAPISID from document.cookie (not HttpOnly — accessible to same-origin JS)
      let sapisid = null;
      for (const prefix of ['__Secure-3PAPISID=', 'SAPISID=', '__Secure-1PAPISID=']) {
        const part = (document.cookie || '').split('; ').find(c => c.startsWith(prefix));
        if (part) { sapisid = part.split('=').slice(1).join('='); break; }
      }
      if (!sapisid) sapisid = window.ytcfg?.get?.('SAPISID') || null;
      if (!sapisid) return null;

      // INNERTUBE_CONTEXT.user carries onBehalfOfUser when the active YouTube channel is a
      // brand/delegated account. Without it, playlist creation falls through to the primary
      // Google account's default channel (Alexander Markow) instead of KoR-Blitz.
      let userContext = null;
      try {
        const raw = window.ytcfg?.get?.('INNERTUBE_CONTEXT');
        if (raw?.user && typeof raw.user === 'object') {
          userContext = JSON.parse(JSON.stringify(raw.user));
        }
      } catch (e) { /* not serialisable — skip */ }

      // Fallback: DELEGATED_SESSION_ID is the older per-request brand-account token
      const delegatedSessionId = window.ytcfg?.get?.('DELEGATED_SESSION_ID') || null;

      const displayName = window.ytcfg?.get?.('USER_DISPLAY_NAME') || null;

      const timestamp = Math.floor(Date.now() / 1000);
      const data = new TextEncoder().encode(`${timestamp} ${sapisid} ${origin}`);
      const buf = await crypto.subtle.digest('SHA-1', data);
      const hash = Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
      return { apiKey, clientVersion, sessionIndex, userContext, delegatedSessionId, displayName, authHeader: `SAPISIDHASH ${timestamp}_${hash}`, origin };
    }
  });

  const auth = results?.[0]?.result || null;
  if (auth) return auth;

  // Fallback: service-worker cookie access (for cases where MAIN world execution fails)
  const pageBase = await chrome.scripting.executeScript({
    target: { tabId }, world: 'MAIN',
    func: () => ({
      apiKey: window.ytcfg?.get?.('INNERTUBE_API_KEY'),
      clientVersion: window.ytcfg?.get?.('INNERTUBE_CLIENT_VERSION'),
      sessionIndex: window.ytcfg?.get?.('SESSION_INDEX') ?? 0
    })
  });
  const { apiKey, clientVersion, sessionIndex } = pageBase?.[0]?.result || {};
  if (!apiKey) return null;

  let sapisid = null;
  for (const name of ['__Secure-3PAPISID', 'SAPISID', '__Secure-1PAPISID']) {
    const c = await chrome.cookies.get({ url: 'https://www.youtube.com', name });
    if (c?.value) { sapisid = c.value; break; }
  }
  if (!sapisid) return null;

  const timestamp = Math.floor(Date.now() / 1000);
  const origin = 'https://www.youtube.com';
  const data = new TextEncoder().encode(`${timestamp} ${sapisid} ${origin}`);
  const hashBuffer = await crypto.subtle.digest('SHA-1', data);
  const hash = Array.from(new Uint8Array(hashBuffer)).map(b => b.toString(16).padStart(2, '0')).join('');
  return { apiKey, clientVersion, sessionIndex, authHeader: `SAPISIDHASH ${timestamp}_${hash}`, origin };
}

// One InnerTube call, made from inside the YouTube tab (MAIN world) so the browser sends
// the session cookies and the right Origin. Returns { ok, status, text }.
async function innerTubeRequest(tabId, auth, endpoint, payload) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: async (auth, endpoint, payload) => {
      try {
        // Start from YouTube's captured headers (preserves X-Goog-PageId and other brand-account
        // routing headers), then override with freshly computed values for our request.
        const headers = {};
        for (const h of auth.capturedHeaders || []) {
          const lname = h.name.toLowerCase();
          if (lname === 'content-type' || lname === 'content-length' || lname === 'authorization') continue;
          headers[h.name] = h.value;
        }
        // Header names are case-insensitive; a second spelling would be sent joined to the first
        const has = name => Object.keys(headers).some(k => k.toLowerCase() === name.toLowerCase());
        headers['Content-Type'] = 'application/json; charset=UTF-8';
        headers['Authorization'] = auth.authHeader;
        if (!has('X-Origin')) headers['X-Origin'] = auth.origin;
        if (!has('X-Youtube-Client-Name')) headers['X-Youtube-Client-Name'] = '1';
        if (!has('X-Youtube-Client-Version')) headers['X-Youtube-Client-Version'] = auth.clientVersion;
        if (!has('X-Goog-AuthUser')) headers['X-Goog-AuthUser'] = String(auth.sessionIndex ?? 0);
        if (!has('X-Goog-PageId') && auth.delegatedSessionId) headers['X-Goog-PageId'] = auth.delegatedSessionId;
        // Prefer the context captured from YouTube's own page requests (most accurate for brand
        // accounts); fall back to ytcfg-derived context or a plain client-only context.
        const userCtx = auth.userContext
          || (auth.delegatedSessionId ? { onBehalfOfUser: auth.delegatedSessionId } : null);
        const context = auth.innerTubeContext || {
          client: { clientName: 'WEB', clientVersion: auth.clientVersion },
          ...(userCtx ? { user: userCtx } : {})
        };
        const response = await fetch(
          `https://www.youtube.com/youtubei/v1/${endpoint}?prettyPrint=false&key=${auth.apiKey}`,
          { method: 'POST', credentials: 'include', headers, body: JSON.stringify({ context, ...payload }) }
        );
        return { ok: response.ok, status: response.status, text: await response.text() };
      } catch (e) {
        return { ok: false, status: 0, text: e.message };
      }
    },
    args: [auth, endpoint, payload]
  });
  return results?.[0]?.result || null;
}

async function createPlaylist(tabId, auth, name, firstVideoId) {
  const res = await innerTubeRequest(tabId, auth, 'playlist/create', {
    title: name,
    privacyStatus: 'UNLISTED',
    videoIds: firstVideoId ? [firstVideoId] : undefined
  });
  if (!res) return null;
  const idMatch = res.text.match(/"playlistId":"([^"]+)"/);
  return { ok: res.ok, status: res.status, playlistId: idMatch?.[1] || null, raw: res.text.substring(0, 400) };
}

const MAX_PLAYLIST_PAGES = 50; // a playlist holds up to 5000 videos, 100 to a page

// Every video in the playlist. Only a clear "it doesn't exist" counts as missing; if the
// check itself fails, adding the first video shows whether the playlist still works.
// complete: false when some of it couldn't be read.
async function readPlaylist(tabId, auth, playlistId) {
  const videoIds = new Set();
  const asked = new Set();
  let request = { browseId: 'VL' + playlistId };
  while (asked.size < MAX_PLAYLIST_PAGES && !pushAborted) {
    const first = asked.size === 0;
    asked.add(request.continuation);
    const res = await innerTubeRequest(tabId, auth, 'browse', request);
    if (first && res?.status === 404) return { missing: true, videoIds, complete: true };
    let json = null;
    try { if (res?.ok) json = JSON.parse(res.text); } catch (e) {}
    if (!json) break;
    const page = parsePlaylist(json, playlistId);
    if (first && page.missing) return { missing: true, videoIds, complete: true };
    page.videoIds.forEach(id => videoIds.add(id));
    if (!page.next) return { missing: false, videoIds, complete: true };
    if (asked.has(page.next)) break; // going round in circles
    request = { continuation: page.next };
    sendPushProgress({ phase: 'starting', message: `Checking what's already in the playlist (${videoIds.size} videos so far)...` });
    await randomDelay(100, 300);
  }
  return { missing: false, videoIds, complete: false };
}

function rememberPlaylist(owner, playlistId) {
  return updateSettings(settings => ({
    playlistId,
    playlistIds: { ...settings.playlistIds, [owner]: playlistId }
  }));
}

async function addVideoToPlaylistAPI(tabId, auth, playlistId, videoId) {
  const res = await innerTubeRequest(tabId, auth, 'browse/edit_playlist', {
    playlistId,
    actions: [{ action: 'ACTION_ADD_VIDEO', addedVideoId: videoId }]
  });
  if (!res) return null;
  // YouTube can answer HTTP 200 and still refuse the video; the body says which
  let outcome = null;
  try { outcome = JSON.parse(res.text).status; } catch (e) {}
  const refused = res.ok && outcome !== 'STATUS_SUCCEEDED';
  return {
    ok: res.ok && !refused,
    status: res.status,
    raw: refused ? `YouTube didn't confirm it (${outcome || 'no status'})` : res.text.substring(0, 200)
  };
}

async function pushToYouTubePlaylist(videos, playlistName) {
  if (pushInProgress) return { error: 'Push already in progress' };
  pushInProgress = true;
  pushAborted = false;

  const results = { saved: 0, failed: 0, errors: [] };
  let ytTab = null;
  let ending = null; // the last message: sent once another push can start, as the panel may ask at once

  try {
    const settings0 = await getSettings();
    const confirmedName = settings0.confirmedAccountName || null;
    sendPushProgress({ phase: 'starting', message: `Connecting to YouTube${confirmedName ? ` as "${confirmedName}"` : ''}...` });

    // Opened in the background with listeners in place before it loads, to catch the
    // headers/context of YouTube's own InnerTube requests (brand-account routing).
    const session = await openYouTubeSession({ list: pushTabs });
    ytTab = session.tab;
    if (!session.capturedHeaders) {
      // Nothing captured in the background: show the tab and load it again (the old way),
      // rather than risk adding to the wrong channel's playlists
      sendPushProgress({ phase: 'starting', message: 'Connecting to YouTube (showing the tab)...' });
      await rememberUserTab();
      await recaptureVisible(session);
    }
    const capturedHeaders = session.capturedHeaders;
    const capturedContext = session.capturedContext;

    // Get auth credentials
    const auth = await sessionAuth(session);
    if (!auth) {
      ending = { phase: 'error', message: 'Could not get YouTube auth — are you logged in?' };
      return { error: 'Auth failed' };
    }

    const pageIdHdr = capturedHeaders?.find(h => h.name.toLowerCase() === 'x-goog-pageid');
    const diagParts = [
      auth.displayName ? `user=${auth.displayName}` : null,
      auth.authUser !== undefined ? `authUser=${auth.authUser}` : 'no authUser',
      auth.innerTubeContext?.user?.onBehalfOfUser
        ? `onBehalf=${auth.innerTubeContext.user.onBehalfOfUser.slice(0, 10)}…`
        : (auth.userContext?.onBehalfOfUser ? `ytcfg-onBehalf=${auth.userContext.onBehalfOfUser.slice(0, 10)}…` : null),
      auth.delegatedSessionId ? `delegated=${auth.delegatedSessionId.slice(0, 8)}…` : null,
      capturedContext ? 'ctx=captured' : 'ctx=none',
      capturedHeaders ? `hdrs=captured(${capturedHeaders.length})` : 'hdrs=none',
      pageIdHdr ? `pageId=${pageIdHdr.value.slice(0, 10)}…` : 'no-pageId',
    ].filter(Boolean).join(', ');
    const diagMsg = `Auth — ${diagParts}`;
    const capturedHeaderNames = capturedHeaders?.map(h => h.name).join(', ') || 'none';
    console.log('[vInder] push', diagMsg, JSON.stringify({
      capturedContextUser: capturedContext?.user,
      ytcfgUser: auth.userContext,
      delegatedSessionId: auth.delegatedSessionId,
      capturedHeaderNames,
      pageId: pageIdHdr?.value || null
    }));
    sendPushProgress({ phase: 'info', message: diagMsg });

    // Every push adds to the same playlist, kept per YouTube channel: a playlist can only
    // be changed by the channel that made it
    const owner = pageIdHdr?.value || auth.innerTubeContext?.user?.onBehalfOfUser
      || auth.userContext?.onBehalfOfUser || auth.delegatedSessionId || auth.displayName || 'default';
    const { playlistIds, playlistId: lastPlaylistId } = await getSettings();
    // Versions before 1.2 only kept the last playlist, not whose it was
    let playlistId = playlistIds[owner] || (Object.keys(playlistIds).length === 0 && lastPlaylistId) || null;
    let alreadyThere = new Set();
    let unproven = false; // a stored playlist nothing has been added to yet
    if (playlistId) {
      sendPushProgress({ phase: 'starting', message: `Opening playlist "${playlistName}"...` });
      const stored = await readPlaylist(ytTab.id, auth, playlistId);
      if (stored.missing) {
        sendPushProgress({ phase: 'info', message: 'The playlist used before is gone, so a new one will be made' });
        playlistId = null;
      } else {
        alreadyThere = stored.videoIds;
        unproven = true;
        if (!pushAborted) {
          sendPushProgress({
            phase: 'info',
            message: stored.complete ? `Videos already in the playlist: ${alreadyThere.size}`
              : `Could only check ${alreadyThere.size} videos in the playlist, so some may be added twice`
          });
        }
      }
    }

    // Each video leaves Watch Later as soon as it's in the playlist, so stopping or failing
    // part-way leaves exactly the videos that still need pushing
    const markSaved = async (video) => {
      results.saved++;
      await removeFromWatchLater([video.videoId]);
    };

    let currentAuth = auth;
    // Made with its first video already in it (empty playlists may not persist)
    const startPlaylist = async (video) => {
      sendPushProgress({ phase: 'starting', message: `Creating playlist "${playlistName}"...` });
      const created = await createPlaylist(ytTab.id, currentAuth, playlistName, video.videoId);
      if (!created?.playlistId) {
        const detail = created?.raw ? ` (HTTP ${created?.status}: ${created?.raw})` : ` (HTTP ${created?.status ?? '?'})`;
        ending = { phase: 'error', message: `Failed to create playlist${detail}` };
        return false;
      }
      playlistId = created.playlistId;
      unproven = false;
      await rememberPlaylist(owner, playlistId);
      await markSaved(video);
      console.log(`[vInder] Created playlist "${playlistName}" → ${playlistId}`);
      return true;
    };

    let duplicates = 0;
    for (let i = 0; i < videos.length; i++) {
      if (pushAborted) break;
      const video = videos[i];

      if (alreadyThere.has(video.videoId)) {
        duplicates++;
        await markSaved(video);
        continue;
      }
      if (!playlistId) {
        if (!await startPlaylist(video)) return { error: 'Playlist creation failed' };
        continue;
      }

      // Refresh auth every 10 videos to prevent token expiry — preserve captured
      // headers/context from initial page load
      if (i > 0 && i % 10 === 0) {
        const freshAuth = await sessionAuth(session);
        if (freshAuth) currentAuth = freshAuth;
      }

      sendPushProgress({
        phase: 'pushing',
        message: `Adding "${video.title?.substring(0, 35)}..." (${i + 1}/${videos.length})`,
        current: i + 1,
        total: videos.length,
        percent: Math.round(((i + 1) / videos.length) * 100)
      });

      let result;
      try {
        result = await addVideoToPlaylistAPI(ytTab.id, currentAuth, playlistId, video.videoId);
        // If auth expired (401/403), refresh and retry once — preserve captures
        if (result?.status === 401 || result?.status === 403) {
          const retryAuth = await sessionAuth(session);
          if (retryAuth) {
            currentAuth = retryAuth;
            result = await addVideoToPlaylistAPI(ytTab.id, currentAuth, playlistId, video.videoId);
          }
        }
      } catch (err) {
        result = { ok: false, raw: err.message };
      }

      if (result?.ok) {
        if (unproven) {
          unproven = false;
          await rememberPlaylist(owner, playlistId);
        }
        await markSaved(video);
      } else if (unproven && !pushAborted && (result?.status === 403 || result?.status === 404)) {
        // Not a playlist this channel can add to: make its own instead
        sendPushProgress({ phase: 'info', message: `Couldn't add to the playlist used before (HTTP ${result.status}), so a new one will be made` });
        if (!await startPlaylist(video)) return { error: 'Playlist creation failed' };
      } else {
        results.failed++;
        const errDetail = result?.status ? `HTTP ${result.status}${result.raw ? ': ' + result.raw : ''}` : result?.raw || 'no answer';
        results.errors.push(`${video.title}: ${errDetail}`);
        console.error(`[vInder] Push failed: ${video.title} → ${errDetail}`);
      }

      // Small delay between API calls to avoid rate limiting
      if (i < videos.length - 1 && !pushAborted) {
        await randomDelay(500, 1000);
      }
    }

    const link = playlistId ? ` | https://www.youtube.com/playlist?list=${playlistId}` : '';
    const firstErr = results.errors[0] ? ` | ${results.errors[0].substring(0, 120)}` : '';
    const added = `${results.saved - duplicates} added to "${playlistName}"${duplicates ? `, ${duplicates} already there` : ''}`;
    const msg = pushAborted
      ? `Stopped — ${added}, cleared from Watch Later${link}`
      : `Done — ${added} and cleared from Watch Later${results.failed ? ', ' + results.failed + ' failed and kept' + firstErr : ''}${link}`;
    ending = { phase: results.failed && !results.saved ? 'error' : 'done', message: msg, percent: 100 };

  } catch (err) {
    if (pushAborted) {
      // Stopping closes the tab, so whatever was using it fails; that isn't worth reporting
      ending = { phase: 'done', message: `Stopped — ${results.saved} cleared from Watch Later`, percent: 100 };
      return results;
    }
    results.errors.push(err.message);
    ending = { phase: 'error', message: `Error: ${err.message}` };
  } finally {
    if (ytTab) await closeTab(ytTab.id);
    pushInProgress = false;
    if (ending) sendPushProgress(ending);
  }

  return results;
}

// --- Diagnostics ---

async function runDiagnostics() {
  const results = [];
  const pass = (l, v) => results.push({ status: 'pass', label: l, value: v });
  const fail = (l, v) => results.push({ status: 'fail', label: l, value: v });
  const warn = (l, v) => results.push({ status: 'warn', label: l, value: v });
  let tab;
  await rememberUserTab();

  try {
    // Watch history (doesn't need a tab)
    try {
      const count = Object.keys((await refreshWatched()).percents).length;
      count > 0 ? pass('Watch history', `${count} watched videos`) : warn('Watch history', 'No watched videos found');
    } catch (err) {
      fail('Watch history', err.message);
    }

    // Subscriptions, read the way a scan reads them (one background tab)
    let channels = [];
    try {
      const subs = await readSubscriptions();
      if (subs.error) {
        fail('Subscriptions', subs.error);
      } else {
        channels = subs.channels;
        const live = channels.filter(c => c.isLiveChannel).length;
        const counts = `${channels.length - live} new + ${live} live`;
        subs.method === 'guide'
          ? pass('Subscriptions', `${counts} of ${subs.totalEntries}${subs.displayName ? ` for ${subs.displayName}` : ''}, read in the background`)
          : warn('Subscriptions', `${counts}, read from the visible sidebar because ${subs.guideError}`);
      }
    } catch (err) {
      fail('Subscriptions', err.message);
    }

    // A channel page, read without a tab
    const testUrl = channels[0]?.channelUrl || 'https://www.youtube.com/@YouTube';
    const page = await fetchChannelPage(testUrl, 'videos');
    if (page?.items.length) {
      const first = page.items[0];
      pass('Channel read (no tab)', `${page.items.length} videos, newest "${first.title.substring(0, 40)}" (${first.publishedLabel || 'live'})`);
    } else {
      fail('Channel read (no tab)', page ? 'No videos found' : 'Page could not be read, so scans will open visible tabs');
    }

    // Backups, used only if the reads above stop working: what YouTube draws in a visible tab
    tab = await openTab('https://www.youtube.com/');
    await randomDelay(2000, 3000);
    const sidebarOk = await waitForSidebar(tab.id);
    if (!sidebarOk) {
      fail('Backup: sidebar', 'Not found after 15s');
    } else {
      const sidebar = await expandAndReadSidebar(tab.id);
      sidebar.error
        ? fail('Backup: sidebar', sidebar.error)
        : pass('Backup: sidebar', `${sidebar.channels.length} channels with new videos`);
    }

    await closeTab(tab.id);
    tab = await openTab(testUrl + '/videos');
    await randomDelay(2000, 3000);

    const tResult = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const el = document.querySelector('ytd-rich-item-renderer');
        if (!el) return null;
        const a = el.querySelector('a.ytLockupMetadataViewModelTitle') || el.querySelector('a#video-title-link');
        return {
          count: document.querySelectorAll('ytd-rich-item-renderer').length,
          title: a ? a.textContent.trim().substring(0, 40) : null
        };
      }
    });
    const tData = tResult?.[0]?.result;
    tData?.title
      ? pass('Backup: channel page', `${tData.count} videos drawn, first "${tData.title}"`)
      : fail('Backup: channel page', tData ? 'Title not matched' : 'No videos drawn');

    const scraperResult = await injectScraper(tab.id);
    scraperResult?.items?.length > 0
      ? pass('Backup: scraper', `${scraperResult.items.length} videos extracted`)
      : fail('Backup: scraper', `${scraperResult?.items?.length || 0} items`);
  } catch (err) {
    fail('Error', err.message);
  } finally {
    if (tab) await closeTab(tab.id);
    userTabId = null;
  }

  return { results, passed: results.every(r => r.status !== 'fail') };
}

// --- Lifecycle ---

chrome.runtime.onInstalled.addListener(async () => {
  await storePublishedDates().catch(err => console.warn('[vInder] Dates not saved:', err.message));
  await reconcileData().catch(err => console.warn('[vInder] Tidy-up failed:', err.message));
  console.log('[vInder] Installed — use Scan button to run');
  fillInLengths().catch(err => console.warn('[vInder] Filling in lengths failed:', err.message));
});

chrome.runtime.onStartup.addListener(async () => {
  await reconcileData().catch(err => console.warn('[vInder] Tidy-up failed:', err.message));
  fillInLengths().catch(err => console.warn('[vInder] Filling in lengths failed:', err.message));
});

chrome.action.onClicked.addListener(async (tab) => {
  await chrome.sidePanel.open({ windowId: tab.windowId });
});

// --- Message handler ---

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'RUN_NOW') {
    runScrape().then(() => sendResponse({ success: true })).catch(() => sendResponse({ success: false }));
    return true;
  }
  if (message.action === 'STOP_SCAN') {
    scrapeAborted = true;
    forceCloseAllScrapeTabs();
    sendResponse({ inProgress: scrapeInProgress });
    return false;
  }
  if (message.action === 'GET_SCRAPE_STATUS') {
    sendResponse({ inProgress: scrapeInProgress });
    return false;
  }
  if (message.action === 'REFRESH_WATCHED') {
    refreshWatched().then(r => sendResponse({ updated: r.updated })).catch(e => sendResponse({ error: e.message }));
    return true;
  }
  if (message.action === 'PUSH_TO_PLAYLIST') {
    const { videos, playlistName } = message;
    pushToYouTubePlaylist(videos, playlistName).then(r => sendResponse(r)).catch(e => sendResponse({ error: e.message }));
    return true;
  }
  if (message.action === 'STOP_PUSH') {
    pushAborted = true;
    closeTabs([...pushTabs]);
    sendResponse({ inProgress: pushInProgress });
    return false;
  }
  if (message.action === 'GET_PUSH_STATUS') {
    sendResponse({ inProgress: pushInProgress });
    return false;
  }
  if (message.action === 'TIDY_DATA') {
    (async () => {
      const tidied = await reconcileData();
      const lengths = await fillInLengths().catch(err => ({ error: err.message }));
      return { ...tidied, lengths };
    })().then(r => sendResponse(r)).catch(e => sendResponse({ error: e.message }));
    return true;
  }
  if (message.action === 'RUN_DIAGNOSTICS') {
    runDiagnostics().then(r => sendResponse(r)).catch(e => sendResponse({ results: [{ status: 'fail', label: 'Error', value: e.message }], passed: false }));
    return true;
  }
  if (message.action === 'DETECT_ACCOUNTS') {
    detectYouTubeAccounts().then(async r => {
      await updateSettings(s => {
        if (!r.accounts?.length) return {}; // the menu couldn't be read: keep what's known
        s.accountNames = r.accounts;
        // Preserve confirmed name if it still exists in the new list; update its index.
        // This prevents re-runs of Detect from losing the user's selection.
        if (s.confirmedAccountName) {
          const match = r.accounts.find(a => a.name === s.confirmedAccountName);
          if (match) {
            s.accountIndex = match.index; // refresh index in case it shifted
          } else {
            s.confirmedAccountName = null; // account no longer detected — reset
            s.accountIndex = 0;
          }
        } else {
          s.accountIndex = 0;
        }
        return s;
      });
      sendResponse(r);
    }).catch(e => sendResponse({ error: e.message }));
    return true;
  }
  if (message.action === 'CONFIRM_ACCOUNT') {
    confirmAccount(message.selectedIndex ?? null).then(r => sendResponse(r)).catch(e => sendResponse({ error: e.message }));
    return true;
  }
});

async function detectYouTubeAccounts() {
  // Open ONE tab (active YouTube session) and read all accounts from the Switch Account menu.
  // ?authuser=N probing is unreliable in Chrome extension tabs — all URLs open as the active session.
  let tab = null;
  await rememberUserTab();
  try {
    tab = await openTab('https://www.youtube.com/');
    await randomDelay(2500, 3000);

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: async () => {
        const GOOGLE_PHOTO = ['ggpht', 'googleusercontent'];
        const accounts = [];

        const avatarBtn = document.querySelector('#avatar-btn');
        if (!avatarBtn) return accounts;

        avatarBtn.click();
        await new Promise(r => setTimeout(r, 1200));

        // Click "Switch account" to expand the full account list
        const switchItem = Array.from(document.querySelectorAll('ytd-account-item-renderer, ytd-compact-link-renderer'))
          .find(el => el.textContent.trim().toLowerCase() === 'switch account');
        if (switchItem) {
          switchItem.click();
          await new Promise(r => setTimeout(r, 1000));
        }

        // Read every account item in order
        for (const item of document.querySelectorAll('ytd-account-item-renderer')) {
          const photoUrl = item.querySelector('yt-img-shadow')?.getAttribute('src')
                       || item.querySelector('img')?.src || '';
          if (!GOOGLE_PHOTO.some(d => photoUrl.includes(d))) continue;
          const name = Array.from(item.querySelectorAll('yt-formatted-string'))
            .map(el => el.textContent.trim())
            .find(t => t && t.length < 60 && !t.startsWith('@') && !/^\d|subscriber/i.test(t));
          if (name && !accounts.find(a => a.name === name)) {
            accounts.push({ index: accounts.length, name, photoUrl });
          }
        }

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, keyCode: 27 }));
        return accounts;
      }
    });

    return { accounts: results?.[0]?.result || [] };
  } finally {
    if (tab) await closeTab(tab.id);
  }
}

async function confirmAccount(selectedIndex) {
  const settings = await getSettings();
  const accountNames = settings.accountNames || [];

  if (!accountNames.length) return { name: null };

  // selectedIndex comes directly from the visually-selected card in the UI (most reliable source).
  // Fall back to stored accountIndex only if the UI didn't provide one.
  const idx = selectedIndex ?? settings.accountIndex ?? 0;
  const targetAccount = accountNames.find(a => a.index === idx) || accountNames[0];
  if (!targetAccount) return { name: null };

  await updateSettings({ accountIndex: targetAccount.index, confirmedAccountName: targetAccount.name });

  return { name: targetAccount.name, authuser: targetAccount.index };
}
