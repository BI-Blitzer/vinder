// Teaches vInder how the user says words the bundled model doesn't know.
// "yes" is taught too, so it can be told apart from "skip" (see matchTaught).
const TEACH = ['skip', 'undo', 'yes'];
const TAKES = 3;
const ALIKE = 0.4;          // takes of one word vary, so be lenient about what matches
const PREVIOUS_WORD = 0.7;  // still saying the word before this one
const SILENT_MS = 8000;

const $ = id => document.getElementById(id);
let samples = {};           // { word: [[fingerprint, ...noisier versions], ...] }
let taught = {};            // finished words: { word: [fingerprint, ...] }
let saved = false;
let mic = null;
let session = 0;            // bumped on every start/stop; stale async work checks it
let lastClip = Promise.resolve();
let silentTimer = null;

const currentWord = () => TEACH.find(word => !taught[word]);

function render() {
  const listening = !!mic;
  const word = currentWord();
  const teaching = listening && !!word;
  $('intro').hidden = listening;
  $('say').hidden = $('dots').hidden = !teaching;
  if (teaching) {
    $('say').textContent = `"${word}"`;
    const done = alikeTakes(word).length;
    $('dots').replaceChildren(...Array.from({ length: TAKES }, (_, i) => {
      const dot = document.createElement('span');
      dot.classList.toggle('done', i < done);
      return dot;
    }));
  }
  $('start').hidden = teaching;
  $('start').textContent = saved ? 'Teach again' : Object.keys(samples).length ? 'Continue' : 'Start';
  $('cancel').hidden = !teaching;
  $('forget').hidden = teaching || !saved;
}

function say(message) {
  $('status').textContent = message;
  clearTimeout(silentTimer);
  if (mic && currentWord()) {
    silentTimer = setTimeout(() => {
      say(`Nothing heard yet. Say "${currentWord()}" on its own, a little louder, with a pause after it.`);
    }, SILENT_MS);
  }
}

// The biggest set of takes that sound alike, so a cough or a slip doesn't count
function alikeTakes(word) {
  const takes = samples[word] || [];
  const alike = (a, b) => a === b || a.some(x => VoiceCore.similarity(x, b[0]) >= ALIKE)
    || b.some(x => VoiceCore.similarity(x, a[0]) >= ALIKE);
  return takes.map(take => takes.filter(other => alike(take, other)))
    .reduce((best, group) => (group.length > best.length ? group : best), []);
}

async function fingerprint(clip) {
  return VoiceCore.unitLength((await VoiceEngine.recognise(clip)).features);
}

async function learn(word, clip) {
  const mine = session;
  const take = [];
  for (const version of VoiceCore.withNoise(clip)) take.push(await fingerprint(version));
  if (mine !== session) return;

  const before = TEACH.slice(0, TEACH.indexOf(word)).find(done =>
    taught[done].some(example => VoiceCore.similarity(take[0], example) >= PREVIOUS_WORD));
  if (before) { say(`That sounded like "${before}". Now say "${word}".`); return; }

  const had = alikeTakes(word).length;
  (samples[word] ??= []).push(take);
  const good = alikeTakes(word);
  if (good.length < TAKES) {
    render();
    say(good.length > had ? `Got it. Say "${word}" again.` : `That one sounded different. Say "${word}" again.`);
    return;
  }

  taught[word] = good.flat();
  const next = currentWord();
  if (next) {
    render();
    say(`Got it. Now say "${next}".`);
    return;
  }
  await chrome.storage.local.set({ [StorageKeys.TAUGHT_WORDS]: VoiceCore.packWords(taught) });
  saved = true;
  render();
  say('Saved. Try it: say "skip", "undo" or "yes". When you\'re happy, close this tab.');
}

async function tryOut(clip) {
  const mine = session;
  const word = VoiceCore.matchTaught(await fingerprint(clip), taught);
  if (mine !== session) return;
  say(word ? `Heard "${word}".` : 'Didn\'t catch that. If it keeps happening, teach it again.');
}

// Sounds are handled one at a time, in the order they were made
function hear(clip) {
  const mine = session;
  lastClip = lastClip.then(() => {
    if (mine !== session) return;
    const word = currentWord();
    return word ? learn(word, clip) : tryOut(clip);
  }).catch((e) => {
    console.error('[vInder] Voice setup failed:', e);
    if (mine === session) stop('Something went wrong. Try again.');
  });
}

function stop(message = '') {
  session++;
  if (mic) VoiceEngine.closeMic(mic);
  mic = null;
  render();
  say(message);
}

async function start() {
  stop('Starting the microphone...');
  if (saved) reset();
  $('start').disabled = true;
  const mine = session;
  let opened;
  try {
    opened = await VoiceEngine.openMic();
    await VoiceEngine.loadModel();
  } catch (e) {
    if (opened) VoiceEngine.closeMic(opened);
    if (mine === session) stop(await micProblem(e));
    return;
  } finally {
    $('start').disabled = false;
  }
  if (mine !== session) { VoiceEngine.closeMic(opened); return; }

  mic = opened;
  mic.feed.port.onmessage = ({ data }) => {
    const { finder } = opened;
    finder.tooLong = false;
    const clip = finder.push(data);
    if (clip) hear(clip);
    else if (finder.tooLong && currentWord()) {
      say(`That went on too long for one word. Say just "${currentWord()}", a little quicker, then pause.`);
    }
  };
  mic.stream.getAudioTracks()[0].onended = () => {
    if (mic === opened) stop('Microphone disconnected.');
  };
  render();
  say(`Say "${currentWord()}".`);
}

async function micProblem(e) {
  if (e.name === 'NotFoundError') return 'No microphone found. Plug one in and try again.';
  if (e.name !== 'NotAllowedError') {
    console.error('[vInder] Voice setup failed:', e);
    return 'Couldn\'t start. Try again.';
  }
  const { state } = await navigator.permissions.query({ name: 'microphone' });
  return state === 'denied'
    ? 'The microphone is blocked. Click the icon at the left of the address bar, allow the microphone, then try again.'
    : 'The microphone wasn\'t allowed. Try again when you\'re ready.';
}

function reset() {
  samples = {};
  taught = {};
  saved = false;
}

$('start').addEventListener('click', start);

// Words taught earlier stay as they were until new ones are finished
$('cancel').addEventListener('click', async () => {
  reset();
  stop('Cancelled.');
  await showSaved();
});

$('forget').addEventListener('click', async () => {
  await chrome.storage.local.remove(StorageKeys.TAUGHT_WORDS);
  reset();
  stop('Forgotten. "down" and "up" still work for skip and undo.');
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && (mic || $('start').disabled)) stop(saved ? '' : 'Paused.');
});

async function showSaved() {
  const stored = await chrome.storage.local.get(StorageKeys.TAUGHT_WORDS);
  if (stored[StorageKeys.TAUGHT_WORDS]) {
    taught = VoiceCore.unpackWords(stored[StorageKeys.TAUGHT_WORDS]);
    saved = true;
  }
  render();
}

showSaved().then(() => { if (saved) say('vInder already knows your "skip" and "undo".'); });
