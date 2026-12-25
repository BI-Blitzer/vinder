const test = require('node:test');
const assert = require('node:assert/strict');
const { loadScripts } = require('./helpers/load.js');

const self = {};
loadScripts(['voice/voice-core.js'], { self });
const { HOP, WINDOW, FRAMES, BINS, SAMPLE_RATE, WordFinder, spectrogram, unitLength, similarity, matchTaught, withNoise, packWords, unpackWords } = self.VoiceCore;

// Made-up sound: a steady tone, or the faint hiss of a quiet room
const tone = (hz = 440, level = 0.3, length = HOP) => Float32Array.from({ length }, (_, i) => level * Math.sin(2 * Math.PI * hz * i / SAMPLE_RATE));
const room = () => Float32Array.from({ length: HOP }, (_, i) => (i % 2 ? 1 : -1) * 0.0005);

// Feeds blocks to a finder; returns the clips it gave
const feed = (finder, count, block) => Array.from({ length: count }, () => finder.push(block())).filter(Boolean);
const listening = (options) => {
  const finder = new WordFinder(options);
  feed(finder, 80, room);
  return finder;
};

test('a short sound with silence after it is one word', () => {
  const finder = listening();
  assert.equal(feed(finder, 20, tone).length, 0, 'not while it is going on');
  const clips = feed(finder, 30, room);
  assert.equal(clips.length, 1);
  assert.equal(clips[0].length, WINDOW);
});

test('the word is in the middle of the clip', () => {
  const finder = listening();
  feed(finder, 20, tone);
  const [clip] = feed(finder, 30, room);
  const loud = [];
  for (let at = 0; at < clip.length; at += HOP) loud.push(clip.subarray(at, at + HOP).some(v => Math.abs(v) > 0.1));
  const before = loud.indexOf(true), after = loud.length - 1 - loud.lastIndexOf(true);
  assert.equal(loud.filter(Boolean).length, 20);
  assert.ok(Math.abs(before - after) <= 1, `${before} before, ${after} after`);
});

test('a click is too short and talking is too long', () => {
  const finder = listening();
  feed(finder, 3, tone);
  assert.equal(feed(finder, 30, room).length, 0);
  assert.equal(finder.tooLong, false);
  feed(finder, 60, tone);
  assert.equal(feed(finder, 30, room).length, 0);
  assert.equal(finder.tooLong, true);
  feed(finder, 20, tone);
  assert.equal(feed(finder, 30, room).length, 1);
  assert.equal(finder.tooLong, false);
});

test('a short gap inside a word does not split it', () => {
  const finder = listening();
  feed(finder, 10, tone);
  assert.equal(feed(finder, 5, room).length, 0);
  feed(finder, 10, tone);
  assert.equal(feed(finder, 30, room).length, 1);
});

test('hands-free needs a pause first, except right after a command', () => {
  const finder = listening({ pauseHops: 45 });
  const say = () => { feed(finder, 15, tone); return feed(finder, 20, room).length; };
  assert.equal(say(), 1);
  assert.equal(say(), 0, 'too soon after the last sound');
  feed(finder, 40, room);
  assert.equal(say(), 1);
  finder.accepted();
  assert.equal(say(), 1);
});

test('letting go of the key ends the word at once', () => {
  const finder = listening();
  feed(finder, 15, tone);
  assert.equal(finder.finish().length, WINDOW);
  assert.equal(finder.finish(), null);
});

test('steady background noise is not a word', () => {
  const finder = new WordFinder();
  assert.equal(feed(finder, 300, () => tone(100, 0.02)).length, 0);
});

test('a spectrogram is normalised and shows the pitch', () => {
  const out = spectrogram(tone(2153.32, 0.3, WINDOW)); // the middle of band 100
  assert.equal(out.length, FRAMES * BINS);
  const mean = out.reduce((sum, v) => sum + v, 0) / out.length;
  const variance = out.reduce((sum, v) => sum + (v - mean) ** 2, 0) / out.length;
  assert.ok(Math.abs(mean) < 1e-3 && Math.abs(variance - 1) < 1e-2);
  const frame = out.subarray(0, BINS);
  assert.equal(frame.indexOf(Math.max(...frame)), 100);
  assert.ok(spectrogram(new Float32Array(WINDOW)).every(Number.isFinite), 'silence is fine too');
});

test('a taught word is matched to the closest example, or to nothing', () => {
  const taught = { skip: [unitLength([1, 0, 0, 0])], undo: [unitLength([0, 1, 0, 0]), unitLength([0, 1, 1, 0])] };
  assert.equal(matchTaught([5, 1, 0, 0], taught), 'skip');
  assert.equal(matchTaught([0, 3, 2, 0], taught), 'undo');
  assert.equal(matchTaught([1, 0, 0, 9], taught), null);
  assert.equal(matchTaught([0, 0, 0, 0], taught), null);
  assert.equal(matchTaught([1, 0, 0, 0], {}), null);
});

test('taught words survive being stored', () => {
  const example = unitLength(Array.from({ length: 500 }, (_, i) => (i * 37) % 11));
  const stored = JSON.parse(JSON.stringify(packWords({ skip: [example], empty: [new Float32Array(4)] })));
  const back = unpackWords(stored);
  assert.ok(similarity(back.skip[0], example) > 0.999);
  assert.deepEqual([...back.empty[0]], [0, 0, 0, 0]);
});

test('noisier copies are the same length and still finite', () => {
  const clip = new Float32Array(WINDOW);
  clip.set(tone(), HOP * 10);
  const copies = withNoise(clip);
  assert.equal(copies.length, 3);
  assert.equal(copies[0], clip);
  assert.ok(copies.every(copy => copy.length === WINDOW && copy.every(Number.isFinite)));
});
