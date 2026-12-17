let queue = [];
let currentIndex = 0;
let settingsVisible = false;
let listVisible = false;
let watchVisible = false;
let clearVisible = false;

// Newest last. Entries: { action, videoId, count, previous, addedToWatch }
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

function loadQueue(resetPosition = true) {
  return inOrder(async () => {
    const fresh = await getQueue();
    if (resetPosition) {
      queue = fresh;
      currentIndex = 0;
    } else {
      replaceQueue(fresh, queue[currentIndex]?.videoId);
    }
    updateUI();
  });
}

// Swap in a fresh queue and stay on `videoId`. If that video is gone (or we were
// already at the end), move to the first video not yet passed this session.
function replaceQueue(fresh, videoId) {
  const passed = new Set(queue.slice(0, currentIndex).map(item => item.videoId));
  queue = fresh;
  let idx = queue.findIndex(item => item.videoId === videoId);
  if (idx < 0) idx = queue.findIndex(item => !passed.has(item.videoId));
  currentIndex = idx >= 0 ? idx : queue.length;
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

function showCard(item) {
  videoCard.classList.remove('hidden');
  showThumbnail(item);
  // Have the next few ready, so fast swiping doesn't outrun the images
  queue.slice(currentIndex + 1, currentIndex + 6).forEach(next => {
    new Image().src = thumbnailUrl(next);
  });

  cardTitle.textContent = item.title;
  cardChannel.textContent = item.channelName;
  cardPublished.textContent = item.publishedLabel || '';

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
  const { left, top, width } = videoCard.getBoundingClientRect();
  const ghost = videoCard.cloneNode(true);
  ghost.removeAttribute('id');
  ghost.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
  ghost.classList.add('card-ghost');
  Object.assign(ghost.style, { left: `${left}px`, top: `${top}px`, width: `${width}px` });
  document.body.appendChild(ghost);
  void ghost.offsetWidth; // start the transition from the card's position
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

  return inOrder(async () => {
    const addedToWatch = action === 'watched' && await addToWatchLater(item);
    const previous = await markItems([item.videoId], action);
    pushUndo({ action, videoId: item.videoId, count: 1, previous, addedToWatch });
  });
}

function pushUndo(entry) {
  undoStack.push(entry);
  undoStack = undoStack.slice(-MAX_UNDO);
  chrome.storage.session.set({ undoStack });
  renderUndoBar();
}

function undoLast() {
  undosPending++;
  return inOrder(async () => {
    if (undoStack.length === 0) return;
    const last = undoStack.pop();
    chrome.storage.session.set({ undoStack });

    await restoreItems(last.previous);
    if (last.addedToWatch) {
      await removeFromWatchLater([last.videoId]);
      if (watchVisible) renderWatchLater();
    }

    // Reload from storage so the restored videos reappear, back on the same card
    replaceQueue(await getQueue(), last.videoId);
    updateUI();
  }).finally(() => { undosPending--; });
}

// After a bulk clear, offer undo until the next action
function renderUndoBar() {
  const last = undoStack[undoStack.length - 1];
  const show = last?.action === 'cleared';
  document.getElementById('undoBar').classList.toggle('hidden', !show);
  if (show) {
    document.getElementById('undoBarText').textContent =
      `Cleared ${last.count} video${last.count !== 1 ? 's' : ''}`;
  }
}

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
});

// Run / Stop buttons
let scanning = false;

async function triggerRun() {
  const btn = document.getElementById('btnRunNow');

  if (scanning) {
    // Stop the scan
    chrome.runtime.sendMessage({ action: 'STOP_SCAN' });
    btn.textContent = 'Stopping...';
    btn.disabled = true;
    return;
  }

  scanning = true;
  btn.textContent = 'Stop';
  btn.classList.add('running');

  try {
    chrome.runtime.sendMessage({ action: 'RUN_NOW' });
  } catch (e) {
    console.error('[vInder] Run failed:', e);
    scanning = false;
    btn.textContent = 'Scan';
    btn.classList.remove('running');
  }
}

document.getElementById('btnRunNow').addEventListener('click', triggerRun);
document.getElementById('btnEmptyRun').addEventListener('click', triggerRun);

// List view
const queueListPanel = document.getElementById('queueListPanel');
const clearPanel = document.getElementById('clearPanel');

function hideAllPanels() {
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
}

function renderQueueList() {
  const remaining = queue.slice(currentIndex);
  if (remaining.length === 0) {
    queueListPanel.innerHTML = '<div style="text-align:center; padding:30px; color:#666;">Queue is empty</div>';
    return;
  }
  queueListPanel.innerHTML = remaining.map((item, i) => {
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
          <img class="queue-list-thumb" src="${thumbSrc}" onerror="this.src='https://i.ytimg.com/vi/${item.videoId}/hqdefault.jpg'" alt="">
          ${progressBar}
        </div>
        <div class="queue-list-info">
          <div class="queue-list-title">${item.title}</div>
          <div class="queue-list-channel">${item.channelName}${item.publishedLabel ? ' · ' + item.publishedLabel : ''}</div>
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

  return inOrder(async () => {
    const previous = await markItems(ids, 'ignored');
    pushUndo({ action: 'cleared', videoId: currentVideoId, count: ids.length, previous });
    // A reload that was already under way may have brought them back
    replaceQueue(await getQueue(), queue[currentIndex]?.videoId);
    updateUI();
  });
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

async function renderWatchLater() {
  const items = await getWatchLater();
  watchSelected.clear();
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
      <div class="watch-item" data-vid="${item.videoId}">
        <input type="checkbox" data-vid="${item.videoId}">
        <div style="position:relative;flex-shrink:0">
          <img class="watch-item-thumb" src="${thumbSrc}" onerror="this.src='https://i.ytimg.com/vi/${item.videoId}/hqdefault.jpg'" alt="">
          ${progressBar}
        </div>
        <div class="watch-item-info">
          <div class="watch-item-title">${item.title}</div>
          <div class="watch-item-channel">${item.channelName || ''}</div>
        </div>
      </div>
    `;
  }).join('');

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
    chrome.runtime.sendMessage({ action: 'STOP_PUSH' });
    btn.textContent = 'Stopping...';
    btn.disabled = true;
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
  btn.textContent = 'Stop';
  btn.classList.add('running');

  chrome.runtime.sendMessage({
    action: 'PUSH_TO_PLAYLIST',
    videos,
    playlistName
  });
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
        ? `<img src="${a.photoUrl}" onerror="this.style.display='none'">`
        : `<div class="account-avatar-placeholder">${a.name[0] || '?'}</div>`;
      return `
        <div class="account-option${isSelected ? ' selected' : ''}" data-index="${a.index}" data-name="${a.name}">
          ${imgHtml}
          <span>${a.name}</span>
        </div>`;
    }).join('');
  }

  list.querySelectorAll('.account-option').forEach(card => {
    card.addEventListener('click', async () => {
      list.querySelectorAll('.account-option').forEach(c => c.classList.remove('selected'));
      card.classList.add('selected');
      const settings = await getSettings();
      settings.accountIndex = parseInt(card.dataset.index, 10);
      settings.confirmedAccountName = null; // needs re-confirm after manual selection change
      await saveSettings(settings);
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
}

document.getElementById('settingPlaylistName').addEventListener('change', async (e) => {
  const settings = await getSettings();
  const newName = e.target.value.trim() || 'vInder';
  if (newName !== settings.playlistName) {
    settings.playlistName = newName;
    settings.playlistId = null;
    await saveSettings(settings);
  }
});

document.getElementById('settingMaxAge').addEventListener('change', async (e) => {
  const settings = await getSettings();
  settings.maxAgeDays = parseInt(e.target.value, 10);
  await saveSettings(settings);
});

document.getElementById('settingHideWatched').addEventListener('change', async (e) => {
  const settings = await getSettings();
  settings.hideWatched = e.target.checked;
  await saveSettings(settings);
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
    } else {
      btn.textContent = 'Not found';
      setTimeout(() => { btn.textContent = 'Confirm'; }, 2000);
    }
  } catch (e) {
    btn.textContent = 'Error';
    setTimeout(() => { btn.textContent = 'Confirm'; }, 2000);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Confirm';
  }
});

document.getElementById('btnDetectAccounts').addEventListener('click', async () => {
  const btn = document.getElementById('btnDetectAccounts');
  btn.disabled = true;
  btn.textContent = '...';
  try {
    const resp = await chrome.runtime.sendMessage({ action: 'DETECT_ACCOUNTS' });
    if (resp.accounts?.length) {
      const settings = await getSettings();
      settings.accountNames = resp.accounts;
      await saveSettings(settings);
      populateAccountDropdown(resp.accounts, settings.accountIndex ?? 0, settings.confirmedAccountName || null);
    } else {
      btn.textContent = 'None found';
      setTimeout(() => { btn.textContent = 'Detect'; }, 2000);
      return;
    }
  } catch (e) {
    btn.textContent = 'Error';
    setTimeout(() => { btn.textContent = 'Detect'; }, 2000);
    return;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Detect';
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
      ? `<div class="log-error">${entry.errors.join('; ')}</div>`
      : '';
    const chResults = (entry.channelResults || []).map(ch =>
      `<div style="font-size:11px;color:#777;padding-left:8px;">${ch.name}: ${ch.scraped} scraped, ${ch.new} new${ch.old ? ', ' + ch.old + ' old' : ''}${ch.known ? ', ' + ch.known + ' known' : ''}</div>`
    ).join('');
    return `
      <div class="log-entry">
        <span class="log-time">${timeStr}</span> —
        <span class="log-stat">${entry.channelsProcessed} channels, ${entry.newItemsFound} new</span>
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
      <span class="log-time">${timeStr}</span> — HTTP ${rawMatch[2]}
      <div class="log-error">${rawMatch[1]}</div>
      <div class="log-raw">${rawMatch[3]}</div>`;
  } else {
    const linkHtml = playlistUrl
      ? `<div style="margin-top:4px"><a href="${playlistUrl}" target="_blank" style="color:#4af;font-size:11px;word-break:break-all;">${playlistUrl}</a></div>`
      : '';
    entry.innerHTML = `
      <span class="log-time">${timeStr}</span>
      <div class="${isError ? 'log-error' : 'log-stat'}">${displayMsg}</div>${linkHtml}`;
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

function showProgress(data) {
  progressPanel.classList.add('visible');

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
    progressFill.classList.remove('indeterminate');
    progressFill.style.width = '100%';
    if (data.phase === 'done') {
      progressFill.style.background = '#44bb44';
    } else {
      progressFill.style.background = '#ff6666';
    }
    scanning = false;
    setTimeout(() => {
      progressPanel.classList.remove('visible');
      progressFill.style.background = '';
      progressFill.style.width = '0%';
      const btn = document.getElementById('btnRunNow');
      btn.disabled = false;
      btn.textContent = 'Scan';
      btn.classList.remove('running');
    }, 4000);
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
    // Reuse the progress bar for push updates
    progressPanel.classList.add('visible');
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
      progressFill.classList.remove('indeterminate');
      progressFill.style.width = '100%';
      progressFill.style.background = message.phase === 'done' ? '#44bb44' : '#ff6666';
      pushing = false;

      // Log result persistently in settings push log
      appendPushLog(message.phase, message.message || '');

      setTimeout(() => {
        progressPanel.classList.remove('visible');
        progressFill.style.background = '';
        progressFill.style.width = '0%';
        progressCounts.textContent = '';
        const btn = document.getElementById('btnPushPlaylist');
        btn.disabled = false;
        btn.textContent = '▶ YouTube';
        btn.classList.remove('running');
      }, 4000);
    }
  }
});

// Diagnostics
document.getElementById('btnRunDiag').addEventListener('click', async () => {
  const btn = document.getElementById('btnRunDiag');
  const container = document.getElementById('diagResults');
  btn.disabled = true;
  btn.textContent = 'Testing...';
  container.innerHTML = '<div class="diag-test"><span class="diag-label" style="color:#888">Opening YouTube and testing selectors...</span></div>';

  try {
    const response = await chrome.runtime.sendMessage({ action: 'RUN_DIAGNOSTICS' });
    const { results, passed } = response;

    const icons = { pass: '✅', fail: '❌', warn: '⚠️' };
    const classes = { pass: 'diag-pass', fail: 'diag-fail', warn: 'diag-warn' };

    let html = results.map(r => `
      <div class="diag-test">
        <span class="diag-icon">${icons[r.status]}</span>
        <span class="diag-label">${r.label}</span>
        <span class="diag-value ${classes[r.status]}">${r.value}</span>
      </div>
    `).join('');

    const failCount = results.filter(r => r.status === 'fail').length;
    const warnCount = results.filter(r => r.status === 'warn').length;

    if (failCount === 0) {
      html += `<div class="diag-summary pass">${results.length} tests passed${warnCount > 0 ? `, ${warnCount} warnings` : ''} — selectors are working</div>`;
    } else {
      html += `<div class="diag-summary fail">${failCount} test${failCount > 1 ? 's' : ''} failed — YouTube DOM may have changed. Update content-scraper.js selectors.</div>`;
    }

    container.innerHTML = html;
  } catch (err) {
    container.innerHTML = `<div class="diag-summary fail">Diagnostic error: ${err.message}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Run Selector Test';
  }
});

// Clear snapshots
document.getElementById('btnClearSnapshots').addEventListener('click', async () => {
  await chrome.storage.local.set({ channelSnapshots: {}, scrapeLog: [] });
  document.getElementById('btnClearSnapshots').textContent = 'Cleared!';
  loadScrapeLog();
  setTimeout(() => { document.getElementById('btnClearSnapshots').textContent = 'Reset Snapshots'; }, 2000);
});

// Refresh queue when side panel becomes visible again
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    loadQueue(false);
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
