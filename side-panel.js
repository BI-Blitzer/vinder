let queue = [];
let currentIndex = 0;
let settingsVisible = false;
let listVisible = false;
let watchVisible = false;
let clearVisible = false;

let favourites = {}; // channelId -> name

// Newest last. Entries: { action, videoId, count, previous, addedToWatch }, or for a
// muted channel { action: 'muted', videoId, count, channel, previousPreference }
// Kept in session storage so closing the panel doesn't lose the undo.
const MAX_UNDO = 50;
let undoStack = [];

const cardContainer = document.getElementById('cardContainer');
const videoCard = document.getElementById('videoCard');
const emptyState = document.getElementById('emptyState');
const actionsBar = document.getElementById('actionsBar');
const queueBadge = document.getElementById('queueBadge');
const footerText = document.getElementById('footerText');
const settingsPanel = document.getElementById('settingsPanel');

const cardTypeBadge = document.getElementById('cardTypeBadge');
const cardTitle = document.getElementById('cardTitle');
const cardChannel = document.getElementById('cardChannel');
const cardPublished = document.getElementById('cardPublished');

// Swipes update the screen at once and save in the background. Saves, undos and
// queue reloads run one at a time, in the order they were asked for.
let lastTask = Promise.resolve();
function inOrder(task) {
  const run = lastTask.then(task);
  lastTask = run.catch(() => {});
  return run;
}

const saveError = document.getElementById('saveError');

// Like inOrder, for a change the screen already shows. If it can't be saved, says so and goes
// back to what is stored, with videoId (the card it was done on) as the current card.
function save(task, videoId) {
  saveError.classList.add('hidden');
  return inOrder(async () => {
    try {
      await task();
    } catch (err) {
      console.error('[vInder] Not saved:', err);
      saveError.textContent = /quota/i.test(err.message)
        ? 'Not saved: storage is full. Tidy Up Stored Data in Settings can make room.'
        : `Not saved: ${err.message}`;
      saveError.classList.remove('hidden');
      await refreshQueue(isWaiting(videoId) ? undefined : videoId);
    }
  });
}

// Whether a video is the current card or still to come
function isWaiting(videoId) {
  return queue.findIndex(item => item.videoId === videoId) >= currentIndex;
}

function loadQueue(resetPosition = true) {
  return inOrder(async () => {
    if (resetPosition) {
      queue = [];
      currentIndex = 0;
    }
    await refreshQueue();
  });
}

// Read the queue again. The current card stays, unless `videoId` names another one
// (null: whatever comes first).
async function refreshQueue(videoId) {
  const fresh = await getQueue();
  favourites = (await getSettings()).favouriteChannels;
  // Look up the current card only now: a key may have moved on while this was reading
  replaceQueue(fresh, videoId === undefined ? queue[currentIndex]?.videoId : videoId);
  updateUI();
}

// Swap in a fresh, sorted queue: first the videos passed this session, then `videoId` as
// the current card, then the rest. So a new order, or new videos that sort before the
// current one, never hide anything or bring a skipped video back.
function replaceQueue(fresh, videoId) {
  const byId = new Map(fresh.map(item => [item.videoId, item]));
  const at = queue.findIndex(item => item.videoId === videoId);
  const passed = queue.slice(0, at >= 0 ? Math.min(at, currentIndex) : currentIndex)
    .map(item => byId.get(item.videoId)).filter(Boolean);
  const current = byId.has(videoId) ? [byId.get(videoId)] : [];
  const placed = new Set([...passed, ...current]);
  queue = [...passed, ...current, ...fresh.filter(item => !placed.has(item))];
  currentIndex = passed.length;
}

function cardViewActive() {
  return !settingsVisible && !listVisible && !watchVisible && !clearVisible;
}

function updateUI() {
  const remaining = queue.length - currentIndex;
  queueBadge.textContent = remaining;
  footerText.textContent = `${remaining} item${remaining !== 1 ? 's' : ''} remaining`;
  document.getElementById('btnClearMenu').classList.toggle('hidden', remaining === 0);

  if (remaining === 0) {
    videoCard.classList.add('hidden');
    emptyState.classList.remove('hidden');
  } else {
    emptyState.classList.add('hidden');
    showCard(queue[currentIndex]);
  }
  actionsBar.classList.toggle('hidden', remaining === 0 || !cardViewActive());

  renderUndoBar();
  if (listVisible) renderQueueList();
  if (clearVisible) renderClearPanel();
}

// Length on a list thumbnail
const durationBadge = item => item.duration
  ? `<span class="duration-badge small">${escapeHtml(item.duration)}</span>` : '';

function showCard(item) {
  videoCard.classList.remove('hidden');
  showThumbnail(item);
  // Have the next few ready, so fast swiping doesn't outrun the images
  queue.slice(currentIndex + 1, currentIndex + 6).forEach(next => {
    new Image().src = thumbnailUrl(next);
  });

  cardTitle.textContent = item.title;
  cardChannel.textContent = item.channelName;
  renderCardAge(item);

  const favourite = !!favourites[item.channelId];
  btnFavourite.hidden = btnMute.hidden = !item.channelId;
  btnFavourite.textContent = favourite ? '\u2605' : '\u2606';
  btnFavourite.classList.toggle('on', favourite);
  btnFavourite.setAttribute('aria-pressed', favourite);
  btnFavourite.title = favourite ? 'Favourite channel: shown first. Click to remove (F)' : 'Show this channel first (F)';

  // Watched progress bar + badge
  const progress = document.getElementById('cardProgress');
  const watchedBadge = document.getElementById('cardWatchedBadge');
  if (item.watchedPercent > 0) {
    progress.style.width = item.watchedPercent + '%';
    progress.style.display = 'block';
  } else {
    progress.style.display = 'none';
  }
  watchedBadge.style.display = isWatched(item) ? 'block' : 'none';

  const duration = document.getElementById('cardDuration');
  duration.textContent = item.duration || '';
  duration.hidden = !item.duration;

  if (item.isLive) {
    cardTypeBadge.textContent = 'LIVE';
    cardTypeBadge.className = 'type-badge live';
  } else if (item.type === 'stream') {
    cardTypeBadge.textContent = 'STREAM';
    cardTypeBadge.className = 'type-badge stream';
  } else {
    cardTypeBadge.textContent = 'VIDEO';
    cardTypeBadge.className = 'type-badge video';
  }
}

function renderCardAge(item) {
  cardPublished.textContent = getPublishedText(item);
  cardPublished.title = item.publishedAt
    ? `Around ${new Date(item.publishedAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}`
    : '';
}

// Keep ages right while the panel stays open
setInterval(() => {
  if (currentIndex >= queue.length) return;
  renderCardAge(queue[currentIndex]);
  queueListPanel.querySelectorAll('.queue-list-item').forEach(el => {
    const item = queue[el.dataset.index];
    if (item) el.querySelector('.queue-list-age').textContent = getPublishedText(item);
  });
  if (clearVisible) renderClearPanel();
}, 60000);

function thumbnailUrl(item) {
  return item.thumbnail || `https://i.ytimg.com/vi/${item.videoId}/hqdefault.jpg`;
}

// Uses a new <img> per video: reusing one keeps the old picture up until the next loads
function showThumbnail(item) {
  const current = document.getElementById('cardThumbnail');
  if (current.dataset.videoId === item.videoId) return;
  const img = new Image();
  img.id = 'cardThumbnail';
  img.alt = 'thumbnail';
  img.dataset.videoId = item.videoId;
  img.onerror = () => {
    img.onerror = null;
    img.src = `https://i.ytimg.com/vi/${item.videoId}/hqdefault.jpg`;
  };
  img.src = thumbnailUrl(item);
  current.replaceWith(img);
}

// Animates a copy of the card away, so the real one can show the next video at once
function flyAway(animClass) {
  document.querySelector('.card-ghost')?.remove();
  const draggedTo = videoCard.style.transform; // when swiped by hand, carry on from there
  videoCard.style.transition = 'none'; // the next card is simply there, it doesn't slide in
  resetDrag();
  const { left, top, width } = videoCard.getBoundingClientRect();
  const ghost = videoCard.cloneNode(true);
  ghost.removeAttribute('id');
  ghost.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
  ghost.classList.add('card-ghost');
  Object.assign(ghost.style, { left: `${left}px`, top: `${top}px`, width: `${width}px` });
  ghost.style.transition = 'none';
  ghost.style.transform = draggedTo;
  document.body.appendChild(ghost);
  void ghost.offsetWidth; // start the transition from the card's position
  videoCard.style.transition = ghost.style.transition = '';
  ghost.style.transform = '';
  ghost.classList.add(animClass);
  setTimeout(() => ghost.remove(), 300);
}

let undosPending = 0;

function handleAction(action) {
  // An undo is about to bring back another card; act on that one, not this one
  if (undosPending > 0) { lastTask.then(() => handleAction(action)); return; }
  if (currentIndex >= queue.length) return;

  const item = queue[currentIndex];
  flyAway(action === 'watched' ? 'swipe-right'
        : action === 'ignored' ? 'swipe-left'
        : 'swipe-down');
  currentIndex++;
  updateUI();

  return save(async () => {
    pushUndo(await saveAction(item, action));
    // Swiped just after one that couldn't be saved, whose return brought this one back too
    if (isWaiting(item.videoId)) await refreshQueue();
  }, item.videoId);
}

// Returns the undo entry, for revertAction
async function saveAction(item, action) {
  const addedToWatch = action === 'watched' && await addToWatchLater(item);
  let previous;
  try {
    previous = await markItems([item.videoId], action);
  } catch (err) {
    if (addedToWatch) await removeFromWatchLater([item.videoId]);
    throw err;
  }
  return { action, videoId: item.videoId, count: 1, previous, addedToWatch };
}

async function revertAction(entry) {
  if (entry.action === 'muted') {
    await setChannelPreference(entry.channel, entry.previousPreference);
    if (settingsVisible) loadSettings();
    return;
  }
  await restoreItems(entry.previous);
  if (entry.addedToWatch) await removeFromWatchLater([entry.videoId]);
}

function pushUndo(entry) {
  undoStack.push(entry);
  undoStack = undoStack.slice(-MAX_UNDO);
  chrome.storage.session.set({ undoStack });
  renderUndoBar();
}

function undoLast() {
  undosPending++;
  return save(async () => {
    if (undoStack.length === 0) return;
    const last = undoStack.at(-1);
    await revertAction(last);
    undoStack.pop();
    chrome.storage.session.set({ undoStack });
    if (last.addedToWatch && watchVisible) renderWatchLater();

    // Reload from storage so the restored videos reappear, back on the same card
    await refreshQueue(last.videoId);
  }).finally(() => { undosPending--; });
}

// After a bulk clear or a mute, offer undo until the next action
function renderUndoBar() {
  const last = undoStack[undoStack.length - 1];
  const show = last?.action === 'cleared' || last?.action === 'muted';
  document.getElementById('undoBar').classList.toggle('hidden', !show);
  if (show) {
    const videos = `${last.count} video${last.count !== 1 ? 's' : ''}`;
    document.getElementById('undoBarText').textContent = last.action === 'muted'
      ? `Muted ${last.channel.channelName} (${videos})`
      : `Cleared ${videos}`;
  }
}

// Favourite and muted channels
const btnFavourite = document.getElementById('btnFavourite');
const btnMute = document.getElementById('btnMute');

function toggleFavourite() {
  if (undosPending > 0) { lastTask.then(toggleFavourite); return; }
  const item = queue[currentIndex];
  if (!item?.channelId) return;
  const favourite = !favourites[item.channelId];
  favourites = { ...favourites }; // it may be the default settings' own object
  if (favourite) favourites[item.channelId] = item.channelName;
  else delete favourites[item.channelId];
  updateUI();
  return save(async () => {
    await setChannelPreference(item, favourite ? 'favourite' : null);
    await refreshQueue(); // its other videos move up next
  });
}

// Hides the channel's videos and leaves it out of later scans. Nothing changes on YouTube.
function muteChannel() {
  if (undosPending > 0) { lastTask.then(muteChannel); return; }
  const item = queue[currentIndex];
  if (!item?.channelId) return;
  const { channelId, channelName, videoId } = item;
  const count = queue.slice(currentIndex).filter(other => other.channelId === channelId).length;
  queue = queue.filter((other, i) => i < currentIndex || other.channelId !== channelId);
  updateUI();
  return save(async () => {
    const channel = { channelId, channelName };
    const previousPreference = await setChannelPreference(channel, 'muted');
    pushUndo({ action: 'muted', videoId, count, channel, previousPreference });
    await refreshQueue();
  }, videoId);
}

btnFavourite.addEventListener('click', toggleFavourite);
btnMute.addEventListener('click', muteChannel);

// Settings: both lists, each channel with a button to take it off
function renderChannelLists(settings) {
  for (const [id, channels, none] of [
    ['favouriteList', settings.favouriteChannels, 'None yet. Press the star on a card.'],
    ['mutedList', settings.mutedChannels, 'None. Press the speaker on a card.'],
  ]) {
    const chips = Object.entries(channels)
      .sort((a, b) => a[1].localeCompare(b[1]))
      .map(([channelId, channelName]) => {
        const chip = el('span', 'channel-chip', channelName);
        const remove = el('button', null, '\u00d7');
        remove.setAttribute('aria-label', `Remove ${channelName}`);
        remove.addEventListener('click', () => inOrder(async () => {
          await setChannelPreference({ channelId, channelName }, null);
          renderChannelLists(await getSettings());
          await refreshQueue();
        }));
        chip.append(remove);
        return chip;
      });
    document.getElementById(id).replaceChildren(...(chips.length ? chips : [el('span', 'channel-none', none)]));
  }
}

// Swiping by touch or pen: the same directions as the arrow keys
const SWIPE_DISTANCE = 80;
const SWIPES = {
  right: { label: 'Watch', color: '#44bb44', run: () => handleAction('watched') },
  left: { label: 'Ignore', color: '#ff4444', run: () => handleAction('ignored') },
  down: { label: 'Skip', color: '#cccccc', run: () => handleAction('skipped') },
  up: { label: 'Undo', color: '#cccccc', run: () => undoLast() },
};
const swipeHint = document.getElementById('swipeHint');
let drag = null; // { pointerId, x, y, videoId }

// Which way it has gone far enough to count, if any
function swipeDirection(dx, dy) {
  if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE_DISTANCE) return null;
  if (Math.abs(dx) >= Math.abs(dy)) return dx > 0 ? 'right' : 'left';
  return dy > 0 ? 'down' : 'up';
}

function resetDrag() {
  drag = null;
  videoCard.classList.remove('dragging');
  videoCard.style.transform = '';
  swipeHint.hidden = true;
}

videoCard.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'mouse' || e.target.closest('button')) return;
  if (!e.isPrimary) { resetDrag(); return; } // a second finger: not a swipe
  drag = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, videoId: queue[currentIndex]?.videoId };
  videoCard.setPointerCapture(e.pointerId);
  videoCard.classList.add('dragging');
});
videoCard.addEventListener('pointermove', (e) => {
  if (e.pointerId !== drag?.pointerId) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  videoCard.style.transform = `translate(${dx}px, ${dy}px) rotate(${dx / 20}deg)`;
  const swipe = SWIPES[swipeDirection(dx, dy)];
  swipeHint.hidden = !swipe;
  if (swipe) {
    swipeHint.textContent = swipe.label;
    swipeHint.style.color = swipe.color;
  }
});
videoCard.addEventListener('pointerup', (e) => {
  if (e.pointerId !== drag?.pointerId) return;
  const swipe = SWIPES[swipeDirection(e.clientX - drag.x, e.clientY - drag.y)];
  // The card can change mid-swipe (a voice command, a key); then the swipe wasn't meant for it
  const sameCard = drag.videoId === queue[currentIndex]?.videoId;
  if (swipe && sameCard) swipe.run();
  resetDrag();
});
videoCard.addEventListener('pointercancel', resetDrag);

// Action button listeners
document.getElementById('btnWatch').addEventListener('click', () => handleAction('watched'));
document.getElementById('btnIgnore').addEventListener('click', () => handleAction('ignored'));
document.getElementById('btnSkip').addEventListener('click', () => handleAction('skipped'));
document.getElementById('btnUndo').addEventListener('click', () => undoLast());
document.getElementById('btnUndoBar').addEventListener('click', () => undoLast());

// Keyboard shortcuts
document.addEventListener('keydown', (e) => {
  if (settingsVisible) return;
  // Leave browser shortcuts (Ctrl+S, Ctrl+X...) and form fields alone
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.target.matches('input, select, textarea')) return;

  const key = e.key.toLowerCase();
  if (key === 'v') { if (!e.repeat) Voice.pressDown(); return; }
  if (key === 'l') { toggleListView(); return; }
  if (key === 'c') { toggleClearPanel(); return; }
  if (key === 'z' && !watchVisible) { undoLast(); return; }

  // Everything below acts on the card, so only when the card is on screen
  if (!cardViewActive()) return;
  if (key.startsWith('arrow')) e.preventDefault(); // no scrolling
  if (e.repeat) return; // holding a key shouldn't run through the queue
  if (e.shiftKey && (key === 'arrowleft' || key === 'x')) clearFromQueue('channel');
  else if (key === 'arrowright' || key === 'w') handleAction('watched');
  else if (key === 'arrowleft' || key === 'x') handleAction('ignored');
  else if (key === 'arrowdown' || key === 's') handleAction('skipped');
  else if (key === 'arrowup') undoLast();
  else if (key === 'f') toggleFavourite();
  else if (key === 'm') muteChannel();
});

// Saved thumbnail links can expire: fall back to YouTube's standard one, once
document.addEventListener('error', ({ target: img }) => {
  if (!img.matches?.('.queue-list-thumb[data-video-id]')) return;
  img.src = `https://i.ytimg.com/vi/${img.dataset.videoId}/hqdefault.jpg`;
  delete img.dataset.videoId;
}, true);

// Voice control: hold V or the mic button to talk, tap it for hands-free
const btnVoice = document.getElementById('btnVoice');
const voiceBar = document.getElementById('voiceBar');
let voiceBarTimer = null;

const VOICE_COMMANDS = {
  right: { label: 'Watch', action: 'watched' },
  yes: { label: 'Watch', action: 'watched' },
  left: { label: 'Ignore', action: 'ignored' },
  no: { label: 'Ignore', action: 'ignored' },
  down: { label: 'Skip', action: 'skipped' },
  up: { label: 'Undo', action: 'undo' },
  // Only once taught on the voice setup page
  skip: { label: 'Skip', action: 'skipped', taught: true },
  undo: { label: 'Undo', action: 'undo', taught: true },
};

// What each action does, in the same order and colours as the card buttons
const VOICE_ACTIONS = [
  { action: 'undo', label: 'Undo', does: 'take back the last one', color: '#cccccc' },
  { action: 'ignored', label: 'Ignore', does: 'never show again', color: '#ff4444' },
  { action: 'skipped', label: 'Skip', does: 'come back to it later', color: '#cccccc' },
  { action: 'watched', label: 'Watch', does: 'add to Watch Later', color: '#44bb44' },
];

// The words that do an action right now: taught words only once they've been taught
function voiceWords(action, { includeUntaught = false } = {}) {
  return Object.entries(VOICE_COMMANDS)
    .filter(([word, c]) => c.action === action && (!c.taught || includeUntaught || Voice.knows(word)))
    .map(([word]) => word);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// '"right" or "yes"'
const quoteWords = words => words.map(w => `"${w}"`).join(' or ');

function runVoiceCommand(word) {
  const { label, action } = VOICE_COMMANDS[word];
  const isUndo = action === 'undo';
  const item = queue[currentIndex];
  let problem = null;
  if (!cardViewActive()) problem = 'go back to the cards first';
  else if (isUndo && undoStack.length === 0) problem = 'nothing to undo';
  else if (!isUndo && currentIndex >= queue.length && undosPending === 0) problem = 'the queue is empty';
  else if (isUndo) undoLast();
  else handleAction(action);
  const what = VOICE_ACTIONS.find(a => a.action === action);
  showVoice({ word, label, color: what.color, detail: problem || (isUndo || !item ? what.does : item.title), problem: !!problem });
}

// For the voice test: carry out a command on a made-up video, check that it was
// saved and can be undone, and leave nothing behind
const TEST_VIDEO = { videoId: 'vinder-voice-test', title: 'Voice test' };

function tryVoiceCommand(word) {
  const { label, action } = VOICE_COMMANDS[word];
  const expected = action === 'undo' ? 'watched' : action; // something to undo
  const { videoId } = TEST_VIDEO;
  const savedAs = async (status, inWatchList) => {
    const stored = await chrome.storage.local.get(StorageKeys.PROCESSED_ITEMS);
    return stored[StorageKeys.PROCESSED_ITEMS]?.[videoId] === status
      && (await getWatchLater()).some(item => item.videoId === videoId) === inWatchList;
  };
  const cleanUp = async () => {
    await restoreItems({ [videoId]: null });
    await removeFromWatchLater([videoId]);
  };
  return inOrder(async () => {
    await cleanUp(); // in case the panel was closed during an earlier test
    try {
      const entry = await saveAction(TEST_VIDEO, expected);
      const saved = await savedAs(expected, expected === 'watched');
      await revertAction(entry);
      return { label, works: saved && await savedAs(undefined, false) };
    } finally {
      await cleanUp();
    }
  });
}

// While listening: which word does what, so nobody has to remember it
function voiceLegend() {
  const legend = el('div', 'voice-legend');
  for (const { action, label, color } of VOICE_ACTIONS) {
    const chip = el('span', 'voice-chip');
    const name = el('span', 'voice-chip-action', label);
    name.style.color = color;
    chip.append(name, el('span', 'voice-chip-words', quoteWords(voiceWords(action))));
    legend.append(chip);
  }
  if (Voice.mode === 'on') {
    const chip = el('span', 'voice-chip');
    chip.append(el('span', 'voice-chip-action', 'Voice off'), el('span', 'voice-chip-words', '"stop"'));
    legend.append(chip);
  }
  return legend;
}

// What's shown when no message is: nothing, starting up, or the word list
function voiceStatus() {
  if (Voice.mode === 'off') return null;
  if (!Voice.ready) return [el('div', 'voice-heading', 'Starting the microphone...')];
  const heading = Voice.mode === 'on' ? 'Listening hands-free. Say:' : 'Listening until you let go. Say:';
  return [el('div', 'voice-heading', heading), voiceLegend()];
}

// A message is either text, or a heard word: { word, label, color, detail, problem }
function voiceMessage(message) {
  if (typeof message === 'string') return [el('div', null, message)];
  const line = el('div', 'voice-heard');
  const action = el('strong', null, message.label);
  action.style.color = message.problem ? '#888' : message.color;
  line.append(`"${message.word}" \u2192 `, action, el('span', 'voice-heard-detail', message.problem ? ` (${message.detail})` : ` · ${message.detail}`));
  return [line];
}

// Show a message for a moment, then go back to what voice control is doing
function showVoice(message) {
  clearTimeout(voiceBarTimer);
  const content = message ? voiceMessage(message) : voiceStatus();
  voiceBar.replaceChildren(...(content || []));
  voiceBar.classList.toggle('hidden', !content);
  if (message) voiceBarTimer = setTimeout(showVoice, Voice.mode === 'off' ? 4000 : 2000);
}

// Settings: the same list, always showing, with what the taught words need
function renderVoiceCommandList() {
  const table = document.getElementById('voiceCommandList');
  if (!table) return;
  const rows = VOICE_ACTIONS.map(({ action, label, does, color }) => {
    const words = voiceWords(action);
    const untaught = voiceWords(action, { includeUntaught: true }).filter(w => !words.includes(w));
    const say = el('td', 'voice-say', quoteWords(words));
    if (untaught.length) say.append(el('span', 'voice-untaught', ` (${quoteWords(untaught)} once taught)`));
    const name = el('strong', null, label);
    name.style.color = color;
    const what = el('td');
    what.append(name, ` \u2014 ${does}`);
    const row = el('tr');
    row.append(say, what);
    return row;
  });
  const stop = el('tr');
  stop.append(el('td', 'voice-say', '"stop"'), el('td', null, 'Turn hands-free off'));
  table.replaceChildren(...rows, stop);
}

Voice.init({
  onCommand: runVoiceCommand,
  onWords() {
    renderVoiceCommandList();
    if (Voice.mode !== 'off') showVoice();
  },
  onState(message) {
    if (Voice.mode !== 'off') VoiceTest.stop(); // only one of them can listen
    btnVoice.classList.toggle('listening', Voice.mode !== 'off');
    btnVoice.setAttribute('aria-pressed', Voice.mode === 'on');
    showVoice(message);
  },
});

VoiceTest.init({ carryOut: tryVoiceCommand });

document.getElementById('btnTeachWords').addEventListener('click', () => {
  VoiceTest.stop();
  Voice.teach();
});

btnVoice.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  btnVoice.setPointerCapture(e.pointerId);
  Voice.pressDown();
});
btnVoice.addEventListener('pointerup', () => Voice.pressUp());
btnVoice.addEventListener('pointercancel', () => Voice.pressUp({ cancelled: true }));
// Enter or Space on the focused button; mouse clicks are handled above
btnVoice.addEventListener('click', (e) => { if (e.detail === 0) Voice.toggle(); });

document.addEventListener('keyup', (e) => {
  if (e.key.toLowerCase() === 'v') Voice.pressUp();
});
// The key release goes elsewhere if the panel loses focus while V is held
window.addEventListener('blur', () => Voice.pressUp({ cancelled: true }));

// Run / Stop buttons
let scanning = false;

function offerStop(button) {
  button.textContent = 'Stop';
  button.classList.add('running');
}

// Usually a "done" message frees the button. But Chrome may have stopped the background,
// before this or while it was stopping; then none comes, so keep asking.
async function requestStop(button, stopAction, statusAction, onStopped) {
  button.textContent = 'Stopping...';
  button.disabled = true;
  const ask = action => chrome.runtime.sendMessage({ action }).catch(() => null);
  let answer = await ask(stopAction);
  while (button.disabled) {
    if (!answer?.inProgress) { onStopped(); return; }
    await new Promise(resolve => setTimeout(resolve, 1000));
    if (button.disabled) answer = await ask(statusAction);
  }
}

async function triggerRun() {
  const btn = document.getElementById('btnRunNow');

  if (scanning) {
    requestStop(btn, 'STOP_SCAN', 'GET_SCRAPE_STATUS', () => showProgress({ phase: 'done', message: 'Stopped' }));
    return;
  }

  scanning = true;
  offerStop(btn);

  // The answer comes when the scan ends. None at all means the background was stopped.
  try {
    const response = await chrome.runtime.sendMessage({ action: 'RUN_NOW' });
    if (response?.success === false) throw new Error('it stopped unexpectedly');
  } catch (e) {
    console.error('[vInder] Run failed:', e);
    if (scanning) showProgress({ phase: 'error', message: `Scan failed: ${e.message}` });
  }
}

document.getElementById('btnRunNow').addEventListener('click', triggerRun);
document.getElementById('btnEmptyRun').addEventListener('click', triggerRun);

// List view
const queueListPanel = document.getElementById('queueListPanel');
const queueListRows = document.getElementById('queueListRows');
const sortOrder = document.getElementById('sortOrder');
const clearPanel = document.getElementById('clearPanel');

function hideAllPanels() {
  VoiceTest.stop();
  settingsVisible = false;
  listVisible = false;
  watchVisible = false;
  clearVisible = false;
  clearPanel.classList.remove('visible');
  settingsPanel.classList.remove('visible');
  queueListPanel.classList.remove('visible');
  document.getElementById('watchPanel').classList.remove('visible');
  cardContainer.classList.remove('hidden');
  actionsBar.classList.toggle('hidden', queue.length - currentIndex <= 0);
}

function toggleListView() {
  if (listVisible) { hideAllPanels(); return; }
  hideAllPanels();
  listVisible = true;
  queueListPanel.classList.add('visible');
  cardContainer.classList.add('hidden');
  actionsBar.classList.add('hidden');
  renderQueueList();
  getSettings().then(settings => { sortOrder.value = settings.sortOrder; });
}

sortOrder.addEventListener('change', () => {
  const order = sortOrder.value;
  sortOrder.blur(); // so the keyboard shortcuts work again
  inOrder(async () => {
    await updateSettings({ sortOrder: order });
    await refreshQueue(null); // start at the top of the new order
    queueListPanel.scrollTop = 0;
  });
});

// Titles, channel names and YouTube's answers go into HTML as text, never as markup
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[ch]);
}

// An updated unpacked extension serves new pages right away, but its background keeps
// running the old code (which doesn't know newer messages) until it is reloaded
const STALE_BACKGROUND = 'vInder was updated but is still running the old version. Reload it on the extensions page (the circular arrow on its card), then try again.';

function renderQueueList() {
  const remaining = queue.slice(currentIndex);
  if (remaining.length === 0) {
    queueListRows.innerHTML = '<div style="text-align:center; padding:30px; color:#666;">Queue is empty</div>';
    return;
  }
  queueListRows.innerHTML = remaining.map((item, i) => {
    const thumbSrc = item.thumbnail || `https://i.ytimg.com/vi/${item.videoId}/hqdefault.jpg`;
    const typeClass = item.isLive ? 'live' : item.type === 'stream' ? 'stream' : 'video';
    const typeLabel = item.isLive ? 'LIVE' : item.type === 'stream' ? 'STREAM' : 'VIDEO';
    const isActive = i === 0 ? 'active' : '';
    const progressBar = item.watchedPercent > 0
      ? `<div style="position:absolute;bottom:0;left:0;height:2px;background:#f00;width:${item.watchedPercent}%"></div>`
      : '';
    return `
      <div class="queue-list-item ${isActive}" data-index="${currentIndex + i}">
        <div style="position:relative;flex-shrink:0">
          <img class="queue-list-thumb" src="${escapeHtml(thumbSrc)}" data-video-id="${escapeHtml(item.videoId)}" alt="" loading="lazy" decoding="async">
          ${durationBadge(item)}
          ${progressBar}
        </div>
        <div class="queue-list-info">
          <div class="queue-list-title">${escapeHtml(item.title)}</div>
          <div class="queue-list-channel">${favourites[item.channelId] ? '<span class="favourite-star">&#9733;</span> ' : ''}${escapeHtml(item.channelName)}<span class="queue-list-age">${escapeHtml(getPublishedText(item))}</span></div>
        </div>
        <span class="queue-list-type ${typeClass}">${typeLabel}</span>
      </div>
    `;
  }).join('');

  // Click to jump to that item in card view
  queueListPanel.querySelectorAll('.queue-list-item').forEach(el => {
    el.addEventListener('click', () => {
      currentIndex = parseInt(el.dataset.index, 10);
      listVisible = false;
      queueListPanel.classList.remove('visible');
      cardContainer.classList.remove('hidden');
      actionsBar.classList.remove('hidden');
      updateUI();
    });
  });
}

document.getElementById('btnListView').addEventListener('click', toggleListView);

// Clear menu
const DAY_MS = 86400000;
let clearAgeDays = null; // follows the max age setting until changed here

async function toggleClearPanel() {
  if (clearVisible) { hideAllPanels(); return; }
  if (queue.length - currentIndex === 0) return;
  if (clearAgeDays === null) clearAgeDays = (await getSettings()).maxAgeDays;
  hideAllPanels();
  clearVisible = true;
  clearPanel.classList.add('visible');
  cardContainer.classList.add('hidden');
  actionsBar.classList.add('hidden');
  document.getElementById('clearAgeDays').value = String(clearAgeDays);
  document.getElementById('historyStatus').textContent = '';
  renderClearPanel();
}

// Works on the same videos the "remaining" count covers, so skipped ones are left alone
function getClearTargets(kind) {
  const remaining = queue.slice(currentIndex);
  if (remaining.length === 0) return [];
  switch (kind) {
    case 'watched': return remaining.filter(isWatched);
    case 'old': {
      const cutoff = Date.now() - clearAgeDays * DAY_MS;
      return remaining.filter(item => {
        const published = getPublishedTime(item);
        return published !== null && published < cutoff;
      });
    }
    case 'channel': return remaining.filter(item => item.channelId === remaining[0].channelId);
    case 'streams': return remaining.filter(item => item.isLive || item.type === 'stream');
    case 'all': return remaining;
  }
  return [];
}

function renderClearPanel() {
  document.getElementById('clearChannelName').textContent = queue[currentIndex]?.channelName || '';
  clearPanel.querySelectorAll('[data-clear]').forEach(btn => {
    const count = getClearTargets(btn.dataset.clear).length;
    btn.textContent = `Clear ${count}`;
    btn.disabled = count === 0;
  });
}

function clearFromQueue(kind) {
  if (undosPending > 0) { lastTask.then(() => clearFromQueue(kind)); return; }
  const ids = getClearTargets(kind).map(item => item.videoId);
  if (ids.length === 0) return;
  const currentVideoId = queue[currentIndex].videoId;
  hideAllPanels(); // also stops a double-click clearing a second batch
  const cleared = new Set(ids);
  queue = queue.filter((item, i) => i < currentIndex || !cleared.has(item.videoId));
  updateUI();

  return save(async () => {
    const previous = await markItems(ids, 'ignored');
    pushUndo({ action: 'cleared', videoId: currentVideoId, count: ids.length, previous });
    // A reload that was already under way may have brought them back
    await refreshQueue();
  }, currentVideoId);
}

document.getElementById('btnClearMenu').addEventListener('click', toggleClearPanel);
clearPanel.querySelectorAll('[data-clear]').forEach(btn => {
  btn.addEventListener('click', () => clearFromQueue(btn.dataset.clear));
});
document.getElementById('clearAgeDays').addEventListener('change', (e) => {
  clearAgeDays = parseInt(e.target.value, 10);
  renderClearPanel();
});

document.getElementById('btnCheckHistory').addEventListener('click', async (e) => {
  const btn = e.target;
  const status = document.getElementById('historyStatus');
  btn.disabled = true;
  status.textContent = 'Checking...';
  try {
    const resp = await chrome.runtime.sendMessage({ action: 'REFRESH_WATCHED' });
    if (resp.error) throw new Error(resp.error);
    await loadQueue(false);
    status.textContent = resp.updated > 0
      ? `Updated ${resp.updated} video${resp.updated !== 1 ? 's' : ''}`
      : 'Nothing new';
  } catch (err) {
    status.textContent = `Failed: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
});

// Settings toggle
document.getElementById('btnSettings').addEventListener('click', () => {
  if (settingsVisible) { hideAllPanels(); return; }
  hideAllPanels();
  settingsVisible = true;
  settingsPanel.classList.add('visible');
  cardContainer.classList.add('hidden');
  actionsBar.classList.add('hidden');
  loadSettings();
  loadScrapeLog();
});

// Watch Later panel
const watchPanel = document.getElementById('watchPanel');
const watchList = document.getElementById('watchList');
const watchSelectCount = document.getElementById('watchSelectCount');
let watchSelected = new Set();

document.getElementById('btnWatchLater').addEventListener('click', () => {
  if (watchVisible) { hideAllPanels(); return; }
  hideAllPanels();
  watchVisible = true;
  watchPanel.classList.add('visible');
  cardContainer.classList.add('hidden');
  actionsBar.classList.add('hidden');
  renderWatchLater();
});

async function renderWatchLater({ keepSelection = false } = {}) {
  const items = await getWatchLater();
  const stillSelected = keepSelection ? items.filter(item => watchSelected.has(item.videoId)) : [];
  watchSelected = new Set(stillSelected.map(item => item.videoId));
  updateWatchSelectCount(items.length);

  if (items.length === 0) {
    watchList.innerHTML = '<div class="watch-empty">No videos in Watch Later.<br>Hit the green check on cards to add them here.</div>';
    return;
  }

  watchList.innerHTML = items.map(item => {
    const thumbSrc = item.thumbnail || `https://i.ytimg.com/vi/${item.videoId}/hqdefault.jpg`;
    const progressBar = item.watchedPercent > 0
      ? `<div style="position:absolute;bottom:0;left:0;height:2px;background:#f00;width:${item.watchedPercent}%"></div>`
      : '';
    return `
      <div class="watch-item" data-vid="${escapeHtml(item.videoId)}">
        <input type="checkbox" data-vid="${escapeHtml(item.videoId)}">
        <div style="position:relative;flex-shrink:0">
          <img class="watch-item-thumb" src="${escapeHtml(thumbSrc)}" data-video-id="${escapeHtml(item.videoId)}" alt="" loading="lazy" decoding="async">
          ${durationBadge(item)}
          ${progressBar}
        </div>
        <div class="watch-item-info">
          <div class="watch-item-title">${escapeHtml(item.title)}</div>
          <div class="watch-item-channel">${escapeHtml(item.channelName)}</div>
        </div>
      </div>
    `;
  }).join('');

  watchList.querySelectorAll('.watch-item').forEach(row => {
    if (!watchSelected.has(row.dataset.vid)) return;
    row.classList.add('selected');
    row.querySelector('input[type="checkbox"]').checked = true;
  });

  // Checkbox toggles
  watchList.querySelectorAll('input[type="checkbox"]').forEach(cb => {
    cb.addEventListener('change', (e) => {
      const vid = e.target.dataset.vid;
      const row = e.target.closest('.watch-item');
      if (e.target.checked) {
        watchSelected.add(vid);
        row.classList.add('selected');
      } else {
        watchSelected.delete(vid);
        row.classList.remove('selected');
      }
      updateWatchSelectCount(items.length);
    });
  });

  // Click row to toggle (not just checkbox)
  watchList.querySelectorAll('.watch-item').forEach(row => {
    row.addEventListener('click', (e) => {
      if (e.target.tagName === 'INPUT') return;
      const cb = row.querySelector('input[type="checkbox"]');
      cb.checked = !cb.checked;
      cb.dispatchEvent(new Event('change'));
    });
  });
}

function updateWatchSelectCount(total) {
  const count = watchSelected.size;
  watchSelectCount.textContent = count > 0 ? `${count} of ${total} selected` : `${total} video${total !== 1 ? 's' : ''}`;
}

document.getElementById('btnSelectAll').addEventListener('click', async () => {
  const items = await getWatchLater();
  const checkboxes = watchList.querySelectorAll('input[type="checkbox"]');
  const allChecked = watchSelected.size === items.length;
  checkboxes.forEach(cb => {
    cb.checked = !allChecked;
    const vid = cb.dataset.vid;
    const row = cb.closest('.watch-item');
    if (!allChecked) { watchSelected.add(vid); row.classList.add('selected'); }
    else { watchSelected.delete(vid); row.classList.remove('selected'); }
  });
  updateWatchSelectCount(items.length);
});

document.getElementById('btnOpenSelected').addEventListener('click', async () => {
  if (watchSelected.size === 0) return;
  const vids = [...watchSelected];
  // First video opens in the current active tab
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (activeTab) {
    chrome.tabs.update(activeTab.id, { url: `https://www.youtube.com/watch?v=${vids[0]}` });
  }
  // Remaining videos open in new tabs
  for (let i = 1; i < vids.length; i++) {
    chrome.tabs.create({ url: `https://www.youtube.com/watch?v=${vids[i]}`, active: false });
  }
});

document.getElementById('btnRemoveSelected').addEventListener('click', async () => {
  if (watchSelected.size === 0) return;
  await removeFromWatchLater([...watchSelected]);
  renderWatchLater();
});

// Push to YouTube playlist
let pushing = false;

document.getElementById('btnPushPlaylist').addEventListener('click', async () => {
  const btn = document.getElementById('btnPushPlaylist');

  if (pushing) {
    requestStop(btn, 'STOP_PUSH', 'GET_PUSH_STATUS', () => showPushProgress({ phase: 'done', message: 'Stopped' }));
    return;
  }

  // Get selected videos, or all if none selected
  const allWL = await getWatchLater();
  let videos;
  if (watchSelected.size > 0) {
    videos = allWL.filter(v => watchSelected.has(v.videoId));
  } else {
    videos = allWL;
  }

  if (videos.length === 0) return;

  const settings = await getSettings();
  const playlistName = settings.playlistName || 'vInder';

  pushing = true;
  offerStop(btn);

  let response;
  try {
    response = await chrome.runtime.sendMessage({ action: 'PUSH_TO_PLAYLIST', videos, playlistName });
  } catch (err) {
    response = { error: err.message };
  }
  // Failures that never reached the progress bar (an exception in the background) leave
  // the button on "Stop"; a push already running keeps it, as Stop then works on that push
  if (response?.error && response.error !== 'Push already in progress' && pushing) {
    pushing = false;
    appendPushLog('error', response.error);
    btn.disabled = false;
    btn.textContent = '▶ YouTube';
    btn.classList.remove('running');
    if (watchVisible) renderWatchLater({ keepSelection: true });
  }
});

function populateAccountDropdown(accounts, selectedIndex, confirmedName) {
  const list = document.getElementById('accountPickerList');
  if (!list) return;

  // Selection is driven by confirmed name when available — index alone is unreliable
  // because Confirm may update accountIndex to a verified authuser that doesn't match
  // the provisional indices assigned during detection.
  const selectByName = !!confirmedName;

  if (!accounts?.length) {
    list.innerHTML = [0, 1].map(i => `
      <div class="account-option${!selectByName && i === (selectedIndex ?? 0) ? ' selected' : ''}" data-index="${i}" data-name="">
        <div class="account-avatar-placeholder">?</div>
        <span>Account ${i}</span>
      </div>`).join('');
  } else {
    list.innerHTML = accounts.map(a => {
      const isSelected = selectByName ? a.name === confirmedName : a.index === (selectedIndex ?? 0);
      const imgHtml = a.photoUrl
        ? `<img src="${escapeHtml(a.photoUrl)}" alt="">`
        : `<div class="account-avatar-placeholder">${escapeHtml(a.name[0] || '?')}</div>`;
      return `
        <div class="account-option${isSelected ? ' selected' : ''}" data-index="${a.index}" data-name="${escapeHtml(a.name)}">
          ${imgHtml}
          <span>${escapeHtml(a.name)}</span>
        </div>`;
    }).join('');
  }

  // Inline onerror attributes are blocked by the extension's CSP
  list.querySelectorAll('img').forEach(img => img.addEventListener('error', () => { img.style.display = 'none'; }));

  list.querySelectorAll('.account-option').forEach(card => {
    card.addEventListener('click', async () => {
      list.querySelectorAll('.account-option').forEach(c => c.classList.remove('selected'));
      card.classList.add('selected');
      await updateSettings({
        accountIndex: parseInt(card.dataset.index, 10),
        confirmedAccountName: null // needs re-confirm after manual selection change
      });
      showConfirmedBanner(null);
    });
  });
}

function showConfirmedBanner(name) {
  const banner = document.getElementById('confirmedAccountBanner');
  if (!banner) return;
  if (name) {
    banner.textContent = `✓ Verified: ${name}`;
    banner.style.display = 'block';
  } else {
    banner.style.display = 'none';
  }
}

async function loadSettings() {
  const settings = await getSettings();
  document.getElementById('settingMaxAge').value = settings.maxAgeDays;
  document.getElementById('settingHideWatched').checked = settings.hideWatched;
  document.getElementById('settingPlaylistName').value = settings.playlistName || 'vInder';
  populateAccountDropdown(settings.accountNames || null, settings.accountIndex ?? 0, settings.confirmedAccountName || null);
  showConfirmedBanner(settings.confirmedAccountName || null);
  renderChannelLists(settings);
  renderPlaylistInfo(settings);
}

// Whether the next push adds to an existing playlist, with a way out of it
function renderPlaylistInfo({ playlistId }) {
  document.getElementById('playlistInfo').textContent = playlistId
    ? 'Every push adds to the same playlist.'
    : 'The next push makes this playlist; later ones add to it.';
  const link = document.getElementById('playlistLink');
  link.classList.toggle('hidden', !playlistId);
  if (playlistId) link.href = `https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`;
  document.getElementById('btnNewPlaylist').classList.toggle('hidden', !playlistId);
}

document.getElementById('btnNewPlaylist').addEventListener('click', async () => {
  renderPlaylistInfo(await updateSettings({ playlistId: null, playlistIds: {} }));
});

document.getElementById('settingPlaylistName').addEventListener('change', async (e) => {
  const playlistName = e.target.value.trim() || 'vInder';
  // A new name means a new playlist
  renderPlaylistInfo(await updateSettings(settings =>
    playlistName === settings.playlistName ? {} : { playlistName, playlistId: null, playlistIds: {} }));
});

document.getElementById('settingMaxAge').addEventListener('change', (e) => {
  updateSettings({ maxAgeDays: parseInt(e.target.value, 10) });
});

document.getElementById('settingHideWatched').addEventListener('change', async (e) => {
  await updateSettings({ hideWatched: e.target.checked });
  loadQueue(false);
});

document.getElementById('btnConfirmAccount').addEventListener('click', async () => {
  const btn = document.getElementById('btnConfirmAccount');
  btn.disabled = true;
  btn.textContent = '...';
  try {
    // Pass the visually-selected card's index so Confirm can't use stale stored state
    const selectedCard = document.querySelector('#accountPickerList .account-option.selected');
    const selectedIndex = selectedCard ? parseInt(selectedCard.dataset.index, 10) : null;
    const resp = await chrome.runtime.sendMessage({ action: 'CONFIRM_ACCOUNT', selectedIndex });
    if (resp?.name) {
      // background already saved accountIndex + confirmedAccountName; just refresh the banner
      const label = resp.authuser != null ? `${resp.name} (authuser=${resp.authuser})` : resp.name;
      showConfirmedBanner(label);
      // Re-render picker so the confirmed card stays highlighted
      const settings = await getSettings();
      populateAccountDropdown(settings.accountNames || null, settings.accountIndex ?? 0, settings.confirmedAccountName || null);
      btn.textContent = 'Confirm';
    } else {
      btn.textContent = 'Not found';
      setTimeout(() => { btn.textContent = 'Confirm'; }, 2000);
    }
  } catch (e) {
    btn.textContent = 'Error';
    setTimeout(() => { btn.textContent = 'Confirm'; }, 2000);
  } finally {
    btn.disabled = false;
  }
});

document.getElementById('btnDetectAccounts').addEventListener('click', async () => {
  const btn = document.getElementById('btnDetectAccounts');
  btn.disabled = true;
  btn.textContent = '...';
  try {
    const resp = await chrome.runtime.sendMessage({ action: 'DETECT_ACCOUNTS' });
    if (resp.accounts?.length) {
      const settings = await updateSettings({ accountNames: resp.accounts });
      populateAccountDropdown(resp.accounts, settings.accountIndex ?? 0, settings.confirmedAccountName || null);
      btn.textContent = 'Detect';
    } else {
      btn.textContent = 'None found';
      setTimeout(() => { btn.textContent = 'Detect'; }, 2000);
    }
  } catch (e) {
    btn.textContent = 'Error';
    setTimeout(() => { btn.textContent = 'Detect'; }, 2000);
  } finally {
    btn.disabled = false;
  }
});

async function loadScrapeLog() {
  const log = await getScrapeLog();
  const container = document.getElementById('logContainer');

  if (log.length === 0) {
    container.innerHTML = '<div class="log-entry"><span class="log-stat">No scans yet</span></div>';
    return;
  }

  container.innerHTML = log.map(entry => {
    const date = new Date(entry.timestamp);
    const timeStr = date.toLocaleString(undefined, {
      month: 'short', day: 'numeric',
      hour: '2-digit', minute: '2-digit'
    });
    const errors = entry.errors.length > 0
      ? `<div class="log-error">${escapeHtml(entry.errors.join('; '))}</div>`
      : '';
    const chResults = (entry.channelResults || []).map(ch =>
      `<div style="font-size:11px;color:#777;padding-left:8px;">${escapeHtml(ch.name)}: ${ch.scraped} scraped, ${ch.new} new${ch.old ? ', ' + ch.old + ' old' : ''}${ch.known ? ', ' + ch.known + ' known' : ''}</div>`
    ).join('');
    return `
      <div class="log-entry">
        <span class="log-time">${timeStr}</span> —
        <span class="log-stat">${entry.channelsProcessed} channels, ${entry.newItemsFound} new${entry.tabFallbacks ? `, ${entry.tabFallbacks} pages needed a tab` : ''}</span>
        ${errors}
        ${chResults}
      </div>
    `;
  }).join('');
}

function appendPushLog(phase, message) {
  const container = document.getElementById('pushLogContainer');
  if (!container) return;

  // Remove the "No pushes yet" placeholder on first real entry
  if (container.querySelector('.log-placeholder')) container.innerHTML = '';

  const timeStr = new Date().toLocaleString(undefined, {
    month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  });

  const isError = phase === 'error';
  const entry = document.createElement('div');
  entry.className = `log-entry ${isError ? 'log-fail' : 'log-ok'}`;

  // Extract playlist URL if present (appended after " | ")
  const urlMatch = message.match(/^([\s\S]*?)\s*\|\s*(https:\/\/www\.youtube\.com\/playlist\?list=\S+)$/);
  const displayMsg = urlMatch ? urlMatch[1] : message;
  const playlistUrl = urlMatch ? urlMatch[2] : null;

  // Split out the raw API response if present
  const rawMatch = displayMsg.match(/^(.*?)\s*\(HTTP (\S+?):\s*([\s\S]*)\)$/);
  if (rawMatch) {
    entry.innerHTML = `
      <span class="log-time">${timeStr}</span> — HTTP ${escapeHtml(rawMatch[2])}
      <div class="log-error">${escapeHtml(rawMatch[1])}</div>
      <div class="log-raw">${escapeHtml(rawMatch[3])}</div>`;
  } else {
    const linkHtml = playlistUrl
      ? `<div style="margin-top:4px"><a href="${escapeHtml(playlistUrl)}" target="_blank" style="color:#4af;font-size:11px;word-break:break-all;">${escapeHtml(playlistUrl)}</a></div>`
      : '';
    entry.innerHTML = `
      <span class="log-time">${timeStr}</span>
      <div class="${isError ? 'log-error' : 'log-stat'}">${escapeHtml(displayMsg)}</div>${linkHtml}`;
  }

  container.prepend(entry); // newest first

  // Keep at most 10 entries
  while (container.children.length > 10) container.removeChild(container.lastChild);
}

// Progress bar
const progressPanel = document.getElementById('progressPanel');
const progressStatus = document.getElementById('progressStatus');
const progressCounts = document.getElementById('progressCounts');
const progressFill = document.getElementById('progressFill');

let progressTimer = null;

function openProgress() {
  clearTimeout(progressTimer); // an earlier result may be about to close it
  progressFill.style.background = '';
  progressPanel.classList.add('visible');
}

// Leaves the result up for a moment. The button that started it is ready again at once:
// one still saying Stop would start another run when pressed.
function endProgress(phase, button, label) {
  progressFill.classList.remove('indeterminate');
  progressFill.style.width = '100%';
  progressFill.style.background = phase === 'done' ? '#44bb44' : '#ff6666';
  button.disabled = false;
  button.textContent = label;
  button.classList.remove('running');
  progressTimer = setTimeout(() => {
    progressPanel.classList.remove('visible');
    progressFill.style.background = '';
    progressFill.style.width = '0%';
    progressCounts.textContent = '';
  }, 4000);
}

function showProgress(data) {
  openProgress();

  progressStatus.textContent = data.message || '';

  if (data.phase === 'starting') {
    progressFill.classList.add('indeterminate');
    progressFill.style.width = '';
    progressCounts.textContent = '';
  } else if (data.totalChannels) {
    progressFill.classList.remove('indeterminate');
    progressFill.style.width = (data.percent || 0) + '%';
    progressCounts.textContent = `${data.channelsDone || 0} / ${data.totalChannels} channels`;
  }

  if (data.phase === 'done' || data.phase === 'error') {
    scanning = false;
    endProgress(data.phase, document.getElementById('btnRunNow'), 'Scan');
  } else if (!scanning) {
    // Started before this panel was opened
    scanning = true;
    offerStop(document.getElementById('btnRunNow'));
  }
}

function showPushProgress(message) {
  // Reuse the progress bar for push updates
  openProgress();
  progressStatus.textContent = message.message || '';
  if (message.total) {
    progressFill.classList.remove('indeterminate');
    progressFill.style.width = (message.percent || 0) + '%';
    progressCounts.textContent = `${message.current || 0} / ${message.total} videos`;
  }
  if (message.phase === 'info') {
    // Diagnostic-only — persist to log but don't change bar state
    appendPushLog('info', message.message || '');
  }
  if (message.phase === 'done' || message.phase === 'error') {
    pushing = false;
    endProgress(message.phase, document.getElementById('btnPushPlaylist'), '▶ YouTube');
    // Pushed videos have left Watch Later; any that failed stay, and stay selected
    if (watchVisible) renderWatchLater({ keepSelection: true });

    // Log result persistently in settings push log
    appendPushLog(message.phase, message.message || '');
    if (settingsVisible) getSettings().then(renderPlaylistInfo);
  } else if (!pushing) {
    // Started before this panel was opened
    pushing = true;
    offerStop(document.getElementById('btnPushPlaylist'));
  }
}

// Listen for queue updates and progress from background
chrome.runtime.onMessage.addListener((message) => {
  if (message.action === 'QUEUE_UPDATED') {
    loadQueue(false);
  }
  if (message.action === 'SCRAPE_PROGRESS') {
    showProgress(message);
  }
  if (message.action === 'PUSH_PROGRESS') {
    showPushProgress(message);
  }
});

// Diagnostics
document.getElementById('btnRunDiag').addEventListener('click', async () => {
  const btn = document.getElementById('btnRunDiag');
  const container = document.getElementById('diagResults');
  btn.disabled = true;
  btn.textContent = 'Testing...';
  container.innerHTML = '<div class="diag-test"><span class="diag-label" style="color:#888">Reading subscriptions and a channel, then testing the visible-tab backups...</span></div>';

  try {
    const response = await chrome.runtime.sendMessage({ action: 'RUN_DIAGNOSTICS' });
    if (!response?.results) throw new Error(STALE_BACKGROUND);
    const { results, passed } = response;

    const icons = { pass: '✅', fail: '❌', warn: '⚠️' };
    const classes = { pass: 'diag-pass', fail: 'diag-fail', warn: 'diag-warn' };

    let html = results.map(r => `
      <div class="diag-test">
        <span class="diag-icon">${icons[r.status]}</span>
        <span class="diag-label">${escapeHtml(r.label)}</span>
        <span class="diag-value ${classes[r.status]}">${escapeHtml(r.value)}</span>
      </div>
    `).join('');

    const failCount = results.filter(r => r.status === 'fail').length;
    const warnCount = results.filter(r => r.status === 'warn').length;

    if (failCount === 0) {
      html += `<div class="diag-summary pass">${results.length} tests passed${warnCount > 0 ? `, ${warnCount} warnings` : ''}</div>`;
    } else {
      html += `<div class="diag-summary fail">${failCount} test${failCount > 1 ? 's' : ''} failed — YouTube may have changed its pages</div>`;
    }

    container.innerHTML = html;
  } catch (err) {
    container.innerHTML = `<div class="diag-summary fail">Diagnostic error: ${escapeHtml(err.message)}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Run YouTube Test';
  }
});

// Tidy up stored data
document.getElementById('btnTidyData').addEventListener('click', async () => {
  const btn = document.getElementById('btnTidyData');
  const result = document.getElementById('tidyResult');
  btn.disabled = true;
  result.textContent = 'Tidying up and looking up video lengths...';
  try {
    const r = await chrome.runtime.sendMessage({ action: 'TIDY_DATA' });
    if (!r) throw new Error(STALE_BACKGROUND);
    if (r.error) throw new Error(r.error);
    const removed = [
      r.duplicates && `${r.duplicates} duplicate${r.duplicates === 1 ? '' : 's'}`,
      r.reviewed && `${r.reviewed} already-reviewed video${r.reviewed === 1 ? '' : 's'}`,
      r.statuses && `${r.statuses} old review mark${r.statuses === 1 ? '' : 's'}`,
      r.channels && `${r.channels} channel${r.channels === 1 ? '' : 's'} not seen in 60 days`,
      r.watchLaterDuplicates && `${r.watchLaterDuplicates} Watch Later duplicate${r.watchLaterDuplicates === 1 ? '' : 's'}`
    ].filter(Boolean);
    const size = r.bytes != null ? `, ${Math.max(1, Math.round(r.bytes / 1024))} KB stored` : '';
    const lengths = !r.lengths ? ''
      : r.lengths.error ? ` Couldn't look up video lengths: ${r.lengths.error}.`
      : [r.lengths.filled && ` Added ${r.lengths.filled} video length${r.lengths.filled === 1 ? '' : 's'}.`,
         r.lengths.left && ` ${r.lengths.left} more to look up; click again to continue.`].filter(Boolean).join('');
    result.textContent = (removed.length ? `Removed ${removed.join(', ')}.` : 'Nothing to tidy.')
      + ` ${r.queued} in the queue${size}.${lengths}`;
    loadQueue(false);
  } catch (err) {
    result.textContent = err.message === STALE_BACKGROUND ? err.message : `Tidy-up failed: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
});

// Back up and restore
const backupStatus = document.getElementById('backupStatus');
const restoreFile = document.getElementById('restoreFile');
const restoreConfirm = document.getElementById('restoreConfirm');
let pendingBackup = null; // read and checked, waiting for a yes

document.getElementById('btnBackup').addEventListener('click', async () => {
  const backup = await createBackup();
  const day = new Date(backup.savedAt - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([JSON.stringify(backup)], { type: 'application/json' }));
  link.download = `vinder-backup-${day}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  closeRestore(`Saving ${link.download} to your downloads.`);
});

document.getElementById('btnRestore').addEventListener('click', () => restoreFile.click());

restoreFile.addEventListener('change', async () => {
  const [file] = restoreFile.files;
  restoreFile.value = ''; // so the same file can be picked again
  if (!file) return;
  try {
    const backup = readBackup(await file.text());
    const from = backup.savedAt ? ` from ${new Date(backup.savedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}` : '';
    closeRestore(`Backup${from}: ${backup.data.reviewQueue.length} in the queue, ${backup.data.watchLater.length} in Watch Later. Restoring replaces what's in vInder now, and can't be undone.`);
    pendingBackup = backup;
    restoreConfirm.classList.remove('hidden');
  } catch (err) {
    closeRestore(err.message);
  }
});

function closeRestore(message) {
  pendingBackup = null;
  restoreConfirm.classList.add('hidden');
  backupStatus.textContent = message;
}

document.getElementById('btnRestoreCancel').addEventListener('click', () => closeRestore('Nothing was changed.'));
document.getElementById('btnRestoreConfirm').addEventListener('click', async () => {
  const backup = pendingBackup;
  if (!backup) return;
  closeRestore('Restoring...');
  try {
    await inOrder(async () => {
      await restoreBackup(backup);
      undoStack = []; // they were about the data that was replaced
      await chrome.storage.session.set({ undoStack });
    });
    await loadQueue();
    await loadSettings();
    backupStatus.textContent = 'Restored.';
  } catch (err) {
    backupStatus.textContent = `Restore failed: ${err.message}`;
  }
});

// Clear snapshots
document.getElementById('btnClearSnapshots').addEventListener('click', async () => {
  await resetSnapshots();
  document.getElementById('btnClearSnapshots').textContent = 'Cleared!';
  loadScrapeLog();
  setTimeout(() => { document.getElementById('btnClearSnapshots').textContent = 'Reset Snapshots'; }, 2000);
});

// Refresh queue when side panel becomes visible again
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    loadQueue(false);
  } else {
    // Never listen while the panel is out of sight
    VoiceTest.stop();
    if (Voice.mode !== 'off') Voice.stop();
  }
});

// Recent scans collapse toggle
document.getElementById('recentScansToggle').addEventListener('click', () => {
  const container = document.getElementById('logContainer');
  const chevron = document.getElementById('recentScansChevron');
  const isHidden = container.style.display === 'none';
  container.style.display = isHidden ? 'block' : 'none';
  chevron.innerHTML = isHidden ? '&#9650;' : '&#9660;';
});

// Initialize
(async () => {
  undoStack = (await chrome.storage.session.get('undoStack')).undoStack || [];
  loadQueue();
})();
