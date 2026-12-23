(function () {
  const invoke = window.__TAURI_INTERNALS__.invoke;
  const message = document.getElementById('message');
  const finish = document.getElementById('finish-setup');
  const steps = [...document.querySelectorAll('[data-permission]')].map(function (row, index) {
    return {
      permission: row.dataset.permission,
      button: row.querySelector('button'),
      check: row.querySelector('[role="status"]'),
      hint: row.querySelector('small'),
      command: index < 2 ? 'open_desktop_permission_settings' : 'setup_locked_use',
    };
  });
  let checkMessage = message.textContent;
  let status;
  let pending = false;

  function render() {
    let ready = true;
    for (const { permission, button, check, hint } of steps) {
      const complete = status[permission];
      button.hidden = complete;
      button.disabled = pending || !ready || complete;
      check.hidden = !complete;
      if (hint) hint.hidden = !ready || complete;
      ready = ready && complete;
    }
    finish.textContent = ready ? 'Done' : 'Skip Locked Use';
    finish.disabled = pending || !status.accessibility || !status.screenRecording;
  }

  async function refresh() {
    try {
      status = await invoke('desktop_setup_status');
      render();
      if (message.textContent === checkMessage) message.textContent = '';
      checkMessage = '';
    } catch (error) {
      checkMessage = 'Could not check desktop setup: ' + error;
      message.textContent = checkMessage;
    }
    window.setTimeout(refresh, 1000);
  }

  async function act(command, args) {
    pending = true;
    render();
    message.textContent = '';
    try {
      await invoke(command, args);
    } catch (error) {
      message.textContent = String(error);
    } finally {
      pending = false;
      render();
    }
  }

  for (const { permission, button, command } of steps) {
    button.addEventListener('click', function () {
      act(command, { permission });
    });
  }
  finish.addEventListener('click', function () {
    act('finish_desktop_setup');
  });
  document.getElementById('revoke-all-apps').addEventListener('click', function () {
    act('revoke_all_app_access').then(function () {
      if (!message.textContent) message.textContent = 'All-apps access revoked.';
    });
  });
  refresh();
})();
