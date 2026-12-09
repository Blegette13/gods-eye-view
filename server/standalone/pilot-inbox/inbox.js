import { signIn, signOut } from './auth.js';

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
function signedOut() {
  token = next = null;
  generation++;
  byId('items').replaceChildren();
  byId('inbox').hidden = true;
  byId('county-tools').hidden = true;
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

const applicationCopy = new Map([
  ['awaiting_review', ['Application submitted', 'An independent reviewer will review your application.']],
  [
    'approved',
    ['Review approved', 'An independent reviewer approved your application. Enrollment is pending.'],
  ],
  [
    'awaiting_activation',
    ['Awaiting activation', 'You are enrolled. A reviewer must separately activate your pilot account.'],
  ],
  [
    'active',
    ['Pilot account active', 'A reviewer completed activation. County access is managed separately.'],
  ],
  ['expired', ['Review expired', 'Contact your invitation sponsor about a new review.']],
  ['declined', ['Application declined', 'Contact your invitation sponsor for more information.']],
  ['withdrawn', ['Application withdrawn', 'Contact your invitation sponsor for more information.']],
]);

function row(invitation, workspaceAvailable) {
  const item = document.createElement('li');
  const title = document.createElement('strong');
  const detail = document.createElement('p');
  const pending = invitation.state === 'pending';
  const [heading, description] = pending
    ? ['Texas pilot invitation', 'Request independent review by ' + date(invitation.expiresAt) + '.']
    : (applicationCopy.get(invitation.applicationStatus) ?? [
        'Status unavailable',
        'Refresh to check your application status.',
      ]);
  title.textContent = heading;
  detail.textContent = description;
  item.append(title, detail);
  if (!pending && invitation.requestId) {
    const reference = document.createElement('small');
    reference.textContent = 'Application reference ' + invitation.requestId;
    item.append(reference);
  }
  if (workspaceAvailable && invitation.applicationStatus === 'active') {
    const link = document.createElement('a');
    link.href = '/pilot/workspace';
    link.textContent = 'Open pilot workspace';
    link.onclick = async (event) => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
      event.preventDefault();
      const memberToken = token;
      try {
        const { enterWorkspace } = await import('./workspace-access.js');
        if (token === memberToken && memberToken) await enterWorkspace(memberToken);
      } catch {
        status('Unable to open the workspace. Try again.');
      }
    };
    item.append(link);
  }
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
    byId('county-tools').hidden = data.countyAccessAvailable !== true;
    items.append(...data.invitations.map((entry) => row(entry, data.workspaceAvailable === true)));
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
    token = await signIn(byId('email').value, byId('password').value);
    byId('password').value = '';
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
    await signOut(previous);
  } catch {
    /* Local credentials have already been cleared. */
  }
};
