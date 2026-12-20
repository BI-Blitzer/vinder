// The voice test in Settings: checks the microphone step by step, then asks for
// each command in turn and checks that it's understood and carried out.
const VoiceTest = (() => {
  const WORDS = ['right', 'left', 'down', 'up', 'yes', 'no'];
  const TAUGHT = ['skip', 'undo'];
  const TRIES = 3;
  const LISTEN_MS = 1500;         // for measuring the room
  const SILENT_MS = 7000;         // without a word before giving a hint
  const NOISY_DB = -45;
  const SOUND_DB = -50;
  const ICONS = { pass: '✅', warn: '⚠️', fail: '❌' };

  const $ = id => document.getElementById(id);
  let session = 0;                // bumped on every start/stop; stale async work checks it
  let running = false;
  let mic = null;
  let carryOut = null;            // (word) => Promise<{ label, works }>
  let onBlock = null;             // gets each block of sound
  let asking = null;              // { hear(clip), done(result) } while a word is asked for

  // ---- Display ----

  function addRow(status, label, value, note) {
    const row = document.createElement('div');
    row.className = 'diag-test';
    for (const [name, text] of [['icon', ICONS[status]], ['label', label], ['value', value]]) {
      const span = document.createElement('span');
      span.className = `diag-${name}${name === 'value' ? ` diag-${status}` : ''}`;
      span.textContent = text;
      if (name === 'value') span.title = text;
      row.append(span);
    }
    $('voiceTestResults').append(row);
    if (note) {
      const line = document.createElement('div');
      line.className = 'diag-note';
      line.textContent = note;
      $('voiceTestResults').append(line);
    }
  }

  function summarise(status, text) {
    $('voiceTestSummary').className = `diag-summary ${status}`;
    $('voiceTestSummary').textContent = text;
  }

  function say(prompt, hint = '') {
    $('voiceTestPrompt').textContent = prompt;
    $('voiceTestHint').textContent = hint;
  }

  function showRunning(on) {
    running = on;
    $('btnVoiceTest').textContent = on ? 'Stop Voice Test' : 'Run Voice Test';
    $('voiceTestLive').classList.toggle('hidden', !on);
    $('btnVoiceTestNext').classList.add('hidden');
    $('voiceTestLevel').style.width = '0';
  }

  // ---- Microphone ----

  const loudness = block => 10 * Math.log10(block.reduce((sum, x) => sum + x * x, 0) / block.length + 1e-10);
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

  function micProblem(e, permission) {
    if (e.name === 'NotFoundError') return ['Not found', 'Plug in a microphone, then run the test again.'];
    if (e.name === 'NotReadableError') return ['In use or unavailable', 'Another app may be using the microphone. Close it, or unplug the microphone and plug it back in.'];
    if (e.name === 'NotAllowedError' && permission === 'granted') {
      return ['Blocked by your computer', 'In your system\'s privacy settings, let desktop apps and this browser use the microphone. On Windows: Settings > Privacy & security > Microphone.'];
    }
    return ['Couldn\'t open it', e.message];
  }

  // Returns whether voice control can hear anything at all
  async function checkMic(current) {
    const devices = await navigator.mediaDevices.enumerateDevices();
    if (!current()) return false;
    if (!devices.some(device => device.kind === 'audioinput')) {
      addRow('fail', 'Microphone', ...micProblem({ name: 'NotFoundError' }));
      return false;
    }

    const { state } = await navigator.permissions.query({ name: 'microphone' });
    if (!current()) return false;
    if (state !== 'granted') {
      addRow('fail', 'Permission', state === 'denied' ? 'Blocked' : 'Not allowed yet',
        'Use the button below to allow the microphone, then run the test again.');
      $('btnVoiceTestAllow').classList.remove('hidden');
      return false;
    }
    addRow('pass', 'Permission', 'Allowed');

    let opened;
    try {
      opened = await VoiceEngine.openMic();
    } catch (e) {
      console.error('[vInder] Voice test:', e);
      if (current()) addRow('fail', 'Microphone', ...micProblem(e, state));
      return false;
    }
    if (!current()) { VoiceEngine.closeMic(opened); return false; }
    mic = opened;
    const [track] = mic.stream.getAudioTracks();
    track.onended = () => {
      if (mic !== opened) return;
      addRow('fail', 'Microphone', 'Disconnected', 'Plug it back in, then run the test again.');
      finish('fail', 'The microphone was disconnected during the test');
    };
    mic.feed.port.onmessage = ({ data }) => {
      const db = loudness(data);
      $('voiceTestLevel').style.width = `${Math.min(100, Math.max(0, (db + 70) * 1.8))}%`;
      onBlock?.(db);
      const clip = opened.finder.push(data);
      if (clip) asking?.hear(clip);
    };
    addRow('pass', 'Microphone', track.label || 'Connected',
      'Not the one you want? Change it in your browser\'s microphone settings.');
    return true;
  }

  async function checkRoom(current) {
    say('Stay quiet for a moment...');
    const levels = [];
    onBlock = db => levels.push(db);
    await wait(LISTEN_MS);
    onBlock = null;
    if (!current()) return false;
    if (!levels.length) {
      addRow('fail', 'Sound', 'Nothing arriving', 'Unplug the microphone and plug it back in, or restart the browser.');
      return false;
    }
    // The quieter part, so a cough or a word doesn't count as room noise
    const noise = levels.sort((a, b) => a - b)[Math.floor(levels.length * 0.2)];
    if (noise > NOISY_DB) addRow('warn', 'Background noise', 'Noisy', 'Commands may be missed. Try somewhere quieter, or move the microphone closer.');
    else addRow('pass', 'Background noise', 'Low');
    return true;
  }

  async function checkModel(current) {
    say('Loading the speech model...');
    try {
      await VoiceEngine.loadModel();
    } catch (e) {
      console.error('[vInder] Voice test:', e);
      if (current()) addRow('fail', 'Speech model', 'Didn\'t load', 'Reload vInder on your browser\'s extensions page.');
      return false;
    }
    if (current()) addRow('pass', 'Speech model', 'Loaded');
    return current();
  }

  // ---- Commands ----

  // Asks for one word. Resolves to 'pass', 'warn', 'fail' or 'skipped', or null if
  // the test was stopped.
  async function checkWord(word, current) {
    let tries = 0;
    let loudest = -Infinity;
    let hintTimer = null;
    let queue = Promise.resolve();
    const prompt = `Say "${word}"`;

    const hint = () => {
      const [track] = mic.stream.getAudioTracks();
      say(prompt, track.muted || loudest < -90 ? 'No sound at all. Check the microphone isn\'t muted, and that it\'s the right one.'
        : loudest < SOUND_DB ? 'Only very quiet sound so far. Speak up, or move closer to the microphone.'
        : 'Sound is coming through, but not a single word. Say just the word, then pause.');
    };
    const expectWord = (message) => {
      say(prompt, message);
      clearTimeout(hintTimer);
      hintTimer = setTimeout(hint, SILENT_MS);
    };

    const result = await new Promise((resolve) => {
      const judge = async (clip) => {
        if (!asking || asking.done !== resolve) return;
        const heard = await Voice.identify(clip, 'hold');
        if (!current() || asking?.done !== resolve) return;
        if (heard.word === word) { resolve(heard); return; }
        tries++;
        const instead = heard.word ? `Heard "${heard.word}" instead.` : 'Heard something, but couldn\'t make out the word.';
        if (tries >= TRIES) resolve({ word: null, instead });
        else expectWord(`${instead} Try again.`);
      };
      asking = {
        done: resolve,
        hear(clip) {
          clearTimeout(hintTimer);
          queue = queue.then(() => judge(clip)).catch((e) => {
            console.error('[vInder] Voice test:', e);
            resolve({ word: null, instead: 'The speech model failed.' });
          });
        },
      };
      onBlock = (db) => { loudest = Math.max(loudest, db); };
      expectWord('');
    });
    clearTimeout(hintTimer);
    onBlock = null;
    asking = null;
    if (!current()) return null;

    const label = `"${word}"`;
    if (result === 'skipped') {
      addRow('warn', label, 'Not tested');
      return 'skipped';
    }
    if (!result.word) {
      addRow('fail', label, 'Not recognised', `${result.instead} ${Voice.knows(word)
        ? 'Teaching it again may help.' : 'Say it a little more slowly, or use the keys for this one.'}`);
      return 'fail';
    }
    if (word === 'stop') {
      addRow(...(result.sure ? ['pass', label, 'Voice off'] : unsure(label, 'Voice off')));
      return result.sure ? 'pass' : 'warn';
    }
    let outcome;
    try {
      outcome = await carryOut(word);
    } catch (e) {
      console.error('[vInder] Voice test:', e);
      outcome = { works: false };
    }
    if (!current()) return null;
    if (!outcome.works) {
      addRow('fail', label, 'Heard, but didn\'t work', 'The word was understood, but the change wasn\'t saved. Reload vInder on your browser\'s extensions page.');
      return 'fail';
    }
    addRow(...(result.sure ? ['pass', label, outcome.label] : unsure(label, outcome.label)));
    return result.sure ? 'pass' : 'warn';
  }

  const unsure = (label, value) => ['warn', label, value,
    'Works while you hold V, but wasn\'t clear enough for hands-free.'];

  // ---- Running ----

  async function start() {
    if (Voice.mode !== 'off') Voice.stop(); // or the test words would act on the queue
    stop();
    const mine = session;
    const current = () => mine === session;
    $('voiceTestResults').replaceChildren();
    summarise('hidden', '');
    $('btnVoiceTestAllow').classList.add('hidden');
    showRunning(true);
    say('Checking the microphone...');
    $('voiceTestLive').scrollIntoView({ block: 'start' });
    try {
      const ready = await checkMic(current) && await checkRoom(current) && await checkModel(current);
      if (!current()) return;
      if (!ready) { finish('fail', 'Voice control can\'t work yet. See above for how to fix it.'); return; }

      const words = [...WORDS, ...TAUGHT.filter(Voice.knows), 'stop'];
      const results = [];
      $('btnVoiceTestNext').classList.remove('hidden');
      for (const word of words) {
        results.push(await checkWord(word, current));
        if (!current()) return;
      }
      const count = status => results.filter(result => result === status).length;
      if (count('pass') === words.length) {
        finish('pass', `The microphone and all ${words.length} commands work`);
      } else {
        const parts = [`${count('pass') + count('warn')} of ${words.length} commands work`];
        if (count('warn')) parts.push(`${count('warn')} only while holding V`);
        if (count('skipped')) parts.push(`${count('skipped')} not tested`);
        finish(count('fail') ? 'fail' : 'warn', parts.join(', '));
      }
    } catch (e) {
      console.error('[vInder] Voice test:', e);
      if (current()) finish('fail', `The test stopped unexpectedly: ${e.message}`);
    }
  }

  function finish(status, text) {
    stop();
    summarise(status, text);
  }

  function stop() {
    if (!running) return;
    session++;
    if (mic) VoiceEngine.closeMic(mic);
    mic = null;
    onBlock = null;
    asking?.done(null);
    asking = null;
    showRunning(false);
  }

  return {
    init(options) {
      carryOut = options.carryOut;
      $('btnVoiceTest').addEventListener('click', () => {
        if (running) finish('warn', 'Test stopped');
        else start();
      });
      $('btnVoiceTestNext').addEventListener('click', () => asking?.done('skipped'));
      $('btnVoiceTestAllow').addEventListener('click', () => Voice.allow());
    },
    stop() { if (running) finish('warn', 'Test stopped'); },
  };
})();
