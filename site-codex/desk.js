const $ = (id) => document.getElementById(id);
const spots = [...document.querySelectorAll('.spot')];
const found = new Set();
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
let audio;
let noticeTimer;
let current = 0;
let result = false;

function chime(notes) {
  if (!audio || $('sound').ariaPressed !== 'true') return;
  notes.forEach((frequency, i) => {
    const osc = audio.createOscillator();
    const volume = audio.createGain();
    const start = audio.currentTime + i * 0.09;
    osc.type = 'triangle';
    osc.frequency.value = frequency;
    volume.gain.setValueAtTime(0.08, start);
    volume.gain.exponentialRampToValueAtTime(0.001, start + 0.3);
    osc.connect(volume).connect(audio.destination);
    osc.start(start);
    osc.stop(start + 0.31);
  });
}
$('sound').onclick = () => {
  audio ??= new AudioContext();
  audio.resume();
  $('sound').ariaPressed = String($('sound').ariaPressed !== 'true');
  $('notice').textContent =
    $('sound').ariaPressed === 'true' ? 'Sound stays in this page. No microphone.' : 'Sound off';
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    $('notice').textContent = '';
  }, 3200);
  chime([392, 523, 659]);
};
function lights() {
  $('lights').ariaPressed = String(document.body.classList.toggle('night'));
  chime([494, 330]);
}
$('lights').onclick = lights;
$('start').onclick = () => document.querySelector('dialog').showModal();

function burst(spot, glyph, count = 1) {
  for (let i = 0; i < count; i++) {
    const pixel = document.createElement('span');
    pixel.className = 'pixel';
    pixel.ariaHidden = 'true';
    pixel.textContent = glyph;
    pixel.style.left = spot.style.left;
    pixel.style.top = spot.style.top;
    spot.after(pixel);
    const dx = glyph === '🚀' ? -16 : (Math.random() - 0.5) * 36;
    const dy = glyph === '🚀' ? -56 : -14 - Math.random() * 18;
    const frames = reduced.matches
      ? [{ opacity: 1 }, { opacity: 0 }]
      : [{ opacity: 1 }, { opacity: 0, translate: `${dx}cqw ${dy}cqw` }];
    pixel.animate(frames, { duration: 980, delay: i * 38, fill: 'both' }).onfinish = () =>
      pixel.remove();
  }
}
const demos = [
  [
    'Code desk',
    'I changed the menu to open on hover. Want the click version back?',
    'Rewind files',
    'The menu opens on click again. We kept the conversation.',
  ],
  [
    'Coffee break',
    'I drafted a café slogan. “A good start to your day.” Try a different model?',
    'Switch model',
    'Same conversation, new take. “Wake up and smell the deadline.”',
  ],
  [
    'Art desk',
    'The gallery is ready. Can I run the build in your workspace?',
    'Approve build',
    'Build complete. The gallery is ready for you to review.',
  ],
];
function closeDemo() {
  if ($('bubble').hidden) return;
  const restore = $('bubble').contains(document.activeElement);
  $('bubble').hidden = true;
  spots[current].ariaExpanded = 'false';
  if (restore) spots[current].focus({ preventScroll: true });
}
function showDemo() {
  const [name, question, action, answer] = demos[current];
  $('title').textContent = `${name} / demo`;
  $('line').textContent = result ? answer : question;
  $('act').textContent = result ? 'Next desk →' : action;
  const bubble = $('bubble');
  const spot = spots[current];
  bubble.hidden = false;
  spot.ariaExpanded = 'true';
  const x = [43, 50, 57][current];
  bubble.style.left = `${x}%`;
  bubble.style.bottom = `${110 - parseFloat(spot.style.top)}%`;
  bubble.style.setProperty('--tip', `calc(50% + ${parseFloat(spot.style.left) - x}cqw)`);
  $('act').focus({ preventScroll: true });
  bubble.scrollIntoView({ block: 'nearest' });
}
function discover(spot, index) {
  closeDemo();
  const complete = found.size === spots.length;
  found.add(index);
  spot.classList.remove('mark');
  if (!document.querySelector('.mark')) $('hint').ariaPressed = 'false';
  document.querySelector('output').value = `${found.size}/${spots.length}`;
  if (index < 3) {
    current = index;
    result = false;
    showDemo();
    chime([392, 494, 587].slice(index));
  } else if (index === 3) {
    burst(spot, '♥', 3);
    chime([784, 988]);
  } else if (index === 4) lights();
  else {
    burst(spot, '🚀');
    chime([330, 440, 554, 659, 880]);
  }
  if (!complete && found.size === spots.length) {
    $('hint').textContent = 'Play again';
    for (const item of spots) burst(item, '✦', 4);
    chime([523, 659, 784, 1047]);
  }
}
spots.forEach((spot, i) => {
  spot.onclick = () => discover(spot, i);
});
$('act').onclick = () => {
  if (result) return spots[(current + 1) % 3].click();
  result = true;
  chime([523, 784]);
  burst(spots[current], '✦', 3);
  showDemo();
};
$('close').onclick = closeDemo;
$('tour').onclick = () => spots[0].click();
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeDemo();
});
$('hint').onclick = () => {
  closeDemo();
  if (found.size === spots.length) {
    found.clear();
    document.querySelector('output').value = '0/6';
    $('hint').textContent = 'Explore the office';
  }
  const reveal = $('hint').ariaPressed !== 'true';
  $('hint').ariaPressed = String(reveal);
  spots.forEach((spot, i) => {
    spot.classList.toggle('mark', reveal && !found.has(i));
  });
  document.querySelector('.office').scrollIntoView({ block: 'nearest' });
};
document.addEventListener('focusin', (event) => {
  if (!event.target.closest('#bubble')) closeDemo();
});
document.addEventListener('pointerdown', (event) => {
  if (!event.target.closest('#bubble,.spot')) closeDemo();
});
