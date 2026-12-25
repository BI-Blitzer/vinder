# vInder

Swipe through new videos from your YouTube subscriptions. Tinder-style — watch it, ignore it, or skip it for later, by key, click, touch or voice. Push your queue directly to a YouTube playlist when you're ready to watch.

<p align="center">
  <img src="screenshots/swipe.png" width="30%" alt="Swipe view" />
  &nbsp;&nbsp;
  <img src="screenshots/queue.png" width="30%" alt="Queue list" />
  &nbsp;&nbsp;
  <img src="screenshots/settings.png" width="30%" alt="Settings" />
</p>

## What it does

1. **Scan** — reads your YouTube subscriptions to find channels with new content, then reads their latest videos, without taking you away from the tab you're on
2. **Swipe** — cards show each new video with its length, age and how much you've watched; swipe right to watch, left to ignore, or down to come back to it later
3. **Push** — sends the videos in Watch Later (all, or the ones you select) to a YouTube playlist under your chosen account. The same playlist is used every time, and videos already in it aren't added twice. Each one is cleared from Watch Later once YouTube confirms it was added; any that fail stay in the list so you can try again

## What's new in 1.2

**1.2.1:** videos already in your playlist are now recognised, however long the playlist is (1.2.0 could add them again). Voice control accepts words said more slowly, and the teaching page tells you when a word went on too long.

- **One playlist for every push**, instead of a new one each time
- **Favourite channels** (`F`) come first in the queue and in scans
- **Mute a channel** (`M`) without unsubscribing
- **Queue sorting** by date, channel, length or live first
- **Swiping** on touch screens and with a pen
- **Back up and restore** your queue, Watch Later and settings

## What's new in 1.1

**1.1.1:** videos are cleared from Watch Later once they've been added to your YouTube playlist; any that fail stay so you can retry.

- **Voice control**: say "right", "left", "down" or "up" (or teach it "skip" and "undo"), hold-to-talk or hands-free, with a voice test under Diagnostics
- **Video lengths** on cards, the queue list and Watch Later, filled in for videos you'd already queued
- **Clear menu** (`C`) to clear the backlog in bulk, with one-step undo
- **Arrow-key shortcuts** to get through the queue faster
- **Watched videos** detected from YouTube's progress bars and your history, with an option to hide them
- **Real ages**: publish dates are stored and ages are worked out from today's date
- **Fewer tabs**: channel pages are read with no tab at all
- **Tidy-up** of stored data after each scan, or on demand from Settings

## Install

Chrome Web Store link coming soon. For now, sideload:

1. Clone or download this repo
2. Go to `chrome://extensions`
3. Enable **Developer mode** (top right)
4. Click **Load unpacked** and select this folder

In Brave, use `brave://extensions` instead.

**To update:** pull or download the new version, then click the reload arrow on vInder's card on the extensions page. Reopening the side panel isn't enough: the part that scans keeps running the old version until it's reloaded, and vInder says so if it notices.

**Tested on:** Brave and Chrome · Windows 10 and 11

## Setup

1. Click the vInder toolbar icon to open the side panel
2. Go to **Settings → YouTube account** and click **Detect** to find your accounts
3. Select the account/channel you want playlists created under and click **Confirm**
4. Set your **Max video age** (how far back to look)
5. Hit **Scan Now** — vInder reads your subscriptions and queues new videos

## Keyboard shortcuts

| Key | Action |
|---|---|
| `→` or `W` | Watch: add to Watch Later |
| `←` or `X` | Ignore: never show again |
| `↓` or `S` | Skip: come back to it later |
| `↑` or `Z` | Undo: take back the last one |
| `Shift` + `←` or `Shift` + `X` | Ignore everything left from this channel |
| `F` | Favourite this channel, or stop favouriting it |
| `M` | Mute this channel |
| `L` | List view |
| `C` | Clear menu |
| `V` | Voice: hold to talk, tap to switch hands-free on or off |

On a touch screen or with a pen, swipe the card in the same directions as the arrow keys: right to watch, left to ignore, down to skip, up to undo. The card shows what will happen before you let go.

## Favourites, muting and order

- **Favourite** a channel with the star on its card or `F`. Its videos always come first, and scans read it first.
- **Mute** a channel with the speaker button on its card or `M`. Its videos are hidden and scans leave it out, but you stay subscribed on YouTube. **Undo** brings it straight back.
- **Order**, at the top of the list view (`L`), sorts the queue: as found, newest, oldest, by channel, shortest, longest or live first.

Both channel lists are in **Settings**, where you can remove a channel from either one.

## Your YouTube playlist

The first push creates a playlist with the name set in **Settings**, and later pushes add to it. vInder keeps a separate one for each YouTube channel you push from. To begin another, click **Start a new one** in Settings or change the playlist name. If you delete the playlist on YouTube, the next push creates a new one.

Before adding anything, vInder reads the whole playlist to see what's already there; a long one takes a few seconds. If YouTube doesn't return all of it, the push still goes ahead and the **Push log** in Settings says that some videos may be added twice.

## Backup

**Back up** in Settings saves your queue, Watch Later, reviewed videos and settings (favourite and muted channels included) to a file. **Restore...** replaces what's in vInder with what's in the file, after asking you to confirm. The file doesn't include your YouTube account, which playlist you were using, or taught voice words, so set those up again on a new computer.

## Voice control

Hold **V** (or the microphone button) and say a word, or tap it to leave voice on until you tap again or say "stop".

| Say | Action |
|---|---|
| "right" or "yes" | **Watch**: add to Watch Later (same as `W` / `→`) |
| "left" or "no" | **Ignore**: never show again (same as `X` / `←`) |
| "down", or "skip" once taught | **Skip**: come back to it later (same as `S` / `↓`) |
| "up", or "undo" once taught | **Undo**: take back the last one (same as `Z` / `↑`) |
| "stop" | Turn hands-free off |

You don't need to remember these: while vInder is listening, the bar under the cards lists each action with the words for it, and after each word it shows what it did, for example `"right" → Watch · <video title>`. The same list is in **Settings** under Voice control.

The first time, a tab opens to ask for the microphone, because browsers can't ask from a side panel. Hands-free waits for about a second of quiet before the first word, so nearby conversation mostly gets ignored. Words that sound alike can still trigger a command ("know" for "no", "yeah" for "yes"); say "up" to undo. Voice turns itself off when the panel is closed or hidden.

### Teaching it "skip" and "undo"

The bundled model only knows a short list of words, and "skip" and "undo" aren't on it. To use them, open **Settings**, click **Teach "skip" and "undo"**, and say each word three times. You also say "yes" three times, because "skip" sounds a lot like it to the model. It learns the voice that taught it, so other people may need to use "down" and "up", and "yes" will work less well for them. **Forget my words** on the same page undoes it.

### Checking that it works

Open **Settings** and click **Run Voice Test** under Diagnostics. It checks that the microphone is allowed, connected and not drowned out by background noise, then asks you to say each command. For each one it shows what vInder heard and confirms that the action is saved and can be undone, using a made-up video, so your queue isn't changed. "Works while you hold V" means a word was understood, but not clearly enough for hands-free.

Speech is recognised on your device by a small bundled model (about 7 MB, works offline). Sound is never recorded or sent anywhere. Taught words are kept as numbers describing how they sound, not as audio, in the browser's local storage.

## Clearing the backlog

Press **C** (or **Clear...** at the bottom of the panel) to clear videos in bulk: watched, older than a number of days, from the current channel, streams, or everything. Each option shows how many videos it would remove, and **Undo** (or `↑`) brings them back in one step. Clearing only affects vInder's queue, not YouTube.

YouTube only shows rough ages such as "3 days ago", so vInder works out the publish date when it finds a video and stores it. Ages, and the "older than" option, are then checked against today's date, however long a video sits in the queue.

## How scanning works

Channel pages are read directly, with no tab at all. Your subscriptions need one YouTube tab, opened in the background (you'll see it appear in the tab strip and close again) so vInder can ask YouTube which channels have new videos for the account you're signed in as. Pushing to a playlist works the same way.

Tabs only come to the front as a backup: if YouTube's answer can't be read, vInder shows the tab and reads the page the way it's drawn, because YouTube only draws pages in a visible tab. The scan history in Settings says when a page needed this. **Detect** accounts also uses a visible tab.

**Run YouTube Test** under Settings → Diagnostics checks each way of reading YouTube, background first, then the visible-tab backups.

vInder tidies its stored data after each scan and when the browser starts: it removes duplicates, videos already reviewed, and records of channels not seen for 60 days. Videos still waiting for review are never removed. **Tidy Up Stored Data** in Settings does the same on demand and says what it removed.

Videos queued or saved to Watch Later before vInder showed video lengths get them filled in at the same times, with no tabs opened: first from their channel's page, then one video page at a time for the rest (up to 150 per run, so a big backlog may take a few runs). A video whose length can't be found, such as one that was removed or is still live, is tried again after a week.

A video counts as watched at 90% or more. vInder reads this from the progress bars on channel pages and from the first page of your YouTube history, checked at the start of each scan or when you click **Check YouTube history**. To keep watched videos out of the queue altogether, turn on **Hide videos I've already watched** in Settings.

## Permissions

| Permission | Why |
|---|---|
| `tabs` | Opens a background YouTube tab to read subscriptions and push playlists, and visible tabs as a backup |
| `scripting` | Runs scripts inside YouTube tabs to read page content and call the YouTube API |
| `cookies` | Reads your YouTube session cookie to authenticate API calls |
| `webRequest` | Captures YouTube's own request headers (needed to route API calls to the right channel account) |
| `storage` | Saves your queue, settings, and scan history locally |
| `sidePanel` | Displays the vInder UI in Chrome's side panel |

**Your data never leaves your device.** vInder reads your YouTube session and makes API calls on your behalf — everything stays between your browser and YouTube's servers.

## Notes

- Requires you to be logged into YouTube in Chrome
- Brand/delegated channels (e.g. a separate YouTube channel under your Google account) are supported — use **Detect** to find and confirm the right one
- A scan opens one YouTube tab in the background and closes it again; this is normal
- YouTube rate-limits aggressive scanning — vInder adds random delays between requests to stay under the radar

## Development

There is no build step. With Node 22 or later, `npm test` runs the tests and `npm run check` checks that every script parses. Nothing needs installing: the tests run the extension's own scripts against a stand-in for the browser and made-up YouTube data (see `tests/helpers`).

## Third-party software

Voice control bundles [TensorFlow.js](https://github.com/tensorflow/tfjs) and its [speech-commands](https://github.com/tensorflow/tfjs-models/tree/master/speech-commands) model, both under the Apache 2.0 licence. See [voice/LICENSE-third-party.txt](voice/LICENSE-third-party.txt).

## Disclaimer

vInder relies on scraping YouTube's page structure (DOM selectors) and its internal InnerTube API, neither of which are officially supported for third-party use. **YouTube can change its layout or API at any time without notice**, which may break scanning, account detection, or playlist creation until the extension is updated.

This is an unofficial tool, not affiliated with or endorsed by YouTube or Google. Use it at your own discretion.

## Tips

If vInder saves you time, you can buy me a coffee — it goes toward future projects like this one: **[ko-fi.com/biblitzer](https://ko-fi.com/biblitzer)**

No subscription, no paywall — vInder is and will stay free.
