export async function workspaceRequest(operation = '', { token, body, signal } = {}) {
  const timeout = AbortSignal.timeout(['search-bexar', 'save-parcel'].includes(operation) ? 35000 : 10000);
  const response = await fetch('/api/pilot/workspace' + (operation ? '/' + operation : ''), {
    method: operation ? 'POST' : 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: {
      Accept: 'application/json',
      ...(token && { Authorization: 'Bearer ' + token }),
      ...(body && { 'Content-Type': 'application/json' }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
  return { status: response.status, data: await response.json() };
}

export async function enterWorkspace(token) {
  if (document.getElementById('member-verification')) return;
  const dialog = document.createElement('dialog');
  dialog.id = 'member-verification';
  dialog.setAttribute('aria-labelledby', 'verification-heading');
  // Markup is fixed. Provider-supplied names are assigned through Option text.
  dialog.innerHTML = `<h2 id="verification-heading">Verify your sign-in</h2>
    <form method="post" action="/pilot/workspace" hidden>
      <label>Enrolled authenticator<select required></select></label>
      <label>Current six-digit code<input inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" required /></label>
      <button type="submit">Enter workspace</button>
    </form>
    <p class="verification-status" role="status" aria-live="polite">Checking your account…</p>
    <button type="button" class="retry" hidden>Check sign-in again</button>
    <button type="button" class="secondary cancel">Back</button>`;
  document.body.append(dialog);
  const form = dialog.querySelector('form'),
    factor = form.querySelector('select'),
    input = form.querySelector('input');
  const cancel = dialog.querySelector('.cancel'),
    retry = dialog.querySelector('.retry'),
    submit = form.querySelector('button');
  const message = (text) => {
    dialog.querySelector('[role="status"]').textContent = text;
  };
  let busy = false,
    pending = null;
  function lock(value) {
    busy = value;
    cancel.disabled = submit.disabled = retry.disabled = value;
  }
  dialog.oncancel = (event) => {
    if (busy) event.preventDefault();
  };
  cancel.onclick = () => dialog.close();
  dialog.onclose = () => {
    pending = null;
    token = null;
    input.value = '';
    dialog.remove();
  };
  dialog.showModal();
  lock(true);
  try {
    const { status, data } = await workspaceRequest('options', { token });
    if (status === 403) {
      message('Workspace sign-in requires an activated pilot account. Check your invitation status.');
      return;
    }
    if (status !== 200) {
      message('Unable to confirm your account. Return and sign in again.');
      return;
    }
    if (!data.factors.length) {
      message(
        'A verified authenticator app is required. Set it up with your identity provider, then return and sign in again.',
      );
      return;
    }
    factor.replaceChildren(...data.factors.map((f) => new Option(f.name, f.id)));
    form.hidden = false;
    message('Use the current code from your enrolled authenticator app.');
    input.focus();
  } catch {
    message('Unable to check your account. Return and try again.');
    return;
  } finally {
    lock(false);
  }
  async function confirm() {
    try {
      const { status } = await workspaceRequest('confirm', { token, body: pending });
      if (status === 200) {
        pending = null;
        dialog.close();
        if (location.pathname === '/pilot/workspace' && location.hash) location.reload();
        else location.assign('/pilot/workspace');
        return;
      }
      if (status >= 500) throw new Error('Sign-in response unavailable');
      pending = null;
      retry.hidden = true;
      form.hidden = false;
      message('Sign-in was not confirmed. Check your current code and try again.');
      input.focus();
    } catch {
      form.hidden = true;
      retry.hidden = false;
      message('The sign-in response was interrupted. Check this same sign-in again.');
    }
  }
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (busy) return;
    const code = input.value;
    input.value = '';
    lock(true);
    try {
      const { status, data } = await workspaceRequest('challenge', { token, body: { factor: factor.value } });
      if (status !== 201) {
        message('Unable to use this authenticator. Return and check your account.');
        return;
      }
      pending = { attempt: data.attempt, code };
      await confirm();
    } catch {
      message('Unable to start verification. Try again.');
    } finally {
      lock(false);
    }
  };
  retry.onclick = async () => {
    if (busy || !pending) return;
    lock(true);
    try {
      await confirm();
    } finally {
      lock(false);
    }
  };
}
