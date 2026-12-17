# vInder

Swipe through new videos from your YouTube subscriptions. Tinder-style — keep it, skip it, or save it for later. Push your queue directly to a YouTube playlist when you're ready to watch.

<p align="center">
  <img src="screenshots/swipe.png" width="30%" alt="Swipe view" />
  &nbsp;&nbsp;
  <img src="screenshots/queue.png" width="30%" alt="Queue list" />
  &nbsp;&nbsp;
  <img src="screenshots/settings.png" width="30%" alt="Settings" />
</p>

## What it does

1. **Scan** — opens your YouTube subscriptions sidebar and finds channels with new content, then scrapes their latest videos
2. **Swipe** — cards show each new video; swipe right (keep) or left (skip); save for later
3. **Push** — sends your kept videos to a YouTube playlist under your chosen account

## Install

Chrome Web Store link coming soon. For now, sideload:

1. Clone or download this repo
2. Go to `chrome://extensions`
3. Enable **Developer mode** (top right)
4. Click **Load unpacked** and select this folder

**Tested on:** Brave and Chrome · Windows 10

## Setup

1. Click the vInder toolbar icon to open the side panel
2. Go to **Settings → YouTube account** and click **Detect** to find your accounts
3. Select the account/channel you want playlists created under and click **Confirm**
4. Set your **Max video age** (how far back to look)
5. Hit **Scan Now** — vInder will open a YouTube tab, read your subscriptions, and queue new videos

## Keyboard shortcuts

| Key | Action |
|---|---|
| `→` or `W` | Watch (save for later) |
| `←` or `X` | Ignore |
| `↓` or `S` | Skip |
| `↑` or `Z` | Undo |
| `Shift` + `←` or `Shift` + `X` | Ignore everything left from this channel |
| `L` | List view |
| `C` | Clear menu |

## Clearing the backlog

Press **C** (or **Clear...** at the bottom of the panel) to clear videos in bulk: watched, older than a number of days, from the current channel, streams, or everything. Each option shows how many videos it would remove, and **Undo** (or `↑`) brings them back in one step. Clearing only affects vInder's queue, not YouTube.

A video counts as watched at 90% or more. vInder reads this from the progress bars on channel pages and from the first page of your YouTube history, checked at the start of each scan or when you click **Check YouTube history**. To keep watched videos out of the queue altogether, turn on **Hide videos I've already watched** in Settings.

## Permissions

| Permission | Why |
|---|---|
| `tabs` | Opens YouTube tabs to read subscriptions and scrape channel pages |
| `scripting` | Runs scripts inside YouTube tabs to read page content and call the YouTube API |
| `cookies` | Reads your YouTube session cookie to authenticate API calls |
| `webRequest` | Captures YouTube's own request headers (needed to route API calls to the right channel account) |
| `storage` | Saves your queue, settings, and scan history locally |
| `sidePanel` | Displays the vInder UI in Chrome's side panel |
| `alarms` | Schedules periodic background scans |

**Your data never leaves your device.** vInder reads your YouTube session and makes API calls on your behalf — everything stays between your browser and YouTube's servers.

## Notes

- Requires you to be logged into YouTube in Chrome
- Brand/delegated channels (e.g. a separate YouTube channel under your Google account) are supported — use **Detect** to find and confirm the right one
- Scan opens a YouTube tab briefly; this is normal
- YouTube rate-limits aggressive scanning — vInder adds random delays between requests to stay under the radar

## Disclaimer

vInder relies on scraping YouTube's page structure (DOM selectors) and its internal InnerTube API, neither of which are officially supported for third-party use. **YouTube can change its layout or API at any time without notice**, which may break scanning, account detection, or playlist creation until the extension is updated.

This is an unofficial tool, not affiliated with or endorsed by YouTube or Google. Use it at your own discretion.

## Tips

If vInder saves you time, you can buy me a coffee — it goes toward future projects like this one: **[ko-fi.com/biblitzer](https://ko-fi.com/biblitzer)**

No subscription, no paywall — vInder is and will stay free.
