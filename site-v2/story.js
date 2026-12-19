(() => {
  const section = document.getElementById('story');
  const canvas = document.getElementById('story-canvas');
  if (!section || !canvas) return;
  const lines = [...section.querySelectorAll('.story-lines li')];
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const { scene, INK, AGENTS } = window.HNFlow;
  const agents = AGENTS.slice(0, 5);
  const s = scene(canvas, agents.length, 0.42, [0.22, 0.44, 0.64]);
  const STEPS = lines.length;
  let shown = -1;
  let raf = 0;
  let visible = false;

  function ease(x) {
    const c = Math.min(1, Math.max(0, x));
    return c < 0.5 ? 4 * c * c * c : 1 - (-2 * c + 2) ** 3 / 2;
  }

  const STEP_MS = 2800;
  let clock = 0;
  let last = 0;
  let playing = !reduce.matches;
  let manual = 0;
  let until = 0;

  function stepOf() {
    const step = Math.floor(clock / STEP_MS) % STEPS;
    const local = (clock % STEP_MS) / STEP_MS;
    return { step, t: reduce.matches ? 1 : Math.min(1, local / 0.72) };
  }

  function draw(now) {
    const { step, t } = stepOf();
    const e = ease(t);
    const still = reduce.matches;
    const small = s.W < 520;
    s.clear();

    const inLen = step === 0 ? e : 1;
    if (step <= 1) say(step === 0 ? t : 1, step === 1 ? 1 - e : 1);
    s.stroke(s.in, 0, inLen, 2, INK);
    if (step === 0 && inLen < 1) s.dot(s.in(inLen), 3.5, INK);

    const outLen = step < 1 ? 0 : step === 1 ? e * 0.32 : step === 2 ? 0.32 + 0.68 * e : 1;
    const decision = 1;
    for (let i = 0; i < agents.length; i++) {
      const dim = step === 3 && i !== decision ? 0.22 : 1;
      s.stroke((k) => s.out(i, k), 0, outLen, 1.5, `rgba(10, 10, 10, ${0.85 * dim})`);
      if (step === 1 && outLen > 0.02) s.dot(s.out(i, outLen), 2.6, INK);
    }

    if (step === 4) {
      for (let i = 0; i < agents.length; i++)
        s.stroke((k) => s.back(i, k), 0, e, 1.5, 'rgba(10, 10, 10, 0.85)');
    }

    const nodeAlpha = step < 2 ? 0.16 : step === 2 ? 0.16 + 0.84 * e : 1;
    for (let i = 0; i < agents.length; i++) {
      const dim = step === 3 && i !== decision ? 0.3 : 1;
      if (nodeAlpha > 0) {
        const p = s.agents[i];
        s.node(agents[i], p, small ? 18 : 24, nodeAlpha * dim, step === 3 && i === decision);
        if (s.portrait) s.label(agents[i].name, p, 0, i % 2 ? 30 : -30, nodeAlpha * dim, 'center');
        else s.label(agents[i].name, p, 26, 0, nodeAlpha * dim);
      }
    }

    if (!still && step >= 2 && step <= 3) {
      const clock = now / 1000;
      for (let i = 0; i < agents.length; i++) {
        if (step === 3 && i !== decision) continue;
        if (step === 3) continue;
        const k = (clock * 0.45 + i * 0.21) % 1;
        if (k < outLen && k < 0.94) s.dot(s.out(i, k), 2.4, INK);
      }
    }

    if (step === 3) {
      const back = Math.min(1, e * 1.6);
      if (back < 1) s.dot(s.out(decision, 1 - back), 3.5, INK);
      const cardIn = Math.max(0, (e - 0.55) / 0.45);
      if (cardIn > 0) drawCard(cardIn);
    }

    if (step === 4 && e > 0.85) drawMerged((e - 0.85) / 0.15);

    const neoSize = small ? 36 : 46;
    s.mark(s.neo.x, s.neo.y, neoSize, step === 0 ? 0.12 + 0.88 * e : 1);
  }

  const ASK = 'Fix the flaky login test';

  function say(t, a) {
    const n = Math.round(ASK.length * Math.min(1, t * 1.25));
    if (!n || a <= 0) return;
    const ctx = s.ctx;
    const small = s.W < 520;
    const p = s.portrait ? s.in(0.45) : s.in(0.5);
    ctx.save();
    ctx.globalAlpha = a;
    ctx.font = `500 ${small ? 14 : 17}px Inter, system-ui, sans-serif`;
    ctx.fillStyle = INK;
    ctx.textBaseline = 'alphabetic';
    if (s.portrait) {
      ctx.textAlign = 'left';
      ctx.fillText(`“${ASK.slice(0, n)}${n < ASK.length ? '' : '”'}`, p.x + 14, p.y);
    } else {
      ctx.textAlign = 'center';
      ctx.fillText(`“${ASK.slice(0, n)}${n < ASK.length ? '' : '”'}`, p.x, p.y - 16);
    }
    ctx.restore();
  }

  function drawCard(a) {
    const ctx = s.ctx;
    const w = 196;
    const h = 74;
    const x = s.portrait ? s.neo.x - w / 2 : s.neo.x - w / 2;
    const y = s.portrait ? s.neo.y + 40 : s.neo.y - h - 44;
    ctx.save();
    ctx.globalAlpha = a;
    ctx.translate(0, (1 - a) * 8);
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, 12);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = INK;
    ctx.font = '600 13px Inter, system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillText('Approve this action once?', x + 14, y + 22);
    ctx.beginPath();
    ctx.roundRect(x + 14, y + 40, 76, 22, 11);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.font = '600 11px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Approve', x + 52, y + 51);
    ctx.strokeStyle = '#a3a3a3';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(x + 98, y + 40, 72, 22, 11);
    ctx.stroke();
    ctx.fillStyle = '#404040';
    ctx.fillText('Not now', x + 134, y + 51);
    ctx.restore();
  }

  function drawMerged(a) {
    const ctx = s.ctx;
    const p = s.end;
    const q = s.portrait ? { x: p.x, y: p.y - 14 } : { x: p.x - 14, y: p.y };
    ctx.save();
    ctx.globalAlpha = Math.min(1, a);
    ctx.fillStyle = INK;
    ctx.beginPath();
    ctx.arc(q.x, q.y, 13, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(q.x - 5, q.y);
    ctx.lineTo(q.x - 1.5, q.y + 3.5);
    ctx.lineTo(q.x + 5.5, q.y - 4);
    ctx.stroke();
    ctx.restore();
  }

  function sync() {
    const { step } = stepOf();
    if (step === shown) return;
    shown = step;
    lines.forEach((li, k) => {
      li.classList.toggle('on', k === step);
    });
    dots.forEach((d, k) => d.setAttribute('aria-current', k === step ? 'step' : 'false'));
    section.dataset.step = String(step);
  }

  function frame(now) {
    raf = 0;
    const dt = last ? Math.min(100, now - last) : 0;
    last = now;
    if (!reduce.matches) {
      if (playing) clock += dt;
      else if (clock < until) clock = Math.min(until, clock + dt);
    }
    if (manual && now > manual) {
      manual = 0;
      if (!paused) playing = true;
    }
    sync();
    draw(now);
    if (visible && !reduce.matches && (playing || manual || clock < until || stepOf().step >= 2))
      raf = requestAnimationFrame(frame);
    else last = 0;
  }

  function wake() {
    if (!raf && visible) raf = requestAnimationFrame(frame);
  }

  const dots = [...section.querySelectorAll('.story-steps button')];
  const pause = section.querySelector('.story-pause');
  let paused = reduce.matches;

  function go(k) {
    clock = k * STEP_MS;
    until = (k + 1) * STEP_MS - 1;
    playing = false;
    manual = reduce.matches || paused ? 0 : performance.now() + 7000;
    last = 0;
    sync();
    draw(performance.now());
    wake();
  }

  dots.forEach((d, k) => d.addEventListener('click', () => go(k)));
  pause.addEventListener('click', () => {
    paused = !paused;
    playing = !paused && !reduce.matches;
    until = clock;
    manual = 0;
    pause.setAttribute('aria-pressed', String(paused));
    pause.querySelector('span').textContent = paused ? 'Play' : 'Pause';
    wake();
  });

  function settle() {
    paused = reduce.matches;
    playing = !reduce.matches;
    pause.hidden = reduce.matches;
    if (reduce.matches) clock = Math.floor(clock / STEP_MS) * STEP_MS;
    sync();
    draw(performance.now());
    wake();
  }

  new IntersectionObserver((entries) => {
    visible = entries[0].isIntersecting;
    wake();
  }).observe(section);
  new ResizeObserver(() => {
    s.resize();
    sync();
    draw(performance.now());
  }).observe(canvas);
  reduce.addEventListener('change', settle);
  document.addEventListener('visibilitychange', () => {
    last = 0;
    if (!document.hidden) wake();
  });
  window.addEventListener('hn-logo', () => draw(performance.now()));
  settle();
  for (const a of agents) if (a.logo) window.HNFlow.loadLogo(a.id, a.logo);
  if (document.fonts) document.fonts.ready.then(() => draw(performance.now()));
  window.addEventListener('load', () => draw(performance.now()));
})();
