// Reads YouTube's embedded page data, so channels can be scanned without opening tabs.
// Loaded by background.js (importScripts) and by the tests (require).

// The JSON YouTube puts in every page as `var ytInitialData = {...};`
function extractInitialData(html) {
  const match = html && html.match(/var ytInitialData = (\{.*?\});<\/script>/s);
  if (!match) return null;
  try { return JSON.parse(match[1]); } catch (e) { return null; }
}

// First value found for `key` anywhere inside `node`
function findKey(node, key, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 25) return undefined;
  if (Object.prototype.hasOwnProperty.call(node, key)) return node[key];
  for (const child of Object.values(node)) {
    const found = findKey(child, key, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

function textOf(t) {
  if (!t) return '';
  if (typeof t === 'string') return t;
  return t.content || t.simpleText || (t.runs || []).map(r => r.text).join('') || '';
}

// A thumbnail badge's text, if it's a length ("4:05", "1:02:47"), not "LIVE" or "Upcoming"
function durationText(text) {
  const t = (text || '').trim();
  return /^\d{1,3}(:\d{2}){1,2}$/.test(t) ? t : '';
}

// 3767 -> "1:02:47", 245 -> "4:05"
function formatLength(seconds) {
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

// A video's length from its own watch page. '' while live or upcoming (YouTube says 0),
// null if the page doesn't describe this video (removed, private, or a consent page).
function parseVideoLength(html, videoId) {
  const at = html ? html.indexOf(`"videoDetails":{"videoId":"${videoId}"`) : -1;
  if (at < 0) return null;
  const match = html.slice(at, at + 5000).match(/"lengthSeconds":"(\d+)"/);
  if (!match) return null;
  return Number(match[1]) > 0 ? formatLength(Number(match[1])) : '';
}

// Turns the text under a video ("597K views • 3 days ago", "Streamed 10 months ago",
// "Scheduled for 12/21/26, 7:30 AM", "75 watching") into the label the queue keeps.
function timeLabel(parts) {
  const timePart = [...parts].reverse().find(p => /\bago\b|Scheduled for|Premieres|Streamed/i.test(p))
    || (parts.length > 1 ? parts[parts.length - 1] : parts[0] || '');
  return timePart.replace(/^Streamed\s+/i, '').trim();
}

// Newer layout: lockupViewModel
function lockupToItem(lockup, pageType) {
  const videoId = lockup.contentId;
  if (!videoId || (lockup.contentType && !/VIDEO/.test(lockup.contentType))) return null;
  const md = lockup.metadata?.lockupMetadataViewModel || {};
  const parts = (md.metadata?.contentMetadataViewModel?.metadataRows || [])
    .flatMap(r => r.metadataParts || [])
    .map(p => p.accessibilityLabel || textOf(p.text))
    .filter(Boolean);
  const thumb = lockup.contentImage?.thumbnailViewModel || {};
  const sources = thumb.image?.sources || [];
  const badges = (thumb.overlays || [])
    .flatMap(o => o.thumbnailBottomOverlayViewModel?.badges || o.thumbnailOverlayBadgeViewModel?.thumbnailBadges || [])
    .map(b => b.thumbnailBadgeViewModel || {});
  const isLive = badges.some(b => /LIVE/.test(b.badgeStyle || '') || /^LIVE$/i.test(b.text || ''))
    || parts.some(p => /watching( now)?$/i.test(p) && !/waiting/i.test(p));
  const isStreamed = parts.some(p => /^Streamed\b/i.test(p));
  const percent = findKey(thumb.overlays, 'startPercent');
  const duration = isLive ? '' : badges.map(b => durationText(b.text)).find(Boolean) || '';
  return {
    videoId,
    title: textOf(md.title) || 'Untitled',
    thumbnail: sources.length ? sources[sources.length - 1].url : '',
    publishedLabel: isLive ? '' : timeLabel(parts),
    url: 'https://www.youtube.com/watch?v=' + videoId,
    type: (pageType === 'streams' || isLive || isStreamed) ? 'stream' : 'video',
    isLive,
    watchedPercent: percent > 0 ? Math.round(percent) : 0,
    duration
  };
}

// Older layout: videoRenderer
function videoRendererToItem(v, pageType) {
  if (!v.videoId) return null;
  const published = textOf(v.publishedTimeText);
  const isLive = (v.badges || []).some(b => /LIVE/.test(b.metadataBadgeRenderer?.style || ''))
    || (v.thumbnailOverlays || []).some(o => o.thumbnailOverlayTimeStatusRenderer?.style === 'LIVE');
  let label = published.replace(/^Streamed\s+/i, '').trim();
  const start = Number(v.upcomingEventData?.startTime);
  if (start) label = 'Scheduled for ' + new Date(start * 1000).toISOString();
  const percent = findKey(v.thumbnailOverlays, 'percentDurationWatched');
  const thumbs = v.thumbnail?.thumbnails || [];
  const duration = isLive ? '' : durationText(textOf(v.lengthText))
    || (v.thumbnailOverlays || []).map(o => durationText(textOf(o.thumbnailOverlayTimeStatusRenderer?.text))).find(Boolean) || '';
  return {
    videoId: v.videoId,
    title: textOf(v.title) || 'Untitled',
    thumbnail: thumbs.length ? thumbs[thumbs.length - 1].url : '',
    publishedLabel: isLive ? '' : label,
    url: 'https://www.youtube.com/watch?v=' + v.videoId,
    type: (pageType === 'streams' || isLive || /^Streamed\b/i.test(published)) ? 'stream' : 'video',
    isLive,
    watchedPercent: percent > 0 ? Math.round(percent) : 0,
    duration
  };
}

// Videos from a channel's /videos or /streams page.
// trusted: the page was read properly, so an empty list really means no videos
// (a channel without a Live tab is sent to its home page instead).
function parseChannelPage(html, pageType) {
  const data = extractInitialData(html);
  const tabs = data?.contents?.twoColumnBrowseResultsRenderer?.tabs;
  if (!Array.isArray(tabs)) return { items: [], trusted: false };

  const selected = tabs.find(t => t.tabRenderer?.selected)?.tabRenderer;
  const selectedUrl = selected?.endpoint?.commandMetadata?.webCommandMetadata?.url || '';
  if (!selected || !selectedUrl.endsWith('/' + pageType)) return { items: [], trusted: true, missingTab: true };

  const contents = selected.content?.richGridRenderer?.contents
    || findKey(selected.content, 'contents')
    || [];
  const items = [];
  const seen = new Set();
  for (const entry of contents) {
    const c = entry.richItemRenderer?.content || entry;
    const item = c.lockupViewModel ? lockupToItem(c.lockupViewModel, pageType)
      : c.videoRenderer ? videoRendererToItem(c.videoRenderer, pageType)
      : null;
    if (item && !seen.has(item.videoId)) {
      seen.add(item.videoId);
      items.push(item);
    }
  }
  return { items, trusted: true };
}

// Subscribed channels from the /youtubei/v1/guide answer: the same list as the sidebar,
// including the ones behind "Show more". A dot means new videos, a badge means live.
function parseGuide(json) {
  const entries = [];
  const visit = (node, inSubs) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(n => visit(n, inSubs)); return; }
    if (node.guideSubscriptionsSectionRenderer) { visit(node.guideSubscriptionsSectionRenderer.items, true); return; }
    if (!inSubs) { Object.values(node).forEach(n => visit(n, false)); return; }
    if (node.guideCollapsibleEntryRenderer) { visit(node.guideCollapsibleEntryRenderer.expandableItems, true); return; }
    if (node.guideEntryRenderer) entries.push(node.guideEntryRenderer);
  };
  visit(json, false);

  const channels = [];
  const seen = new Set();
  let withStyle = 0;
  for (const e of entries) {
    const browse = e.navigationEndpoint?.browseEndpoint;
    if (!browse?.browseId || !/^UC/.test(browse.browseId)) continue; // skips "Show more", "All subscriptions"
    const path = browse.canonicalBaseUrl || ('/channel/' + browse.browseId);
    if (seen.has(path)) continue;
    seen.add(path);
    if (e.presentationStyle) withStyle++;
    const isLive = !!e.badges?.liveBroadcasting;
    const hasNew = /NEW_CONTENT/.test(e.presentationStyle || '');
    if (!isLive && !hasNew) continue;
    channels.push({
      channelName: textOf(e.formattedTitle) || e.accessibility?.accessibilityData?.label || path.replace(/^\//, ''),
      channelUrl: 'https://www.youtube.com' + path,
      channelId: path.replace(/^\//, ''),
      isLiveChannel: isLive
    });
  }
  return {
    channels,
    totalEntries: seen.size,
    liveCount: channels.filter(c => c.isLiveChannel).length,
    // Every entry said whether it has new videos, so "no dots" can be believed
    readable: seen.size > 0 && withStyle === seen.size
  };
}

// One page of a playlist from /youtubei/v1/browse. missing: YouTube says it doesn't exist
// (any more). videoIds: the playlist's own videos on this page, without YouTube's suggestions
// below them. next: token for the page after this one, or null at the end.
function parsePlaylist(json, playlistId) {
  const missing = !json?.contents && (json?.alerts || []).some(a => a.alertRenderer?.type === 'ERROR');
  const videoIds = new Set();
  let next = null;
  // A lockup holds several links to its video; only the one for the row itself names the playlist
  const videoIn = (node) => {
    const lockup = node?.lockupViewModel;
    return node?.playlistVideoRenderer?.videoId
      || (lockup?.contentId && findKey(lockup.rendererContext, 'watchEndpoint')?.playlistId === playlistId && lockup.contentId)
      || null;
  };
  const visit = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 25) return;
    const children = Object.values(node);
    const videos = children.map(videoIn).filter(Boolean);
    videos.forEach(id => videoIds.add(id));
    if (videos.length) {
      // The suggestions have a "more" of their own, so only take the one listed with the videos
      const more = children.find(c => c?.continuationItemViewModel || c?.continuationItemRenderer);
      next = findKey(more, 'continuationCommand') && findKey(more, 'token') || next;
    }
    children.forEach(child => { if (!videoIn(child)) visit(child, depth + 1); });
  };
  // Pages after the first come as items to append
  visit(json?.onResponseReceivedActions || json?.contents, 0);
  return { missing, videoIds, next };
}

if (typeof module !== 'undefined') {
  module.exports = { extractInitialData, parseChannelPage, parseGuide, parsePlaylist, timeLabel, durationText, formatLength, parseVideoLength };
}
