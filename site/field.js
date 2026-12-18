(() => {
  const canvas = document.getElementById('field');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const hero = canvas.parentElement;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');

  const MARK_W = 144;
  const MARK_H = 377;
  const BAR = 55;
  const RIGHT_X = 89;
  const GAP_TOP = 171.5;
  const GAP_BOT = 205.5;

  let W = 0;
  let H = 0;
  let dpr = 1;
  let step = 9;
  let cols = [];
  let mark = null;
  let pulses = [];
  let ripples = [];
  const pointer = { x: -1e4, y: -1e4, active: false, last: 0 };
  const ghost = { x: -1e4, y: -1e4 };
  let voiceLevel = 0;
  let voiceTarget = 0;
  const start = performance.now();
  let lastT = start;
  let running = false;
  let visible = true;
  let raf = 0;

  function layout() {
    const r = hero.getBoundingClientRect();
    W = Math.round(r.width);
    H = Math.round(r.height);
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const narrow = W < 640;
    step = narrow ? 7 : W < 1100 ? 8 : 9;

    let mh;
    let cx;
    let top;
    if (narrow) {
      mh = Math.min(H * 0.2, 190);
      cx = W / 2;
      top = Math.max(76, H * 0.1);
    } else {
      mh = Math.min(H * 0.66, 620);
      cx = W < 1100 ? W * 0.76 : Math.min(W * 0.73, W / 2 + 430);
      top = (H - mh) / 2;
    }
    const s = mh / MARK_H;
    const left = cx - (MARK_W * s) / 2;
    mark = {
      s,
      top,
      bot: top + mh,
      l0: left,
      l1: left + BAR * s,
      r0: left + RIGHT_X * s,
      r1: left + MARK_W * s,
      g0: top + GAP_TOP * s,
      g1: top + GAP_BOT * s,
      cx,
      cy: top + mh / 2,
    };

    hero.style.setProperty('--mx', `${((mark.cx / W) * 100).toFixed(2)}%`);
    hero.style.setProperty('--my', `${((mark.cy / H) * 100).toFixed(2)}%`);
    const n = Math.ceil(W / step) + 1;
    const offset = ((W - (n - 1) * step) / 2) % step;
    cols = [];
    for (let i = 0; i < n; i++) {
      const x = Math.round(offset + i * step) + 0.5;
      const inLeft = x >= mark.l0 && x <= mark.l1;
      const inRight = x >= mark.r0 && x <= mark.r1;
      cols.push({
        x,
        bar: inLeft ? 1 : inRight ? 2 : 0,
        open: 0,
        seed: Math.abs(Math.sin(i * 12.9898) * 43758.5453) % 1,
        gaps: null,
        delay: Math.abs(x - mark.cx) / Math.max(W, 1),
      });
    }
    pulses = [];
    const count = Math.round(n / (narrow ? 5 : 4));
    for (let i = 0; i < count; i++) pulses.push(newPulse(true));
  }

  function newPulse(anywhere) {
    const c = Math.floor(Math.random() * cols.length);
    const len = 30 + Math.random() * 80;
    return {
      c,
      y: anywhere ? Math.random() * H : -len - Math.random() * H * 0.6,
      len,
      v: 40 + Math.random() * 120,
      a: 0.35 + Math.random() * 0.5,
    };
  }

  function gapsFor(col, t, still) {
    const gaps = [];
    const px = pointer.active ? pointer.x : ghost.x;
    const py = pointer.active ? pointer.y : ghost.y;
    const dx = col.x - px;
    const sigma = W < 640 ? 46 : 70;
    const want = (pointer.active ? 22 : 14) * Math.exp(-(dx * dx) / (2 * sigma * sigma));
    col.open = still ? want : col.open + (want - col.open) * 0.18;
    if (col.open > 0.6) gaps.push([py - col.open, py + col.open]);

    for (const r of ripples) {
      const age = (t - r.t) / 1000;
      const front = age * 520;
      const d = Math.abs(col.x - r.x) - front;
      const amp = 16 * Math.exp(-(d * d) / (2 * 26 * 26)) * Math.max(0, 1 - age / 1.6);
      if (amp > 0.6) gaps.push([r.y - amp, r.y + amp]);
    }

    if (voiceLevel > 0.01) {
      const wobble = 0.75 + 0.25 * Math.sin(t / 140 + col.seed * 40);
      const h = voiceLevel * 30 * wobble;
      const mid = (mark.g0 + mark.g1) / 2;
      if (h > 0.6) gaps.push([mid - h, mid + h]);
    }
    return gaps;
  }

  function segs(a, b, gaps, out) {
    let parts = [[a, b]];
    for (const [g0, g1] of gaps) {
      const next = [];
      for (const [s0, s1] of parts) {
        if (g1 <= s0 || g0 >= s1) {
          next.push([s0, s1]);
          continue;
        }
        if (g0 > s0) next.push([s0, g0]);
        if (g1 < s1) next.push([g1, s1]);
      }
      parts = next;
    }
    for (const p of parts) if (p[1] - p[0] > 0.5) out.push(p);
  }

  function draw(t, still) {
    const intro = still ? 1 : Math.min(1, (t - start) / 1500);
    ctx.clearRect(0, 0, W, H);

    const faint = new Path2D();
    const near = new Path2D();
    const jade = new Path2D();
    const px = pointer.active ? pointer.x : ghost.x;

    for (const col of cols) {
      const local = still ? 1 : easeOut(clamp((intro - col.delay * 0.55) / 0.45, 0, 1));
      if (local <= 0) continue;
      const reach = H * local;
      const gaps = gapsFor(col, t, still);
      col.gaps = gaps;
      const isNear = Math.abs(col.x - px) < 140;
      const target = isNear ? near : faint;
      const out = [];
      if (col.bar) {
        const jt = mark.top;
        const jb = mark.bot;
        segs(0, Math.min(jt, reach), gaps, out);
        segs(jb, reach, gaps, out);
        for (const [a, b] of out) {
          target.moveTo(col.x, a);
          target.lineTo(col.x, b);
        }
        const jgaps = col.bar === 2 ? gaps.concat([[mark.g0, mark.g1]]) : gaps;
        const jout = [];
        segs(jt, Math.min(jb, reach), jgaps, jout);
        for (const [a, b] of jout) {
          jade.moveTo(col.x, a);
          jade.lineTo(col.x, b);
        }
      } else {
        segs(0, reach, gaps, out);
        for (const [a, b] of out) {
          target.moveTo(col.x, a);
          target.lineTo(col.x, b);
        }
      }
    }

    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(64, 96, 76, 0.55)';
    ctx.stroke(faint);
    ctx.strokeStyle = 'rgba(110, 150, 124, 0.7)';
    ctx.stroke(near);
    const markAlpha = still ? 1 : easeOut(clamp((t - start - 500) / 1100, 0, 1));
    ctx.strokeStyle = `rgba(83, 229, 154, ${0.95 * markAlpha + 0.05})`;
    ctx.lineWidth = 1.25;
    ctx.stroke(jade);

    if (!still) {
      ctx.lineWidth = 1;
      for (const p of pulses) {
        const col = cols[p.c];
        if (!col) continue;
        const grad = ctx.createLinearGradient(0, p.y - p.len, 0, p.y);
        grad.addColorStop(0, 'rgba(154, 242, 192, 0)');
        grad.addColorStop(1, `rgba(154, 242, 192, ${p.a * intro})`);
        ctx.strokeStyle = grad;
        const out = [];
        segs(p.y - p.len, p.y, col.gaps || [], out);
        ctx.beginPath();
        for (const [a, b] of out) {
          ctx.moveTo(col.x, a);
          ctx.lineTo(col.x, b);
        }
        ctx.stroke();
      }
    }
  }

  function tick(t) {
    raf = 0;
    const dt = Math.min(0.05, (t - lastT) / 1000);
    lastT = t;

    voiceLevel += (voiceTarget - voiceLevel) * (voiceTarget > voiceLevel ? 0.35 : 0.08);

    if (!pointer.active || t - pointer.last > 2600) {
      pointer.active = false;
      const k = (t - start) / 1000;
      ghost.x = mark.cx + Math.sin(k * 0.23) * W * 0.36 - W * 0.12;
      ghost.y = mark.cy + Math.sin(k * 0.31 + 1.3) * H * 0.22;
    }

    for (const p of pulses) {
      p.y += p.v * dt;
      if (p.y - p.len > H) Object.assign(p, newPulse(false));
    }
    ripples = ripples.filter((r) => t - r.t < 1600);

    draw(t, false);
    if (running) raf = requestAnimationFrame(tick);
  }

  function play() {
    if (reduce.matches || !visible || document.hidden) return;
    if (!running) {
      running = true;
      lastT = performance.now();
      raf = requestAnimationFrame(tick);
    }
  }

  function pause() {
    running = false;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  }

  function still() {
    pause();
    ghost.x = -1e4;
    draw(performance.now(), true);
  }

  function refresh() {
    layout();
    if (reduce.matches) still();
    else play();
  }

  function local(e) {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  hero.addEventListener(
    'pointermove',
    (e) => {
      const p = local(e);
      pointer.x = p.x;
      pointer.y = p.y;
      pointer.active = true;
      pointer.last = performance.now();
      if (reduce.matches) draw(performance.now(), true);
    },
    { passive: true }
  );

  hero.addEventListener('pointerleave', () => {
    pointer.active = false;
    if (reduce.matches) {
      pointer.x = -1e4;
      draw(performance.now(), true);
    }
  });

  hero.addEventListener('pointerdown', (e) => {
    if (e.target.closest('a, button')) return;
    if (reduce.matches) return;
    const p = local(e);
    ripples.push({ x: p.x, y: p.y, t: performance.now() });
    if (ripples.length > 6) ripples.shift();
  });

  const io = new IntersectionObserver((entries) => {
    visible = entries[0].isIntersecting;
    if (visible) play();
    else pause();
  });
  io.observe(hero);

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) pause();
    else play();
  });

  let resizeTimer = 0;
  let lastWidth = 0;
  new ResizeObserver(() => {
    const w = hero.clientWidth;
    const h = hero.clientHeight;
    if (w === lastWidth && Math.abs(h - H) < 120 && cols.length) return;
    lastWidth = w;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(refresh, cols.length ? 120 : 0);
  }).observe(hero);

  reduce.addEventListener('change', refresh);

  const btn = document.getElementById('voice');
  const note = document.getElementById('voice-note');
  const label = btn.querySelector('.voice-label');
  const dot = btn.querySelector('.dot');
  let stream = null;
  let audio = null;
  let meter = 0;

  let starting = false;

  async function startVoice() {
    if (!navigator.mediaDevices?.getUserMedia) {
      note.textContent =
        'This browser cannot share a microphone with the page. The lines still follow your pointer.';
      note.classList.add('warn');
      return;
    }
    starting = true;
    btn.setAttribute('aria-busy', 'true');
    try {
      label.textContent = 'Asking for the microphone…';
      audio = new (window.AudioContext || window.webkitAudioContext)();
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
      if (audio.state === 'suspended') await audio.resume();
      const src = audio.createMediaStreamSource(stream);
      const analyser = audio.createAnalyser();
      analyser.fftSize = 1024;
      src.connect(analyser);
      const buf = new Float32Array(analyser.fftSize);
      btn.setAttribute('aria-pressed', 'true');
      label.textContent = 'Listening · tap to stop';
      note.classList.remove('warn');
      note.textContent = 'Say something. Audio stays in this page; nothing is recorded or sent.';
      const read = () => {
        if (!stream) return;
        analyser.getFloatTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        const rms = Math.sqrt(sum / buf.length);
        voiceTarget = clamp((rms - 0.008) * 9, 0, 1);
        dot.style.transform = `scale(${1 + voiceTarget * 1.2})`;
        if (reduce.matches) {
          voiceLevel = voiceTarget;
          draw(performance.now(), true);
        }
        meter = requestAnimationFrame(read);
      };
      read();
    } catch (err) {
      stopVoice();
      note.textContent =
        err && err.name === 'NotAllowedError'
          ? 'Microphone not allowed. The lines still follow your pointer.'
          : 'No microphone available. The lines still follow your pointer.';
      note.classList.add('warn');
    } finally {
      starting = false;
      btn.removeAttribute('aria-busy');
    }
  }

  function stopVoice() {
    if (meter) cancelAnimationFrame(meter);
    meter = 0;
    if (stream) for (const tr of stream.getTracks()) tr.stop();
    stream = null;
    if (audio) audio.close();
    audio = null;
    voiceTarget = 0;
    if (reduce.matches) {
      voiceLevel = 0;
      draw(performance.now(), true);
    }
    dot.style.transform = '';
    btn.setAttribute('aria-pressed', 'false');
    label.textContent = 'Speak to the lines';
    note.textContent =
      'Your microphone only moves these lines. Audio stays in this page; nothing is recorded or sent.';
  }

  btn.addEventListener('click', () => {
    if (starting) return;
    if (stream) stopVoice();
    else startVoice();
  });

  function clamp(v, a, b) {
    return v < a ? a : v > b ? b : v;
  }
  function easeOut(x) {
    return 1 - (1 - x) ** 3;
  }
})();
