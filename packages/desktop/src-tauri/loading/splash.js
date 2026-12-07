window.__hyperneoShowStartupError = (message) => {
  var status = document.getElementById('status');
  var spinner = document.getElementById('spinner');
  var box = document.getElementById('error');
  var detail = document.getElementById('error-detail');
  if (detail) detail.textContent = message;
  if (spinner) spinner.style.display = 'none';
  if (status) status.style.display = 'none';
  if (box) box.style.display = 'block';
};
const showChoice = (pending) => {
  var invoke = window.__TAURI_INTERNALS__.invoke;
  var status = document.getElementById('status');
  var spinner = document.getElementById('spinner');
  var choice = document.getElementById('choice');
  var form = document.getElementById('connect-form');
  var refusal = document.getElementById('connect-refusal');
  var submit = document.getElementById('connect-submit');
  var runHere = document.getElementById('run-here');
  var choices = [document.getElementById('connect'), runHere];
  runHere.textContent = pending.unreachable
    ? 'Run HyperNeo on this computer instead'
    : 'Run HyperNeo on this computer';
  var showChoices = (shown) => {
    choices.forEach((button) => {
      button.style.display = shown ? 'block' : 'none';
    });
  };
  spinner.style.display = 'none';
  status.textContent = pending.unreachable
    ? `Could not reach the HyperNeo at ${pending.unreachable}. Reopen HyperNeo to try again, connect with a new pairing code or link, or run HyperNeo on this computer instead.`
    : 'How do you want to use HyperNeo?';
  choice.style.display = 'block';
  document.getElementById('run-here').onclick = () => {
    choice.style.display = 'none';
    spinner.style.display = 'block';
    status.textContent = 'Starting AI assistant...';
    invoke('run_here');
  };
  document.getElementById('connect').onclick = () => {
    form.style.display = 'block';
    document.getElementById('connect-address').focus();
  };
  form.onsubmit = (event) => {
    event.preventDefault();
    refusal.textContent = '';
    submit.disabled = true;
    showChoices(false);
    var address = document.getElementById('connect-address').value;
    var code = document.getElementById('connect-code').value;
    submit.textContent = /hyperneo:\/\//.test(address + code)
      ? 'Waiting for Allow on the paired device...'
      : 'Connecting...';
    invoke('connect_server', { address, code }).catch((message) => {
      refusal.textContent = String(message);
      submit.disabled = false;
      showChoices(true);
      submit.textContent = 'Connect';
    });
  };
};
window.__hyperneoOfferChoice = () => {
  window.__TAURI_INTERNALS__.invoke('pending_choice').then((pending) => {
    if (pending) showChoice(pending);
  });
};
window.__hyperneoOfferChoice();
