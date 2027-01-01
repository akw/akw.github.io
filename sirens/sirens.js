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

  // --- The sirens ----------------------------------------------------------

  // Shared "horn loudspeaker" sound for the electronic sirens.
  const speaker = {
    drive: 2.5,
    filters: [
      { type: 'highpass', freq: 380, Q: 0.7 },
      { type: 'peaking', freq: 1800, Q: 1.2, gain: 5 },
      { type: 'lowpass', freq: 5000, Q: 0.8 },
    ],
    oscs: [
      { type: 'square', gain: 0.35 },
      { type: 'sawtooth', gain: 0.15 },
    ],
  };

  const SIRENS = [
    {
      name: 'Air raid',
      desc: 'Wind-up civil-defence siren',
      color: '#f0a63a',
      flash: '1.2s',
      // Two rotors with different port counts give the eerie dual-tone chord.
      oscs: [
        { type: 'sawtooth', ratio: 1, gain: 0.45 },
        { type: 'sawtooth', ratio: 1.2, gain: 0.35 },
        { type: 'triangle', ratio: 2, gain: 0.1 },
      ],
      noise: { ratio: 1.5, Q: 3, gain: 0.7 },
      filters: [
        { type: 'highpass', freq: 70 },
        { type: 'lowpass', freq: 1800, Q: 0.5 },
      ],
      level: 0.55,
      from: 40,
      attack: 0.6,
      release: 4,
      spinDown: true,
      cycle(p, t) {
        p.glide(560, t, 1.6);     // wind up and hold at the top
        p.glide(120, t + 8, 2.8); // coast down, then wind up again
        return 16;
      },
    },
    {
      name: 'European hi-lo',
      desc: 'Two-tone pneumatic horn',
      color: '#3e8bff',
      flash: '0.7s',
      // Pairs of slightly detuned horns beat against each other.
      oscs: [
        { type: 'sawtooth', ratio: 1, gain: 0.3 },
        { type: 'sawtooth', ratio: 1.007, gain: 0.25 },
        { type: 'square', ratio: 0.996, gain: 0.12 },
      ],
      drive: 1.5,
      filters: [
        { type: 'highpass', freq: 250 },
        { type: 'peaking', freq: 1400, Q: 1, gain: 4 },
        { type: 'lowpass', freq: 3200, Q: 0.7 },
      ],
      level: 0.45,
      from: 466,
      cycle(p, t) {
        p.glide(466, t, 0.02);        // B flat
        p.glide(622, t + 0.7, 0.02);  // E flat, a fourth above
        return 1.4;
      },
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
      desc: 'Fast electronic sweep',
      color: '#ffd23f',
      flash: '0.16s',
      ...speaker,
      level: 0.35,
      from: 650,
      cycle(p, t) {
        p.lin(1500, t + 0.17);
        p.lin(650, t + 0.33);
        return 0.33;
      },
    },
    {
      name: 'Police wail',
      desc: 'Slow electronic sweep',
      color: '#8b5cf6',
      flash: '1.1s',
      ...speaker,
      level: 0.35,
      from: 650,
      cycle(p, t) {
        p.exp(1500, t + 2.3);
        p.exp(650, t + 4.6);
        return 4.6;
      },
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

  function setState(i, on) {
    const btn = buttons[i];
    btn.setAttribute('aria-pressed', String(on));
    btn.querySelector('.state').textContent = on ? 'Playing · tap to stop' : 'Tap to start';
  }

  function toggle(i) {
    const voice = playing.get(i);
    if (voice) {
      voice.stop();
      playing.delete(i);
      setState(i, false);
    } else {
      playing.set(i, startVoice(SIRENS[i]));
      setState(i, true);
    }
  }

  function stopAll() {
    for (const [i, voice] of playing) {
      voice.stop();
      setState(i, false);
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
