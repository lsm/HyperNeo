(() => {
  const form = document.getElementById('composer');
  const input = document.getElementById('ask');
  const list = document.getElementById('todos');
  const empty = document.getElementById('empty');
  const live = document.getElementById('live');
  const canvas = document.getElementById('map');
  if (!form || !canvas) return;
  const ctx = canvas.getContext('2d');
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');

  const NODES = [
    { id: 'claude', name: 'Claude Code' },
    { id: 'codex', name: 'Codex' },
    { id: 'copilot', name: 'Copilot' },
    { id: 'cursor', name: 'Cursor' },
    { id: 'antigravity', name: 'Antigravity' },
    { id: 'desktop', name: 'Desktop control' },
    { id: 'session', name: 'HyperNeo session' },
    { id: 'claude-desktop', name: 'Claude Desktop' },
  ];
  const CODERS = ['claude', 'codex', 'copilot', 'cursor', 'antigravity', 'claude-desktop'];
  const COLORS = {
    todo: [130, 149, 137],
    doing: [138, 188, 244],
    blocked: [239, 194, 118],
    done: [83, 229, 154],
    failed: [243, 139, 128],
  };
  const LABEL = {
    todo: 'todo',
    doing: 'doing',
    blocked: 'needs you',
    done: 'done',
    failed: 'failed',
  };

  let coderTurn = Math.floor(Math.random() * CODERS.length);
  const todos = [];
  let seq = 0;
  let W = 0;
  let H = 0;
  let dpr = 1;
  let center = { x: 0, y: 0 };
  let visible = false;
  let raf = 0;
  let neoPulse = 0;

  function kind(text) {
    const t = text.toLowerCase();
    if (
      /^\s*(hi|hello|hey|yo|thanks|thank you|good (morning|night|evening)|how are you|你好|谢谢|早)(\W|$)/.test(
        t
      ) &&
      t.length < 30
    )
      return 'talk';
    if (
      /(cancel|unsubscribe|pay|buy|order|book|send|email|reply|delete|submit|sign up|renew|退订|取消|付款|购买|预订|发送|删除)/.test(
        t
      )
    )
      return 'desktop';
    if (/(design|spec|rfc|设计)/.test(t)) return 'design';
    if (
      /(fix|bug|test|refactor|build|deploy|code|repo|ci\b|feature|api|merge|crash|flaky|lint|type|migrate|release|app|site|website|page|endpoint|修|测试|代码|重构|部署)/.test(
        t
      )
    )
      return 'code';
    if (!/[\p{L}\p{N}]/u.test(t)) return 'talk';
    if (
      t.length < 60 &&
      /\?\s*$/.test(t) &&
      /^\s*(what|who|why|how|is|are|can|could|do|does|which|when|where|should)\b/.test(t)
    )
      return 'talk';
    return 'research';
  }

  function reply(text) {
    const t = text.toLowerCase();
    if (/[\u4e00-\u9fff]/.test(t)) return /谢/.test(t) ? '“不客气。”' : '“你好。要我帮你做什么？”';
    if (/^\s*(thanks|thank you)/.test(t)) return '“Any time.”';
    if (/^\s*good night/.test(t)) return '“Good night. I will keep things moving.”';
    if (/\?\s*$/.test(t) && !/^\s*how are you/.test(t))
      return 'Answered in the conversation. No worker needed.';
    if (!/[\p{L}\p{N}]/u.test(t)) return '“🙂”';
    return '“Hi. What should I carry for you?”';
  }

  function nextCoder() {
    const id = CODERS[coderTurn % CODERS.length];
    coderTurn++;
    return id;
  }

  function actionWord(text) {
    const t = text.toLowerCase();
    if (/(cancel|unsubscribe|退订|取消)/.test(t)) return ['Cancel', 'cancelled'];
    if (/(pay|buy|order|购买|付款)/.test(t)) return ['Pay', 'paid'];
    if (/(book|预订)/.test(t)) return ['Book', 'booked'];
    if (/(send|email|reply|发送)/.test(t)) return ['Send', 'sent'];
    if (/(delete|删除)/.test(t)) return ['Delete', 'deleted'];
    if (/(submit|sign up|renew)/.test(t)) return ['Submit', 'submitted'];
    return ['Confirm', 'confirmed'];
  }

  function plan(text, k) {
    if (k === 'talk') {
      return { node: null, steps: [], end: reply(text) };
    }
    if (k === 'desktop') {
      const [verb, past] = actionWord(text);
      return {
        node: 'desktop',
        steps: ['Desktop worker opened the right window', 'Read the page and found the button'],
        card: {
          ask: `Approve this exact action once?`,
          rows: [
            ['window', 'Browser · account page'],
            ['target', `Button “${verb}”`],
            ['action', 'Press once'],
          ],
          yes: 'Approve once',
          after: ['Checked that nothing changed', 'Pressed once'],
          left: 'Left for you. Nothing was pressed.',
        },
        end: `Done · ${past}, with your approval`,
      };
    }
    if (k === 'design') {
      return {
        node: nextCoder(),
        steps: [
          'Brief sent, with matching memories',
          'Design written on a fresh branch',
          'Pull request opened',
          'Checks and review bot passed',
        ],
        card: {
          ask: 'Sign off the design?',
          rows: [
            ['label', 'human-merge'],
            ['checks', 'passed'],
            ['review', 'approved'],
          ],
          yes: 'Sign off',
          after: ['Merged after your sign-off'],
          left: 'Held for your sign-off.',
        },
        end: 'Done · pull request merged',
      };
    }
    if (k === 'code') {
      return {
        node: nextCoder(),
        steps: [
          'Brief sent, with matching memories',
          'Working on a fresh branch',
          'Pull request opened',
          'CI running',
          'Review bot approved',
          'Merged',
        ],
        end: 'Done · pull request merged',
      };
    }
    return {
      node: 'session',
      steps: ['Searching the web', 'Comparing what it found', 'Writing it up'],
      end: 'Done · report saved in your HyperNeo folder',
    };
  }

  function add(text) {
    const clean = text.replace(/\s+/g, ' ').trim().slice(0, 90);
    if (!clean) return;
    const k = kind(clean);
    const p = plan(clean, k);
    const node = p.node ? NODES.find((n) => n.id === p.node) : null;
    const todo = {
      id: ++seq,
      text: clean,
      kind: k,
      plan: p,
      node,
      state: 'todo',
      step: 0,
      total: p.steps.length + (p.card ? p.card.after.length + 1 : 0) + 1,
      born: performance.now(),
      changed: performance.now(),
      el: null,
    };
    todos.unshift(todo);
    render(todo);
    neoPulse = performance.now();
    wake();

    if (!node) {
      later(todo, 600, () => finish(todo, p.end));
      return;
    }
    later(todo, 650, () => {
      setState(todo, 'doing', `Picked ${node.name}`);
      runSteps(todo, p.steps, 0, () => {
        if (p.card) ask(todo);
        else finish(todo, p.end);
      });
    });
  }

  function runSteps(todo, steps, i, done) {
    if (i >= steps.length) {
      done();
      return;
    }
    later(todo, 900 + Math.random() * 900, () => {
      todo.step++;
      setStep(todo, steps[i]);
      runSteps(todo, steps, i + 1, done);
    });
  }

  function later(todo, ms, fn) {
    setTimeout(() => {
      if (todos.includes(todo)) fn();
    }, ms);
  }

  function setState(todo, state, line) {
    todo.state = state;
    todo.changed = performance.now();
    const el = todo.el;
    el.dataset.state = state;
    el.querySelector('.pill').textContent = LABEL[state];
    if (line) setStep(todo, line, true);
    else bar(todo);
    wake();
  }

  function setStep(todo, line, quiet) {
    const step = todo.el.querySelector('.step');
    step.textContent = line;
    bar(todo);
    if (!quiet) todo.changed = performance.now();
    wake();
  }

  function bar(todo) {
    const pct =
      todo.state === 'done'
        ? 100
        : Math.min(96, Math.round(((todo.step + 0.5) / todo.total) * 100));
    todo.el.querySelector('.bar i').style.width = `${pct}%`;
  }

  function ask(todo) {
    const c = todo.plan.card;
    setState(todo, 'blocked', 'Waiting for you');
    announce(`${todo.text}: needs you. ${c.ask}`);
    const card = document.createElement('div');
    card.className = 'card';
    card.setAttribute('role', 'group');
    card.setAttribute('aria-label', c.ask);
    const q = document.createElement('p');
    q.textContent = c.ask;
    const dl = document.createElement('dl');
    for (const [k, v] of c.rows) {
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v;
      dl.append(dt, dd);
    }
    const acts = document.createElement('div');
    acts.className = 'acts';
    const yes = document.createElement('button');
    yes.type = 'button';
    yes.className = 'yes';
    yes.textContent = c.yes;
    const no = document.createElement('button');
    no.type = 'button';
    no.className = 'no';
    no.textContent = 'Not now';
    acts.append(yes, no);
    card.append(q, dl, acts);
    todo.el.append(card);

    yes.addEventListener('click', () => {
      const hadFocus = card.contains(document.activeElement);
      card.remove();
      if (hadFocus) todo.el.focus();
      setState(todo, 'doing', 'Approved by you');
      runSteps(todo, c.after, 0, () => finish(todo, todo.plan.end));
    });
    no.addEventListener('click', () => {
      setStep(todo, c.left);
      no.remove();
      yes.focus();
    });
  }

  function finish(todo, line) {
    todo.step = todo.total;
    setState(todo, 'done', line);
    announce(`${todo.text}: ${line}`);
    trim();
  }

  function trim() {
    const done = todos.filter((t) => t.state === 'done');
    for (const t of done.slice(12)) {
      todos.splice(todos.indexOf(t), 1);
      t.el.remove();
    }
  }

  function announce(text) {
    live.textContent = text;
  }

  function render(todo) {
    const li = document.createElement('li');
    li.className = 'todo';
    li.dataset.state = todo.state;
    li.tabIndex = -1;
    const head = document.createElement('div');
    head.className = 'todo-head';
    const title = document.createElement('span');
    title.className = 'todo-title';
    title.textContent = todo.text;
    const pill = document.createElement('span');
    pill.className = 'pill';
    pill.textContent = LABEL.todo;
    head.append(title, pill);
    const meta = document.createElement('div');
    meta.className = 'todo-meta';
    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = todo.node ? todo.node.name : 'Neo';
    const step = document.createElement('span');
    step.className = 'step';
    step.textContent = todo.node ? 'Finding the right place' : 'Reading';
    meta.append(who, step);
    const b = document.createElement('div');
    b.className = 'bar';
    b.append(document.createElement('i'));
    li.append(head, meta, b);
    todo.el = li;
    list.prepend(li);
    empty.hidden = true;
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!input.value.trim()) {
      input.focus();
      return;
    }
    add(input.value);
    input.value = '';
  });

  for (const chip of document.querySelectorAll('.chip')) {
    chip.addEventListener('click', () => add(chip.dataset.ask));
  }

  function layout() {
    const r = canvas.getBoundingClientRect();
    W = Math.max(1, Math.round(r.width));
    H = Math.max(1, Math.round(r.height));
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    center = { x: W / 2, y: H / 2 };
    ctx.font = `500 ${W < 420 ? 11 : 12}px Inter, system-ui, sans-serif`;
    let side = 0;
    NODES.forEach((n, i) => {
      const a = -Math.PI / 2 + (i / NODES.length) * Math.PI * 2;
      if (Math.abs(Math.cos(a)) > 0.2) side = Math.max(side, ctx.measureText(n.name).width);
    });
    const rx = W < 560 ? W / 2 - 58 : W / 2 - side - 34;
    const ry = H / 2 - (H < 320 ? 34 : 54);
    NODES.forEach((n, i) => {
      const a = -Math.PI / 2 + (i / NODES.length) * Math.PI * 2;
      n.x = center.x + Math.cos(a) * rx;
      n.y = center.y + Math.sin(a) * ry;
      n.a = a;
    });
    draw(performance.now());
  }

  function rgba(c, a) {
    return `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${a})`;
  }

  function curve(n) {
    const mx = (center.x + n.x) / 2;
    const my = (center.y + n.y) / 2;
    const nx = -(n.y - center.y);
    const ny = n.x - center.x;
    const len = Math.hypot(nx, ny) || 1;
    const bend = 0.16 * Math.hypot(n.x - center.x, n.y - center.y);
    return { cx: mx + (nx / len) * bend, cy: my + (ny / len) * bend };
  }

  function at(n, c, t) {
    const u = 1 - t;
    return {
      x: u * u * center.x + 2 * u * t * c.cx + t * t * n.x,
      y: u * u * center.y + 2 * u * t * c.cy + t * t * n.y,
    };
  }

  function drawMark(x, y, h, color) {
    const s = h / 176;
    const w = 102 * s;
    ctx.fillStyle = color;
    const x0 = x - w / 2;
    const y0 = y - h / 2;
    round(x0, y0, 42 * s, 176 * s, 6 * s);
    round(x0 + 60 * s, y0, 42 * s, 79 * s, 6 * s);
    round(x0 + 60 * s, y0 + 97 * s, 42 * s, 79 * s, 6 * s);
  }

  function round(x, y, w, h, r) {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    ctx.fill();
  }

  function draw(now) {
    ctx.clearRect(0, 0, W, H);
    const still = reduce.matches;
    const small = W < 420;

    ctx.lineWidth = 1;
    ctx.setLineDash([2, 5]);
    ctx.strokeStyle = 'rgba(43, 64, 51, 0.9)';
    ctx.beginPath();
    ctx.ellipse(
      center.x,
      center.y,
      Math.abs(NODES[2].x - center.x),
      Math.abs(NODES[0].y - center.y),
      0,
      0,
      Math.PI * 2
    );
    ctx.stroke();
    ctx.setLineDash([]);

    const load = {};
    const doneCount = {};
    for (const t of todos) {
      if (!t.node) continue;
      if (t.state === 'done') doneCount[t.node.id] = (doneCount[t.node.id] || 0) + 1;
      else load[t.node.id] = t.state;
    }

    for (let i = todos.length - 1; i >= 0; i--) {
      const t = todos[i];
      if (!t.node || t.state === 'todo') continue;
      const n = t.node;
      const c = curve(n);
      const col = COLORS[t.state];
      const age = (now - t.changed) / 1000;
      const alpha = t.state === 'done' ? Math.max(0.12, 0.9 - age * 0.6) : 0.55;
      ctx.strokeStyle = rgba(col, alpha);
      ctx.lineWidth = t.state === 'done' ? 1 : 1.5;
      ctx.beginPath();
      ctx.moveTo(center.x, center.y);
      ctx.quadraticCurveTo(c.cx, c.cy, n.x, n.y);
      ctx.stroke();

      if (!still && t.state === 'doing') {
        for (let k = 0; k < 3; k++) {
          const p = ((now / 1000) * 0.55 + k / 3 + t.id * 0.137) % 1;
          const q = at(n, c, p);
          ctx.fillStyle = rgba(col, 0.9);
          ctx.beginPath();
          ctx.arc(q.x, q.y, 2.1, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      if (t.state === 'blocked') {
        const p = still ? 0.5 : 1 - (((now / 1000) * 0.4) % 1);
        const q = at(n, c, p);
        ctx.fillStyle = rgba(col, 1);
        ctx.beginPath();
        ctx.arc(q.x, q.y, 3, 0, Math.PI * 2);
        ctx.fill();
      }
      if (t.state === 'done' && age < 1.2 && !still) {
        const q = at(n, c, Math.min(1, 1 - age / 1.2));
        ctx.fillStyle = rgba(col, 1 - age / 1.2);
        ctx.beginPath();
        ctx.arc(q.x, q.y, 3, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    ctx.font = `500 ${small ? 11 : 12}px Inter, system-ui, sans-serif`;
    ctx.textBaseline = 'middle';
    for (const n of NODES) {
      const st = load[n.id];
      const col = st ? COLORS[st] : null;
      const r = 4.5;
      if (col) {
        const breathe = still ? 0.4 : 0.35 + 0.25 * Math.sin(now / 260);
        ctx.fillStyle = rgba(col, breathe * 0.5);
        ctx.beginPath();
        ctx.arc(n.x, n.y, r + 6, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = col ? rgba(col, 1) : doneCount[n.id] ? 'rgba(83, 229, 154, 0.85)' : '#2b4033';
      ctx.beginPath();
      ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
      ctx.fill();

      const compact = W < 560;
      const right = !compact && Math.cos(n.a) > 0.2;
      const left = !compact && Math.cos(n.a) < -0.2;
      const above = compact ? Math.sin(n.a) < -0.01 : Math.sin(n.a) < -0.6;
      const below = compact ? !above : Math.sin(n.a) > 0.6;
      ctx.textAlign = right ? 'left' : left ? 'right' : 'center';
      const lx = n.x + (right ? 11 : left ? -11 : 0);
      const ly = n.y + (above ? -15 : below ? 15 : 0);
      ctx.fillStyle = col || doneCount[n.id] ? '#f2f4ef' : '#a0b0a5';
      ctx.fillText(n.name, lx, ly);
      if (doneCount[n.id]) {
        const w = ctx.measureText(n.name).width;
        const bx = right ? lx + w + 6 : left ? lx - w - 6 : lx + w / 2 + 6;
        ctx.save();
        ctx.font = `500 ${small ? 10 : 11}px ui-monospace, Menlo, monospace`;
        ctx.textAlign = left ? 'right' : 'left';
        ctx.fillStyle = 'rgba(83, 229, 154, 0.9)';
        ctx.fillText(`✓${doneCount[n.id]}`, bx, ly);
        ctx.restore();
      }
    }

    const since = (now - neoPulse) / 1000;
    if (!still && since < 1.4) {
      ctx.strokeStyle = `rgba(83, 229, 154, ${0.5 * (1 - since / 1.4)})`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(center.x, center.y, 26 + since * 60, 0, Math.PI * 2);
      ctx.stroke();
    }
    const needs = todos.some((t) => t.state === 'blocked');
    ctx.fillStyle = 'rgba(7, 17, 12, 1)';
    ctx.beginPath();
    ctx.arc(center.x, center.y, 30, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = needs ? 'rgba(239, 194, 118, 0.7)' : 'rgba(83, 229, 154, 0.35)';
    ctx.lineWidth = 1;
    ctx.stroke();
    drawMark(center.x, center.y, 26, '#53e59a');
    ctx.textAlign = 'center';
    ctx.font = `600 ${small ? 11 : 12}px Inter, system-ui, sans-serif`;
    ctx.fillStyle = '#f2f4ef';
    ctx.fillText('Neo', center.x, center.y + 46);
  }

  function busy(now) {
    if (reduce.matches) return false;
    if (now - neoPulse < 1500) return true;
    return todos.some(
      (t) =>
        t.state === 'doing' ||
        t.state === 'blocked' ||
        (t.state === 'done' && now - t.changed < 1600)
    );
  }

  function frame(now) {
    raf = 0;
    draw(now);
    if (visible && busy(now)) raf = requestAnimationFrame(frame);
  }

  function wake() {
    if (!visible) return;
    if (reduce.matches) {
      draw(performance.now());
      return;
    }
    if (!raf) raf = requestAnimationFrame(frame);
  }

  new IntersectionObserver((entries) => {
    visible = entries[0].isIntersecting;
    if (visible) wake();
  }).observe(canvas);

  new ResizeObserver(layout).observe(canvas);
  reduce.addEventListener('change', () => draw(performance.now()));
  if (document.fonts) document.fonts.ready.then(() => draw(performance.now()));

  document.addEventListener('keydown', (e) => {
    if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    e.preventDefault();
    input.focus({ preventScroll: true });
    input
      .closest('.stage')
      .scrollIntoView({ block: 'nearest', behavior: reduce.matches ? 'auto' : 'smooth' });
  });
})();
