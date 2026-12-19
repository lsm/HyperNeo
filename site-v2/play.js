(() => {
  const form = document.getElementById('composer');
  const input = document.getElementById('ask');
  const list = document.getElementById('todos');
  const live = document.getElementById('live');
  const canvas = document.getElementById('play-canvas');
  if (!form || !canvas) return;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const { scene, INK, AGENTS } = window.HNFlow;
  const s = scene(canvas, AGENTS.length);
  s.bg = '#f5f5f5';
  const byId = Object.fromEntries(AGENTS.map((a, i) => [a.id, i]));
  const CODERS = ['claude', 'codex', 'copilot', 'cursor', 'antigravity'];
  const LABEL = { todo: 'todo', doing: 'doing', blocked: 'needs you', done: 'done' };
  let turn = Math.floor(Math.random() * CODERS.length);
  const todos = [];
  let seq = 0;
  let raf = 0;
  let visible = false;
  let sent = -1e9;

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
      /(fix|bug|test|refactor|build|deploy|code|repo|ci\b|feature|api|merge|crash|flaky|lint|type|migrate|release|app|site|website|page|endpoint|add\b|dark mode|\bui\b|component|parser|function|schema|css|修|测试|代码|重构|部署)/.test(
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
    if (/[一-鿿]/.test(t)) return /谢/.test(t) ? '“不客气。”' : '“你好。要我帮你做什么？”';
    if (/^\s*(thanks|thank you)/.test(t)) return '“Any time.”';
    if (/^\s*good night/.test(t)) return '“Good night.”';
    if (/^\s*good (morning|evening)/.test(t))
      return `“Good ${t.match(/morning|evening/)[0]}. What should I carry?”`;
    if (/\?\s*$/.test(t) && !/^\s*how are you/.test(t)) return 'Answered. No agent needed.';
    if (!/[\p{L}\p{N}]/u.test(t)) return '“🙂”';
    return '“Hi. What should I carry?”';
  }

  function verb(text) {
    const t = text.toLowerCase();
    if (/(cancel|unsubscribe|退订|取消)/.test(t)) return ['Cancel', 'Cancelled'];
    if (/(pay|buy|order|购买|付款)/.test(t)) return ['Pay', 'Paid'];
    if (/(book|预订)/.test(t)) return ['Book', 'Booked'];
    if (/(send|email|reply|发送)/.test(t)) return ['Send', 'Sent'];
    if (/(delete|删除)/.test(t)) return ['Delete', 'Deleted'];
    return ['Confirm', 'Done'];
  }

  function plan(text, k) {
    if (k === 'talk') return { agent: null, steps: [], end: reply(text) };
    if (k === 'desktop') {
      const [v, past] = verb(text);
      return {
        agent: 'desktop',
        steps: ['Opened the window', 'Found the button'],
        card: {
          ask: `Press “${v}” once?`,
          yes: 'Approve',
          after: ['Pressed once'],
          left: 'Waiting. Nothing pressed.',
        },
        end: `${past}, with your approval`,
      };
    }
    const agent = k === 'research' ? 'session' : CODERS[turn++ % CODERS.length];
    if (k === 'design') {
      return {
        agent,
        steps: ['Branch opened', 'Design written', 'PR opened', 'Checks passed'],
        card: {
          ask: 'Sign off the design?',
          yes: 'Sign off',
          after: ['Merged'],
          left: 'Held for your sign-off.',
        },
        end: 'Merged',
      };
    }
    if (k === 'code')
      return {
        agent,
        steps: ['Branch opened', 'PR opened', 'CI running', 'Review passed'],
        end: 'Merged',
      };
    return { agent, steps: ['Searching', 'Comparing', 'Writing'], end: 'Report saved' };
  }

  function add(raw) {
    const text = raw.replace(/\s+/g, ' ').trim().slice(0, 90);
    if (!text) return;
    const p = plan(text, kind(text));
    const todo = {
      id: ++seq,
      text,
      p,
      i: p.agent ? byId[p.agent] : -1,
      state: 'todo',
      changed: performance.now(),
      step: 0,
      total: p.steps.length + (p.card ? 2 : 0) + 1,
    };
    todos.unshift(todo);
    render(todo);
    sent = performance.now();
    wake();
    if (todo.i < 0) {
      later(todo, 500, () => finish(todo, p.end));
      return;
    }
    later(todo, 600, () => {
      set(todo, 'doing', AGENTS[todo.i].name);
      steps(todo, p.steps, 0, () => (p.card ? ask(todo) : finish(todo, p.end)));
    });
  }

  function later(todo, ms, fn) {
    setTimeout(() => todos.includes(todo) && fn(), ms);
  }

  function steps(todo, list, i, done) {
    if (i >= list.length) return done();
    later(todo, 800 + Math.random() * 800, () => {
      todo.step++;
      line(todo, list[i]);
      steps(todo, list, i + 1, done);
    });
  }

  function set(todo, state, text) {
    todo.state = state;
    todo.changed = performance.now();
    todo.el.dataset.state = state;
    todo.el.querySelector('.pill').textContent = LABEL[state];
    if (text) line(todo, text);
    wake();
  }

  function line(todo, text) {
    todo.el.querySelector('.step').textContent = text;
    const pct =
      todo.state === 'done'
        ? 100
        : Math.min(94, Math.round(((todo.step + 0.5) / todo.total) * 100));
    todo.el.style.setProperty('--pct', `${pct}%`);
    wake();
  }

  function ask(todo) {
    const c = todo.p.card;
    set(todo, 'blocked', c.ask);
    live.textContent = `${todo.text}: ${c.ask}`;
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
    todo.el.append(acts);
    yes.addEventListener('click', () => {
      const had = acts.contains(document.activeElement);
      acts.remove();
      if (had) todo.el.focus();
      todo.step++;
      set(todo, 'doing', 'Approved');
      steps(todo, c.after, 0, () => finish(todo, todo.p.end));
    });
    no.addEventListener('click', () => {
      line(todo, c.left);
      no.remove();
      yes.focus();
    });
  }

  function finish(todo, text) {
    todo.step = todo.total;
    set(todo, 'done', text);
    live.textContent = `${todo.text}: ${text}`;
    const done = todos.filter((t) => t.state === 'done');
    for (const t of done.slice(8)) {
      todos.splice(todos.indexOf(t), 1);
      t.el.remove();
    }
  }

  function render(todo) {
    const li = document.createElement('li');
    li.className = 'todo';
    li.dataset.state = 'todo';
    li.tabIndex = -1;
    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = todo.text;
    const pill = document.createElement('span');
    pill.className = 'pill';
    pill.textContent = LABEL.todo;
    const step = document.createElement('span');
    step.className = 'step';
    step.textContent = todo.i < 0 ? 'Neo' : 'Routing';
    li.append(title, pill, step);
    todo.el = li;
    list.prepend(li);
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
  for (const chip of document.querySelectorAll('.chip'))
    chip.addEventListener('click', () => add(chip.dataset.ask));

  function draw(now) {
    const still = reduce.matches;
    const small = s.W < 520;
    s.clear();
    const since = (now - sent) / 1000;
    s.stroke(s.in, 0, 1, 1.5, 'rgba(10, 10, 10, 0.25)');
    if (!still && since < 0.7) s.dot(s.in(since / 0.7), 3.2, INK);

    const state = {};
    for (let k = todos.length - 1; k >= 0; k--) {
      const t = todos[k];
      if (t.i < 0 || t.state === 'todo') continue;
      const age = (now - t.changed) / 1000;
      if (t.state === 'done') {
        const a = Math.max(0, 1 - age / 2.2);
        if (a > 0) {
          s.stroke((u) => s.out(t.i, u), 0, 1, 1.2, `rgba(10, 10, 10, ${0.15 + 0.35 * a})`);
          s.stroke(
            (u) => s.back(t.i, u),
            0,
            still ? 1 : Math.min(1, age * 1.4),
            1.2,
            `rgba(10, 10, 10, ${0.6 * a})`
          );
        }
        state[t.i] = state[t.i] || 'done';
        continue;
      }
      s.stroke((u) => s.out(t.i, u), 0, 1, 1.5, 'rgba(10, 10, 10, 0.8)');
      if (t.state === 'doing' && !still) {
        for (let j = 0; j < 2; j++)
          s.dot(s.out(t.i, ((now / 1000) * 0.5 + j / 2 + t.id * 0.13) % 1), 2.4, INK);
      }
      if (t.state === 'blocked')
        s.dot(s.out(t.i, still ? 0.5 : 1 - (((now / 1000) * 0.45) % 1)), 3.4, INK);
      state[t.i] =
        t.state === 'blocked' ? 'blocked' : state[t.i] === 'blocked' ? 'blocked' : 'doing';
    }

    AGENTS.forEach((a, i) => {
      const st = state[i];
      const p = s.agents[i];
      s.node(a, p, small ? 16 : 20, st && st !== 'done' ? 1 : 0.55, st === 'blocked');
      if (s.portrait) {
        if (!small || (st && st !== 'done')) s.label(a.name, p, 0, i % 2 ? 26 : -26, 1, 'center');
      } else s.label(a.name, p, 22, 0, st ? 1 : 0.7);
    });

    const pulse = !still && since < 1.2 ? 1 + 0.08 * Math.sin((since / 1.2) * Math.PI) : 1;
    s.mark(s.neo.x, s.neo.y, (small ? 34 : 42) * pulse, 1);
  }

  function busy(now) {
    if (reduce.matches) return false;
    if (now - sent < 1300) return true;
    return todos.some(
      (t) =>
        t.state === 'doing' ||
        t.state === 'blocked' ||
        (t.state === 'done' && now - t.changed < 2300)
    );
  }

  function frame(now) {
    raf = 0;
    draw(now);
    if (visible && busy(now)) raf = requestAnimationFrame(frame);
  }

  function wake() {
    if (!visible) return;
    if (!raf) raf = requestAnimationFrame(frame);
  }

  new IntersectionObserver((entries) => {
    visible = entries[0].isIntersecting;
    wake();
  }).observe(canvas);
  new ResizeObserver(() => {
    s.resize();
    draw(performance.now());
  }).observe(canvas);
  reduce.addEventListener('change', () => draw(performance.now()));
  for (const a of AGENTS) if (a.logo) window.HNFlow.loadLogo(a.id, a.logo);
  window.addEventListener('load', () => draw(performance.now()));
  window.addEventListener('hn-logo', () => draw(performance.now()));

  document.addEventListener('keydown', (e) => {
    if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    e.preventDefault();
    input.focus({ preventScroll: true });
    form.scrollIntoView({ block: 'center', behavior: reduce.matches ? 'auto' : 'smooth' });
  });
})();
