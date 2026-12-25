// Made-up YouTube data in the shapes parsers.js reads. No real channels or videos.
const page = data => `<html><script>var ytInitialData = ${JSON.stringify(data)};</script></html>`;

const badge = (text, badgeStyle = 'THUMBNAIL_OVERLAY_BADGE_STYLE_DEFAULT') =>
  ({ thumbnailBadgeViewModel: { text, badgeStyle } });

// A video in the newer layout
function lockup(videoId, { title = `Video ${videoId}`, meta = ['1K views', '2 days ago'], badges = [badge('4:05')], percent } = {}) {
  return {
    lockupViewModel: {
      contentId: videoId,
      contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
      contentImage: { thumbnailViewModel: {
        image: { sources: [{ url: 'https://i.example/small.jpg' }, { url: 'https://i.example/big.jpg' }] },
        overlays: [{ thumbnailBottomOverlayViewModel: {
          badges,
          ...(percent ? { progressBar: { thumbnailOverlayProgressBarViewModel: { startPercent: percent } } } : {})
        } }]
      } },
      metadata: { lockupMetadataViewModel: {
        title: { content: title },
        metadata: { contentMetadataViewModel: { metadataRows: [{ metadataParts: meta.map(content => ({ text: { content } })) }] } }
      } }
    }
  };
}

// A channel's /videos or /streams page
function channelPage(pageType, videos, selected = pageType) {
  const tab = name => ({ tabRenderer: {
    selected: name === selected,
    endpoint: { commandMetadata: { webCommandMetadata: { url: `/@test/${name}` } } },
    ...(name === selected ? { content: { richGridRenderer: { contents: videos.map(content => ({ richItemRenderer: { content } })) } } } : {})
  } });
  return page({ contents: { twoColumnBrowseResultsRenderer: { tabs: ['featured', 'videos', 'streams'].map(tab) } } });
}

function guideEntry(handle, { style = 'GUIDE_ENTRY_PRESENTATION_STYLE_NEW_CONTENT', live = false, browseId = `UC${handle}` } = {}) {
  return { guideEntryRenderer: {
    formattedTitle: { simpleText: `Channel ${handle}` },
    navigationEndpoint: { browseEndpoint: { browseId, canonicalBaseUrl: `/@${handle}` } },
    ...(style ? { presentationStyle: style } : {}),
    ...(live ? { badges: { liveBroadcasting: true } } : {})
  } };
}

const NOTHING_NEW = 'GUIDE_ENTRY_PRESENTATION_STYLE_NONE';

const guide = (entries, more = []) => ({ items: [
  { guideSectionRenderer: { items: [guideEntry('not-subscribed')] } },
  { guideSubscriptionsSectionRenderer: { items: [
    ...entries,
    { guideCollapsibleEntryRenderer: { expandableItems: more } }
  ] } }
] });

const playlistRow = (videoId, playlistId) => ({ lockupViewModel: {
  contentId: videoId,
  rendererContext: { commandContext: { onTap: { innertubeCommand: { watchEndpoint: { videoId, playlistId } } } } }
} });
const continuation = token => ({ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token } } } });

// One page of a playlist, as YouTube answers it
function playlistPage(playlistId, videoIds, { next, first = true, suggestions = [] } = {}) {
  const rows = [...videoIds.map(id => playlistRow(id, playlistId)), ...(next ? [continuation(next)] : [])];
  if (!first) return { onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: rows } }] };
  return { contents: { sections: [
    { itemSectionRenderer: { contents: rows } },
    { itemSectionRenderer: { contents: [...suggestions.map(id => playlistRow(id, 'RDother')), continuation('more-suggestions')] } }
  ] } };
}

module.exports = { page, badge, lockup, channelPage, guide, guideEntry, NOTHING_NEW, playlistPage };
