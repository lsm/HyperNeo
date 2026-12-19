(() => {
  const copy = document.getElementById('copy');
  if (!copy) return;
  const text = 'npm install -g hyperneo\nhyperneo';
  let timer = 0;
  copy.addEventListener('click', async () => {
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.append(area);
      area.select();
      ok = document.execCommand('copy');
      area.remove();
    }
    copy.textContent = ok ? 'Copied' : 'Select and copy';
    copy.classList.toggle('ok', ok);
    clearTimeout(timer);
    timer = setTimeout(() => {
      copy.textContent = 'Copy';
      copy.classList.remove('ok');
    }, 1800);
  });
})();
