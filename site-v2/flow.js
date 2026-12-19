(() => {
  const INK = '#0a0a0a';
  const logos = {};

  function loadLogo(id, src) {
    if (!src || logos[id]) return;
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => window.dispatchEvent(new Event('hn-logo'));
    img.src = src;
    logos[id] = img;
  }

  function scene(canvas, agentCount, cy = 0.5, py = [0.2, 0.5, 0.86]) {
    const ctx = canvas.getContext('2d');
    const s = {
      ctx,
      W: 0,
      H: 0,
      portrait: false,
      neo: { x: 0, y: 0 },
      start: { x: 0, y: 0 },
      end: { x: 0, y: 0 },
      agents: [],
      n: agentCount,
      bg: '#ffffff',
    };

    s.resize = () => {
      const r = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      s.W = Math.max(1, Math.round(r.width));
      s.H = Math.max(1, Math.round(r.height));
      canvas.width = Math.round(s.W * dpr);
      canvas.height = Math.round(s.H * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      s.portrait = s.H > s.W * 1.05;
      layout();
    };

    function layout() {
      const { W, H } = s;
      s.agents = [];
      if (s.portrait) {
        s.start = { x: W / 2, y: 0 };
        s.neo = { x: W / 2, y: H * py[0] };
        s.end = { x: W / 2, y: H * py[2] };
        const span = W * 0.7;
        for (let i = 0; i < s.n; i++) {
          const k = s.n === 1 ? 0.5 : i / (s.n - 1);
          s.agents.push({ x: W / 2 - span / 2 + span * k, y: H * py[1] + (i % 2 ? H * 0.05 : 0) });
        }
      } else {
        const y = H * cy;
        s.start = { x: 0, y };
        s.neo = { x: W * 0.34, y };
        s.end = { x: W * 0.985, y };
        const span = Math.min(H * 0.74, 520);
        for (let i = 0; i < s.n; i++) {
          const k = s.n === 1 ? 0.5 : i / (s.n - 1);
          s.agents.push({ x: W * 0.76, y: y - span / 2 + span * k });
        }
      }
    }

    function bez(a, b, t) {
      const d = s.portrait ? b.y - a.y : b.x - a.x;
      const c1 = s.portrait ? { x: a.x, y: a.y + d * 0.5 } : { x: a.x + d * 0.5, y: a.y };
      const c2 = s.portrait ? { x: b.x, y: b.y - d * 0.5 } : { x: b.x - d * 0.5, y: b.y };
      const u = 1 - t;
      return {
        x: u * u * u * a.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * b.x,
        y: u * u * u * a.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * b.y,
      };
    }
    s.out = (i, t) => bez(s.neo, s.agents[i], t);
    s.back = (i, t) => bez(s.agents[i], s.end, t);
    s.in = (t) => ({
      x: s.start.x + (s.neo.x - s.start.x) * t,
      y: s.start.y + (s.neo.y - s.start.y) * t,
    });

    s.clear = () => ctx.clearRect(0, 0, s.W, s.H);

    s.stroke = (fn, t0, t1, width, color) => {
      if (t1 <= t0) return;
      ctx.beginPath();
      const steps = 48;
      for (let k = 0; k <= steps; k++) {
        const p = fn(t0 + ((t1 - t0) * k) / steps);
        if (k) ctx.lineTo(p.x, p.y);
        else ctx.moveTo(p.x, p.y);
      }
      ctx.lineWidth = width;
      ctx.strokeStyle = color;
      ctx.lineCap = 'round';
      ctx.stroke();
    };

    s.dot = (p, r, color) => {
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
    };

    s.mark = (x, y, size, alpha) => {
      const k = size / 32;
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.translate(x - size / 2, y - size / 2);
      ctx.scale(k, k);
      ctx.fillStyle = INK;
      ctx.beginPath();
      ctx.roundRect(0, 0, 32, 32, 8);
      ctx.fill();
      ctx.strokeStyle = '#fafafa';
      ctx.lineCap = 'round';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(9, 7);
      ctx.lineTo(9, 25);
      ctx.stroke();
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(11, 16);
      ctx.bezierCurveTo(16, 16, 18, 9, 24, 9);
      ctx.moveTo(11, 16);
      ctx.lineTo(24, 16);
      ctx.moveTo(11, 16);
      ctx.bezierCurveTo(16, 16, 18, 23, 24, 23);
      ctx.stroke();
      ctx.restore();
    };

    s.node = (agent, p, size, alpha, active) => {
      ctx.save();
      ctx.globalAlpha = alpha;
      const r = size / 2 + 7;
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.lineWidth = active ? 1.5 : 1;
      ctx.strokeStyle = active ? INK : '#d4d4d4';
      ctx.stroke();
      const img = agent.logo && logos[agent.id];
      if (img && img.complete && img.naturalWidth) {
        const ratio = img.naturalWidth / img.naturalHeight || 1;
        const w = ratio >= 1 ? size : size * ratio;
        const h = ratio >= 1 ? size / ratio : size;
        ctx.drawImage(img, p.x - w / 2, p.y - h / 2, w, h);
      } else if (agent.id === 'session') {
        ctx.restore();
        s.mark(p.x, p.y, size, alpha);
        ctx.save();
        ctx.globalAlpha = alpha;
      } else if (agent.id === 'desktop') {
        ctx.strokeStyle = INK;
        ctx.lineWidth = 1.6;
        const w = size * 0.9;
        const h = size * 0.66;
        ctx.beginPath();
        ctx.roundRect(p.x - w / 2, p.y - h / 2, w, h, 3);
        ctx.moveTo(p.x - w / 2, p.y - h / 2 + 5);
        ctx.lineTo(p.x + w / 2, p.y - h / 2 + 5);
        ctx.stroke();
      } else {
        ctx.fillStyle = INK;
        ctx.beginPath();
        ctx.arc(p.x, p.y, size * 0.2, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    };

    s.label = (text, p, dx, dy, alpha, align, weight) => {
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.font = `${weight || 500} 12px Inter, system-ui, sans-serif`;
      ctx.fillStyle = '#525252';
      ctx.textAlign = align || 'left';
      ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round';
      ctx.lineWidth = 5;
      ctx.strokeStyle = s.bg;
      ctx.strokeText(text, p.x + dx, p.y + dy);
      ctx.fillText(text, p.x + dx, p.y + dy);
      ctx.restore();
    };

    s.resize();
    return s;
  }

  const AGENTS = [
    { id: 'claude', name: 'Claude Code', logo: null },
    { id: 'codex', name: 'Codex', logo: null },
    { id: 'copilot', name: 'GitHub Copilot', logo: 'logos/github-invertocat-black.svg' },
    { id: 'cursor', name: 'Cursor', logo: null },
    { id: 'antigravity', name: 'Antigravity', logo: null },
    { id: 'session', name: 'HyperNeo session', logo: null },
    { id: 'desktop', name: 'Desktop control', logo: null },
  ];

  window.HNFlow = { scene, loadLogo, INK, AGENTS };
})();
