const byId = (id) => document.getElementById(id);
const status = (text) => {
  byId('status').textContent = text;
};
let token = null;
let next = null;
let generation = 0;
let sequence = 0;
const date = (value) =>
  new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
async function getConfig() {
  const response = await fetch('/pilot/config', {
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
  });
  if (!response.ok) throw new Error('Configuration unavailable');
  return response.json();
}

function signedOut() {
  token = next = null;
  generation++;
  byId('items').replaceChildren();
  byId('inbox').hidden = true;
  byId('signin').hidden = false;
  byId('more').hidden = true;
  byId('refresh').disabled = byId('more').disabled = false;
  byId('password').value = '';
}

async function call(path, method = 'GET') {
  return fetch(path, {
    method,
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
  });
}

function row(invitation) {
  const item = document.createElement('li');
  const title = document.createElement('strong');
  const detail = document.createElement('p');
  const pending = invitation.state === 'pending';
  title.textContent = pending ? 'Texas pilot invitation' : 'Application submitted';
  detail.textContent = pending
    ? 'Request independent review by ' + date(invitation.expiresAt) + '.'
    : 'You submitted this invitation for independent review.';
  item.append(title, detail);
  if (pending) {
    const apply = document.createElement('button');
    apply.textContent = 'Request review';
    apply.onclick = async () => {
      const current = generation;
      apply.disabled = true;
      try {
        const reply = await call('/api/pilot/invitations/' + invitation.id + '/accept', 'POST');
        if (current !== generation) return;
        if (reply.status === 401) {
          signedOut();
          status('Sign in again to continue.');
          return;
        }
        if (!reply.ok) throw new Error('Unavailable');
        await load(false, 'Application submitted for independent review.');
      } catch {
        if (current === generation) {
          apply.disabled = false;
          status('Unable to confirm submission. Refresh to check the invitation.');
        }
      }
    };
    item.append(apply);
  }
  return item;
}

async function load(append, message = '') {
  const current = generation;
  const request = ++sequence;
  byId('refresh').disabled = byId('more').disabled = true;
  try {
    const url = '/api/pilot/invitations' + (append && next ? '?before=' + encodeURIComponent(next) : '');
    const reply = await call(url);
    if (current !== generation || request !== sequence) return;
    if (reply.status === 401) {
      signedOut();
      status('Sign in again to view your invitations.');
      return;
    }
    if (!reply.ok) throw new Error('Unavailable');
    const data = await reply.json();
    if (current !== generation || request !== sequence) return;
    const items = byId('items');
    if (!append) items.replaceChildren();
    items.append(...data.invitations.map(row));
    next = data.next;
    byId('more').hidden = !next;
    status(message || (items.children.length ? '' : 'You have no invitations.'));
  } catch {
    if (current === generation && request === sequence)
      status('Your invitations could not be loaded. Try Refresh.');
  } finally {
    if (current === generation && request === sequence)
      byId('refresh').disabled = byId('more').disabled = false;
  }
}

byId('login-form').onsubmit = async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  status('Signing in…');
  try {
    const { authOrigin, publishableKey } = await getConfig();
    const reply = await fetch(authOrigin + '/token?grant_type=password', {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      headers: { apikey: publishableKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: byId('email').value, password: byId('password').value }),
    });
    byId('password').value = '';
    if (!reply.ok) throw new Error('Sign-in failed');
    const session = await reply.json();
    if (typeof session.access_token !== 'string' || !session.access_token) throw new Error('Sign-in failed');
    token = session.access_token;
    generation++;
    byId('signin').hidden = true;
    byId('inbox').hidden = false;
    status('Loading invitations…');
    await load(false);
  } catch {
    signedOut();
    status('Sign-in was unsuccessful. Check your details and try again.');
  } finally {
    button.disabled = false;
  }
};
byId('refresh').onclick = () => load(false);
byId('more').onclick = () => load(true);
byId('signout').onclick = async () => {
  const previous = token;
  signedOut();
  byId('email').value = '';
  status('Signed out of the invitation inbox.');
  try {
    const { authOrigin, publishableKey } = await getConfig();
    await fetch(authOrigin + '/logout?scope=local', {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      headers: { apikey: publishableKey, Authorization: 'Bearer ' + previous },
    });
  } catch {
    /* Local credentials have already been cleared. */
  }
};
