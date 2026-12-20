// The word model and the microphone, shared by the side panel and the page that
// teaches new words. Everything runs on this device: the sound goes from the
// microphone to the bundled model and nowhere else.
const VoiceEngine = (() => {
  // The model's fixed word list, in output order
  const WORDS = ['_background_noise_', '_unknown_', 'down', 'eight', 'five', 'four', 'go', 'left', 'nine',
    'no', 'one', 'right', 'seven', 'six', 'stop', 'three', 'two', 'up', 'yes', 'zero'];

  let modelPromise = null;

  // Loaded the first time it's needed
  function loadModel() {
    modelPromise ??= (async () => {
      // tf.min.js evaluates a string if this is undeclared, which extensions forbid
      self.regeneratorRuntime = self.regeneratorRuntime;
      await new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = '/voice/tf.min.js';
        script.onload = resolve;
        script.onerror = () => reject(new Error('Could not load tf.min.js'));
        document.head.append(script);
      });
      const manifest = await (await fetch('/voice/model/model.json')).json();
      const groups = manifest.weightsManifest;
      const parts = await Promise.all(groups.flatMap(g => g.paths)
        .map(async path => (await fetch(`/voice/model/${path}`)).arrayBuffer()));
      const base = await tf.loadLayersModel(tf.io.fromMemory({
        modelTopology: manifest.modelTopology,
        weightSpecs: groups.flatMap(g => g.weights),
        weightData: await new Blob(parts).arrayBuffer(),
      }));
      // The layer before the answer describes any sound, not just the fixed words
      const model = tf.model({
        inputs: base.inputs,
        outputs: [base.outputs[0], base.layers[base.layers.length - 2].output],
      });
      await predict(model, new Float32Array(VoiceCore.WINDOW)); // the first run is slow
      return model;
    })().catch((e) => { modelPromise = null; throw e; });
    return modelPromise;
  }

  async function predict(model, clip) {
    const outputs = tf.tidy(() =>
      model.predict(tf.tensor4d(VoiceCore.spectrogram(clip), [1, VoiceCore.FRAMES, VoiceCore.BINS, 1])));
    const [scores, features] = await Promise.all(outputs.map(output => output.data()));
    tf.dispose(outputs);
    return { scores, features };
  }

  // { word, score, features }: the closest fixed word, how sure the model is, and
  // a fingerprint to compare with taught words
  async function recognise(clip) {
    const { scores, features } = await predict(await loadModel(), clip);
    const score = Math.max(...scores);
    return { word: WORDS[scores.indexOf(score)], score, features };
  }

  async function openMic() {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const context = new AudioContext({ sampleRate: VoiceCore.SAMPLE_RATE });
    try {
      await context.audioWorklet.addModule('/voice/voice-worklet.js');
      const finder = new VoiceCore.WordFinder();
      const feed = new AudioWorkletNode(context, 'mic-feed', {
        numberOfOutputs: 0,
        channelCount: 1,
        channelCountMode: 'explicit',
        processorOptions: { blockSize: VoiceCore.HOP },
      });
      context.createMediaStreamSource(stream).connect(feed);
      await context.resume();
      return { stream, context, feed, finder };
    } catch (e) {
      closeMic({ stream, context });
      throw e;
    }
  }

  function closeMic({ stream, context, feed }) {
    if (feed) feed.port.onmessage = null;
    stream.getTracks().forEach(track => track.stop());
    context.close();
  }

  return { loadModel, recognise, openMic, closeMic };
})();
