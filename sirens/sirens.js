'use strict';

/*
 * Six sirens synthesised with the Web Audio API. No audio files.
 *
 * Each siren is a small spec: a set of oscillators (plus optional filtered
 * noise) whose frequencies all follow one "pitch" at fixed ratios, a filter
 * chain that shapes the timbre, and a `cycle(pitch, t)` function that
 * schedules one repeat of the pitch pattern starting at time t and returns
 * its length. A look-ahead timer keeps scheduling cycles while it plays.
 */

(() => {
  const LOOKAHEAD = 1.5; // seconds of pitch automation scheduled ahead
  const TICK_MS = 200;

  let ctx = null;
  let master = null;
  let noiseBuffer = null;
  const volumeInput = document.getElementById('volume');

  function audio() {
    if (!ctx) {
      // Safari 16.4+: play through the silent switch like a media app.
      try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (_) {}

      const AC = window.AudioContext || window.webkitAudioContext;
      ctx = new AC();

      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -14;
      comp.knee.value = 8;
      comp.ratio.value = 8;
      comp.attack.value = 0.003;
      comp.release.value = 0.25;

      master = ctx.createGain();
      master.gain.value = volumeCurve(volumeInput.value);
      master.connect(comp).connect(ctx.destination);

      noiseBuffer = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
      const data = noiseBuffer.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    }
    if (ctx.state !== 'running') ctx.resume();
    return ctx;
  }

  const volumeCurve = (v) => Number(v) ** 2;

  volumeInput.addEventListener('input', () => {
    if (master) master.gain.setTargetAtTime(volumeCurve(volumeInput.value), ctx.currentTime, 0.02);
  });

  // Freeze an AudioParam at its current value, dropping anything scheduled after t.
  function hold(param, t) {
    if (param.cancelAndHoldAtTime) {
      param.cancelAndHoldAtTime(t);
    } else {
      const v = param.value;
      param.cancelScheduledValues(t);
      param.setValueAtTime(v, t);
    }
  }

  // Drives several frequency params together, each at its own ratio.
  class Pitch {
    constructor(targets) { this.targets = targets; }
    each(fn) { for (const [param, ratio] of this.targets) fn(param, ratio); }
    set(v, t) { this.each((p, r) => p.setValueAtTime(v * r, t)); }
    lin(v, t) { this.each((p, r) => p.linearRampToValueAtTime(v * r, t)); }
    exp(v, t) { this.each((p, r) => p.exponentialRampToValueAtTime(v * r, t)); }
    glide(v, t, tc) { this.each((p, r) => p.setTargetAtTime(v * r, t, tc)); }
    hold(t) { this.each((p) => hold(p, t)); }
  }

  function driveCurve(amount) {
    const n = 1024;
    const curve = new Float32Array(n);
    const norm = Math.tanh(amount);
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * 2 - 1;
      curve[i] = Math.tanh(x * amount) / norm;
    }
    return curve;
  }

  function startVoice(spec) {
    const ac = audio();
    const t0 = ac.currentTime + 0.03;

    const bus = ac.createGain();
    let node = bus;
    if (spec.drive) {
      const ws = ac.createWaveShaper();
      ws.curve = driveCurve(spec.drive);
      ws.oversample = '2x';
      node.connect(ws);
      node = ws;
    }
    for (const f of spec.filters) {
      const bq = ac.createBiquadFilter();
      bq.type = f.type;
      bq.frequency.value = f.freq;
      bq.Q.value = f.Q ?? 0.707;
      if (f.gain != null) bq.gain.value = f.gain;
      node.connect(bq);
      node = bq;
    }
    const out = ac.createGain();
    out.gain.value = 0;
    node.connect(out).connect(master);

    const sources = [];
    const targets = [];
    for (const o of spec.oscs) {
      const osc = ac.createOscillator();
      osc.type = o.type;
      const g = ac.createGain();
      g.gain.value = o.gain;
      osc.connect(g).connect(bus);
      targets.push([osc.frequency, o.ratio ?? 1]);
      sources.push(osc);
    }
    if (spec.noise) {
      const src = ac.createBufferSource();
      src.buffer = noiseBuffer;
      src.loop = true;
      const bp = ac.createBiquadFilter();
      bp.type = 'bandpass';
      bp.Q.value = spec.noise.Q;
      const g = ac.createGain();
      g.gain.value = spec.noise.gain;
      src.connect(bp).connect(g).connect(bus);
      targets.push([bp.frequency, spec.noise.ratio ?? 1]);
      sources.push(src);
    }

    const pitch = new Pitch(targets);
    pitch.set(spec.from, t0);
    for (const s of sources) s.start(t0);

    out.gain.setValueAtTime(0, t0);
    out.gain.linearRampToValueAtTime(spec.level, t0 + (spec.attack ?? 0.03));

    let next = t0;
    const schedule = () => {
      while (next < ac.currentTime + LOOKAHEAD) next += spec.cycle(pitch, next);
    };
    schedule();
    const timer = setInterval(schedule, TICK_MS);

    return {
      stop() {
        clearInterval(timer);
        const t = ac.currentTime;
        const release = spec.release ?? 0.05;
        pitch.hold(t);
        hold(out.gain, t);
        if (spec.spinDown) pitch.glide(spec.from, t, release / 3); // mechanical rotor coasting to rest
        out.gain.setTargetAtTime(0, t, release / 5);
        const end = t + release + 0.05;
        for (const s of sources) s.stop(end);
        sources[0].onended = () => out.disconnect();
      },
    };
  }

  // --- Recorded sirens ----------------------------------------------------
  //
  // A recording plays from `start` to `loopEnd`, then loops back to
  // `loopStart` forever. The last `fade` seconds before `loopEnd` are
  // crossfaded with the audio just before `loopStart`, so the jump back is
  // seamless whatever the browser's MP3 decoder does with padding.

  const SAMPLE_RMS = 0.18; // loudness every recording is normalised to
  const downloads = new Map(); // url -> Promise<ArrayBuffer>
  const loops = new Map(); // spec -> Promise<{ buffer, loopStart, loopEnd }>

  function download(url) {
    if (!downloads.has(url)) {
      const p = fetch(url).then((r) => {
        if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
        return r.arrayBuffer();
      });
      p.catch(() => downloads.delete(url)); // allow a retry on the next tap
      downloads.set(url, p);
    }
    return downloads.get(url);
  }

  function loadLoop(spec) {
    if (loops.has(spec)) return loops.get(spec);
    const s = spec.sample;
    const p = download(s.url)
      // Callback form works on old Safari too; slice() because decoding detaches the buffer.
      .then((ab) => new Promise((res, rej) => ctx.decodeAudioData(ab.slice(0), res, rej)))
      .then((src) => {
        const sr = src.sampleRate;
        const i0 = Math.round(s.start * sr);
        const ls = Math.round(s.loopStart * sr);
        const le = Math.min(Math.round(s.loopEnd * sr), src.length);
        const fade = Math.min(Math.round(s.fade * sr), ls - i0);
        const buffer = ctx.createBuffer(src.numberOfChannels, le - i0, sr);
        let sum = 0;
        for (let c = 0; c < src.numberOfChannels; c++) {
          const from = src.getChannelData(c);
          const to = buffer.getChannelData(c);
          to.set(from.subarray(i0, le));
          for (let i = 0; i < fade; i++) {
            const k = (i + 0.5) / fade; // equal-power crossfade
            to[le - fade + i - i0] =
              from[le - fade + i] * Math.cos(k * Math.PI / 2) +
              from[ls - fade + i] * Math.sin(k * Math.PI / 2);
          }
          for (let i = ls - i0; i < to.length; i++) sum += to[i] * to[i];
        }
        const rms = Math.sqrt(sum / ((le - ls) * src.numberOfChannels)) || 1;
        return { buffer, gain: SAMPLE_RMS / rms, loopStart: (ls - i0) / sr, loopEnd: (le - i0) / sr };
      });
    p.catch(() => loops.delete(spec)); // allow a retry on the next tap
    loops.set(spec, p);
    return p;
  }

  // Fallback player: a plain <audio> element, looped by jumping back to
  // loopStart. Used when the page is opened from disk (file://), where
  // browsers refuse fetch(), or if fetching/decoding fails for any reason.
  // Seams are rougher and there is no loudness matching, but it plays.
  function startElement(spec, onReady, onFail) {
    const s = spec.sample;
    const el = new Audio(`${s.url}#t=${s.start}`);
    const setVolume = () => { el.volume = Math.min(1, volumeCurve(volumeInput.value)); };
    setVolume();
    volumeInput.addEventListener('input', setVolume);
    let timer = null;
    let stopped = false;
    const cleanup = () => {
      clearInterval(timer);
      volumeInput.removeEventListener('input', setVolume);
      el.pause();
      el.removeAttribute('src');
      el.load();
    };

    el.play().then(() => {
      if (stopped) return;
      timer = setInterval(() => {
        if (el.currentTime >= s.loopEnd || el.ended) {
          el.currentTime = s.loopStart;
          if (el.paused) el.play().catch(() => {});
        }
      }, 15);
      onReady();
    }).catch((err) => {
      console.error(err);
      cleanup();
      if (!stopped) onFail();
    });

    return {
      stop() {
        stopped = true;
        cleanup();
      },
    };
  }

  function startSample(spec, onReady, onFail) {
    if (location.protocol === 'file:') return startElement(spec, onReady, onFail);

    const ac = audio();
    const out = ac.createGain();
    out.gain.value = 0;
    out.connect(master);
    let src = null;
    let stopped = false;
    let fallback = null;

    loadLoop(spec).then((loop) => {
      if (stopped) return;
      src = ac.createBufferSource();
      src.buffer = loop.buffer;
      src.loop = true;
      src.loopStart = loop.loopStart;
      src.loopEnd = loop.loopEnd;
      src.connect(out);
      const t = ac.currentTime + 0.02;
      out.gain.setValueAtTime(0, t);
      out.gain.linearRampToValueAtTime(spec.level * loop.gain, t + (spec.attack ?? 0.03));
      src.start(t);
      onReady();
    }).catch((err) => {
      console.error(err);
      out.disconnect();
      if (!stopped) fallback = startElement(spec, onReady, onFail);
    });

    return {
      stop() {
        stopped = true;
        if (fallback) { fallback.stop(); return; }
        if (!src) { out.disconnect(); return; }
        const t = ac.currentTime;
        const release = spec.release ?? 0.08;
        hold(out.gain, t);
        out.gain.setTargetAtTime(0, t, release / 5);
        if (spec.spinDown) {
          // Slow the recording down as it fades, like the rotor coasting to rest.
          hold(src.playbackRate, t);
          src.playbackRate.setTargetAtTime(0.35, t, release / 2);
        }
        src.stop(t + release + 0.05);
        src.onended = () => out.disconnect();
      },
    };
  }

  // --- The sirens ----------------------------------------------------------

  const SIRENS = [
    {
      name: 'Air raid',
      desc: 'Civil-defence siren, St. Paul MN',
      color: '#f0a63a',
      flash: '1.2s',
      // Recording winds up from rest, then three ~12 s waver cycles loop.
      sample: { url: 'audio/air-raid.mp3', start: 2, loopStart: 14.5, loopEnd: 50.5173, fade: 1.5 },
      level: 1,
      attack: 0.05,
      release: 4,
      spinDown: true,
    },
    {
      name: 'European hi-lo',
      desc: 'French Gendarmerie two-tone',
      color: '#3e8bff',
      flash: '0.55s',
      sample: { url: 'audio/hi-lo.mp3', start: 0.2, loopStart: 1, loopEnd: 19.4325, fade: 0.15 },
      level: 1,
    },
    {
      name: 'US fire truck',
      desc: 'Mechanical rotor wail',
      color: '#e5484d',
      flash: '0.9s',
      oscs: [
        { type: 'sawtooth', ratio: 1, gain: 0.45 },
        { type: 'sawtooth', ratio: 0.5, gain: 0.22 }, // low growl
        { type: 'triangle', ratio: 2, gain: 0.12 },
      ],
      noise: { ratio: 1.5, Q: 4, gain: 0.5 },
      filters: [
        { type: 'highpass', freq: 110 },
        { type: 'lowpass', freq: 3200, Q: 0.6 },
      ],
      level: 0.5,
      from: 60,
      attack: 0.3,
      release: 3.5,
      spinDown: true,
      cycle(p, t) {
        p.glide(1250, t, 0.9);     // quick spin-up
        p.glide(300, t + 3, 2.2);  // long coast down
        return 8;
      },
    },
    {
      name: 'Ambulance yelp',
      desc: 'Whelen electronic yelp',
      color: '#ffd23f',
      flash: '0.166s',
      // The yelp section of a wail/yelp/piercer demo: seven 0.332 s sweeps.
      sample: { url: 'audio/whelen.mp3', start: 5.28, loopStart: 5.34, loopEnd: 7.6641, fade: 0.06 },
      level: 1,
    },
    {
      name: 'US police',
      desc: 'Whelen wail, yelp and piercer',
      color: '#8b5cf6',
      flash: '0.5s',
      // From 4 s: end of a wail, yelp, piercer, then a full wail. The falling wail at
      // the end lines up with the one at the start, 9.208 s apart, so it loops there.
      sample: { url: 'audio/whelen.mp3', start: 4, loopStart: 4.6, loopEnd: 13.8083, fade: 0.1 },
      level: 1,
    },
    {
      name: 'British nee-naw',
      desc: 'Classic two-tone',
      color: '#2fbf71',
      flash: '0.55s',
      oscs: [
        { type: 'square', gain: 0.25 },
        { type: 'triangle', gain: 0.35 },
      ],
      drive: 2,
      filters: [
        { type: 'highpass', freq: 350 },
        { type: 'peaking', freq: 2200, Q: 1, gain: 4 },
        { type: 'lowpass', freq: 4500, Q: 0.7 },
      ],
      level: 0.4,
      from: 920,
      cycle(p, t) {
        p.glide(920, t, 0.01);         // nee
        p.glide(760, t + 0.55, 0.01);  // naw
        return 1.1;
      },
    },
  ];

  // --- UI ------------------------------------------------------------------

  const board = document.getElementById('board');
  const playing = new Map(); // index -> voice

  const STATE_TEXT = {
    off: 'Tap to start',
    loading: 'Loading…',
    on: 'Playing · tap to stop',
    failed: 'Couldn’t load · tap to retry',
  };

  function setState(i, state) {
    const btn = buttons[i];
    btn.setAttribute('aria-pressed', String(state === 'on' || state === 'loading'));
    btn.querySelector('.state').textContent = STATE_TEXT[state];
  }

  function toggle(i) {
    const voice = playing.get(i);
    if (voice) {
      voice.stop();
      playing.delete(i);
      setState(i, 'off');
      return;
    }
    const spec = SIRENS[i];
    if (spec.sample) {
      let v = null;
      setState(i, 'loading');
      v = startSample(
        spec,
        () => { if (playing.get(i) === v) setState(i, 'on'); },
        () => { if (playing.get(i) === v) { playing.delete(i); setState(i, 'failed'); } },
      );
      playing.set(i, v);
    } else {
      playing.set(i, startVoice(spec));
      setState(i, 'on');
    }
  }

  function stopAll() {
    for (const [i, voice] of playing) {
      voice.stop();
      setState(i, 'off');
    }
    playing.clear();
  }

  const buttons = SIRENS.map((s, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'siren';
    btn.style.setProperty('--accent', s.color);
    btn.style.setProperty('--flash', s.flash);
    btn.setAttribute('aria-pressed', 'false');
    btn.innerHTML =
      '<span class="lamp" aria-hidden="true"></span>' +
      `<span class="key" aria-hidden="true">${i + 1}</span>` +
      `<span class="name">${s.name}</span>` +
      `<span class="desc">${s.desc}</span>` +
      '<span class="state">Tap to start</span>';
    btn.addEventListener('click', () => toggle(i));
    board.appendChild(btn);
    return btn;
  });

  document.getElementById('stopAll').addEventListener('click', stopAll);

  // Start downloading recordings now so the first tap plays without a wait.
  if (location.protocol !== 'file:') {
    for (const s of SIRENS) if (s.sample) download(s.sample.url).catch(() => {});
  }

  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.target === volumeInput) return;
    const n = Number(e.key);
    if (n >= 1 && n <= SIRENS.length) {
      toggle(n - 1);
    } else if (e.code === 'Space' || e.key === 'Escape') {
      e.preventDefault();
      stopAll();
    }
  });

  // Mobile browsers suspend audio in the background; pick back up on return.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && ctx && playing.size && ctx.state !== 'running') ctx.resume();
  });
})();
