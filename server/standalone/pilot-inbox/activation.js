import { authenticators, signIn, signOut, verifyAuthenticator } from './auth.js';

const el = (id) => document.getElementById(id);
const status = (message) => {
  el('status').textContent = message;
};
let token, action, confirmedToken;
let busy = false;
let factorReadyAt = 0;

async function request(operation, id, bearer) {
  const response = await fetch('/api/pilot/activation/' + encodeURIComponent(id) + '/' + operation, {
    method: 'POST',
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    headers: { Authorization: 'Bearer ' + bearer },
  });
  return { ok: response.ok, status: response.status, data: await response.json() };
}

async function whileBusy(button, run) {
  if (busy) return;
  busy = true;
  button.disabled = true;
  el('restart').disabled = true;
  try {
    await run();
  } finally {
    busy = false;
    button.disabled = false;
    el('restart').disabled = false;
  }
}

async function clearSession() {
  const previous = token;
  token = action = confirmedToken = null;
  el('reviewer-password').value = el('code').value = '';
  try {
    await signOut(previous);
  } catch {
    /* Local state was cleared. */
  }
}

el('open-form').onsubmit = (event) => {
  event.preventDefault();
  void whileBusy(event.currentTarget.querySelector('button'), async () => {
    const reference = el('reference').value.trim().toLowerCase();
    status('Checking this application…');
    try {
      token = await signIn(el('reviewer-email').value, el('reviewer-password').value);
      el('reviewer-password').value = '';
      const result = await request('open', reference, token);
      if (!result.ok) throw new Error('Application unavailable');
      action = result.data.action;
      // The provider signs MFA timestamps to whole seconds. Even an immediately
      // submitted code must produce a timestamp later than the committed opening.
      factorReadyAt = performance.now() + 1000;
      const factors = await authenticators(token);
      if (!factors.length) {
        await clearSession();
        status('Sign in with a reviewer account that has an enrolled authenticator.');
        return;
      }
      el('factor').replaceChildren(
        ...factors.map((f, i) => new Option(f.friendly_name || 'Authenticator ' + (i + 1), f.id)),
      );
      el('selected').textContent = reference;
      el('start').hidden = true;
      el('confirm').hidden = false;
      el('restart').hidden = false;
      status('Use a fresh authenticator code for this activation.');
      el('code').focus();
    } catch {
      await clearSession();
      status('Unable to open this application. Check the reviewer sign-in and application reference.');
    }
  });
};

async function finish() {
  try {
    const result = await request('confirm', action, confirmedToken);
    if (result.ok && result.data.state === 'active') {
      el('confirm').hidden = true;
      status('Pilot account active. The applicant can see this status in their inbox.');
      return;
    }
    if (result.status === 401 || result.status === 403) {
      confirmedToken = null;
      el('confirm-form').hidden = false;
      el('retry').hidden = true;
      status(
        'Reviewer verification is unavailable. Try a fresh code or sign out and reopen the application.',
      );
      return;
    }
    el('confirm-form').hidden = true;
    el('retry').hidden = false;
    status(
      'Activation is unconfirmed. Retry this activation, or sign out and reopen the application for a new five-minute window.',
    );
  } catch {
    el('confirm-form').hidden = true;
    el('retry').hidden = false;
    status('The response was interrupted. Check this same activation again.');
  }
}

el('confirm-form').onsubmit = (event) => {
  event.preventDefault();
  void whileBusy(event.currentTarget.querySelector('button'), async () => {
    const code = el('code').value;
    el('code').value = '';
    try {
      const wait = factorReadyAt - performance.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      token = confirmedToken = await verifyAuthenticator(token, el('factor').value, code);
    } catch {
      status('The code could not be verified. Enter a current code.');
      return;
    }
    await finish();
  });
};
el('retry').onclick = () => void whileBusy(el('retry'), finish);
el('restart').onclick = () =>
  void whileBusy(el('restart'), async () => {
    await clearSession();
    el('open-form').reset();
    el('confirm-form').reset();
    el('factor').replaceChildren();
    el('selected').textContent = '';
    el('start').hidden = false;
    el('confirm').hidden = el('retry').hidden = el('restart').hidden = true;
    el('confirm-form').hidden = false;
    status('Signed out.');
  });
