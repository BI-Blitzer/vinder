// Voice control for the side panel.
//
// Two ways to listen:
//   hold - while the V key or mic button is held down
//   on   - hands-free, until switched off or "stop" is heard
const Voice = (() => {
  const COMMANDS = ['right', 'left', 'down', 'up', 'yes', 'no', 'stop'];

  // Hands-free has to put up with nearby conversation, so it is pickier:
  // surer of the word, and about a second of quiet before it.
  const RULES = {
    hold: { confidence: 0.6, pauseHops: 0 },
    on: { confidence: 0.85, pauseHops: 45 },
  };
  const TAP_MS = 350;
  const RELEASE_GRACE_MS = 600;   // time to finish a word after letting go

  let mode = 'off';
  let session = 0;                // bumped on every start/stop; stale async work checks it
  let mic = null;                 // { stream, context, finder }
  let taught = {};                // { word: [fingerprint, ...] }, see teach.js
  let lastWord = Promise.resolve();
  let press = null;
  let handlers = { onCommand() {}, onState() {} };

  function setMode(next, message) {
    mode = next;
    if (mic && RULES[mode]) mic.finder.pauseHops = RULES[mode].pauseHops;
    handlers.onState(message);
  }

  // ---- Words ----

  async function loadTaught() {
    const stored = await chrome.storage.local.get(StorageKeys.TAUGHT_WORDS);
    taught = VoiceCore.unpackWords(stored[StorageKeys.TAUGHT_WORDS] || {});
    handlers.onWords?.();
  }

  // Returns { word, sure }: word is null unless it's a command, and sure says
  // whether it was clear enough for hands-free
  async function identify(clip, spokenIn) {
    const { word: closest, score, features } = await VoiceEngine.recognise(clip);
    const own = VoiceCore.matchTaught(features, taught);
    if (own) return { word: own, sure: true };
    const isKnown = COMMANDS.includes(closest) && !(closest in taught)
      && score >= RULES[spokenIn].confidence;
    return { word: isKnown ? closest : null, sure: isKnown && score >= RULES.on.confidence };
  }

  // Words are handled one at a time, in the order they were said
  function hear(clip, spokenIn, finder) {
    lastWord = lastWord.then(async () => {
      const { word } = await identify(clip, spokenIn);
      if (!word) {
        if (spokenIn === 'hold') handlers.onState("Didn't catch that");
        return;
      }
      finder.accepted();
      if (word === 'stop') {
        if (mode === 'on') stop('Voice off');
        return;
      }
      handlers.onCommand(word);
    }).catch((e) => {
      console.error('[vInder] Voice failed:', e);
      if (mode !== 'off') stop("Voice couldn't start");
    });
  }

  // ---- Microphone ----

  async function openPage(name) {
    const url = chrome.runtime.getURL(`voice/${name}.html`);
    const [open] = await chrome.tabs.query({ url });
    if (open) chrome.tabs.update(open.id, { active: true });
    else chrome.tabs.create({ url });
  }

  async function start(nextMode) {
    const mine = ++session;
    setMode(nextMode);
    try {
      // A side panel can't show the microphone prompt, so ask from a tab
      const permission = await navigator.permissions.query({ name: 'microphone' });
      if (mine !== session) return;
      if (permission.state !== 'granted') {
        stop('Allow the microphone in the tab that just opened');
        permission.onchange = () => {
          if (permission.state !== 'granted') return;
          permission.onchange = null;
          if (mode === 'off') setMode('off', 'Microphone ready. Hold V to talk, tap V for hands-free');
        };
        openPage('mic');
        return;
      }

      VoiceEngine.loadModel().catch(() => {});  // hear() reports a failure
      const opened = await VoiceEngine.openMic();
      if (mine !== session) { VoiceEngine.closeMic(opened); return; }

      mic = opened;
      mic.feed.port.onmessage = ({ data }) => {
        const clip = opened.finder.push(data);
        if (clip) hear(clip, mode, opened.finder);
      };
      mic.stream.getAudioTracks()[0].onended = () => {
        if (mic === opened) stop('Microphone disconnected');
      };
      setMode(mode);
    } catch (e) {
      if (mine !== session) return;
      console.error('[vInder] Microphone failed:', e);
      stop(e.name === 'NotFoundError' ? 'No microphone found' : "Couldn't use the microphone");
    }
  }

  function stop(message) {
    session++;
    if (mic) VoiceEngine.closeMic(mic);
    mic = null;
    setMode('off', message);
  }

  // Letting go mid-word still lets the word finish
  async function endHold() {
    const mine = session;
    const current = mic;
    if (current) {
      const until = performance.now() + RELEASE_GRACE_MS;
      while (current.finder.word && performance.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 30));
        if (mine !== session || press) return;
      }
      const clip = current.finder.finish();
      if (clip) hear(clip, 'hold', current.finder);
    }
    if (mode === 'hold') stop();
  }

  // ---- Controls: hold to talk, tap to switch hands-free on or off ----

  function pressDown() {
    if (press) return;
    press = { at: performance.now(), wasOn: mode === 'on' };
    if (mode === 'off') start('hold');
  }

  function pressUp({ cancelled = false } = {}) {
    if (!press) return;
    const { at, wasOn } = press;
    press = null;
    const tapped = !cancelled && performance.now() - at < TAP_MS;
    if (wasOn) {
      if (tapped) stop('Voice off');
    } else if (mode === 'hold') {
      if (tapped) setMode('on');
      else endHold();
    }
  }

  function toggle() {
    if (mode === 'off') start('on');
    else stop('Voice off');
  }

  return {
    init(h) {
      handlers = h;
      loadTaught();
      chrome.storage.onChanged.addListener((changes) => {
        if (changes[StorageKeys.TAUGHT_WORDS]) loadTaught();
      });
    },
    teach() {
      if (mode !== 'off') stop(); // or the practice words would act on the queue
      openPage('teach');
    },
    allow() { openPage('mic'); },
    knows(word) { return word in taught; },
    identify,
    pressDown, pressUp, toggle, stop,
    get mode() { return mode; },
    get ready() { return !!mic; },
  };
})();
