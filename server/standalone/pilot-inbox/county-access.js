import { authenticators, signIn, signOut, verifyAuthenticator } from './auth.js';

const el = (id) => document.getElementById(id);
const status = (text) => {
  el('status').textContent = text;
};
let token,
  expiry,
  pending,
  busy = false,
  version = 0;
const panels = ['signin', 'mfa', 'members', 'managers'];
function clearPending() {
  pending = null;
  el('retry').hidden = true;
}
function reset() {
  version++;
  clearTimeout(expiry);
  clearPending();
  token = null;
  for (const id of ['reference', 'subject', 'password', 'code', 'email']) el(id).value = '';
  for (const id of ['factor', 'counties', 'designation', 'eligibility']) el(id).replaceChildren();
  for (const id of ['mfa', 'members', 'managers', 'member-result', 'manager-result', 'signout'])
    el(id).hidden = true;
  el('signin').hidden = false;
}
async function run(task) {
  if (busy) return;
  busy = true;
  const current = version;
  for (const id of [...panels, 'retry', 'signout']) el(id).inert = true;
  try {
    await task(current);
  } catch {
    if (version === current) status('Unable to complete this request. Try again.');
  } finally {
    busy = false;
    for (const id of [...panels, 'retry', 'signout']) el(id).inert = false;
  }
}
async function api(path, body) {
  const response = await fetch('/api/pilot/county-access' + path, {
    method: body ? 'POST' : 'GET',
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    headers: {
      Authorization: 'Bearer ' + token,
      ...(body && { 'Content-Type': 'application/json' }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
  return { code: response.status, data: await response.json() };
}
function denied(code) {
  if (code !== 401 && code !== 403) return false;
  reset();
  status('County management requires a current designation and a fresh authenticator sign-in.');
  return true;
}
el('login').onsubmit = (event) => {
  event.preventDefault();
  void run(async (current) => {
    try {
      const initial = await signIn(el('email').value, el('password').value);
      const factors = await authenticators(initial);
      if (version !== current) return;
      if (!factors.length) {
        status('An enrolled authenticator is required.');
        return;
      }
      token = initial;
      el('factor').replaceChildren(
        ...factors.map((f, i) => new Option(f.friendly_name || 'Authenticator ' + (i + 1), f.id)),
      );
      el('signin').hidden = true;
      el('mfa').hidden = el('signout').hidden = false;
      status('Enter the current code from your authenticator.');
      el('code').focus();
    } finally {
      el('password').value = '';
    }
  });
};
el('mfa').onsubmit = (event) => {
  event.preventDefault();
  void run(async (current) => {
    try {
      const verified = await verifyAuthenticator(token, el('factor').value, el('code').value);
      if (version !== current) return;
      token = verified;
      const { code, data } = await api('');
      if (version !== current || denied(code)) return;
      if (code !== 200 || !['owner', 'manager'].includes(data.role)) throw new Error();
      const remaining = Date.parse(data.expiresAt) - Date.now();
      if (!(remaining > 0)) {
        denied(403);
        return;
      }
      expiry = setTimeout(() => {
        reset();
        status('Manager sign-in expired. Sign in again.');
      }, remaining);
      el('mfa').hidden = true;
      el('members').hidden = false;
      el('managers').hidden = data.role !== 'owner';
      status('');
    } finally {
      el('code').value = '';
    }
  });
};
const scopes = {
  member: { input: 'reference', result: 'member-result', path: '/members/' },
  manager: { input: 'subject', result: 'manager-result', path: '/managers/' },
};
async function inspect(scope, target, current) {
  const config = scopes[scope];
  el(config.result).hidden = true;
  const { code, data } = await api(config.path + encodeURIComponent(target));
  if (version !== current || denied(code)) return false;
  if (code !== 200) {
    status(
      code === 409
        ? 'The pilot owner already manages counties.'
        : code === 503
          ? 'The access service is unavailable. Try again.'
          : scope === 'member'
            ? 'Check the application reference of an enrolled member.'
            : 'Check the identity provider user ID.',
    );
    return false;
  }
  if (scope === 'manager') {
    el('designation').textContent = data.designated
      ? 'Designated county-access manager'
      : 'No county-access designation';
    const command = data.designated ? 'remove' : 'designate';
    el('toggle-manager').textContent = data.designated ? 'Remove manager' : 'Designate manager';
    el('toggle-manager').onclick = () => begin(scope, target, command, data.revision);
  } else {
    el('eligibility').textContent = data.canAssign
      ? ''
      : 'This account must be active to receive a new county assignment.';
    el('counties').replaceChildren(
      ...data.counties.map((c) => {
        const row = document.createElement('li'),
          label = document.createElement('span'),
          button = document.createElement('button');
        row.className = 'county-row';
        label.textContent = c.name + ' County (' + c.fips + ')';
        button.textContent = c.assigned ? 'Remove access' : 'Assign';
        button.setAttribute('aria-label', button.textContent + ' · ' + c.name + ' County');
        button.disabled = !c.assigned && !data.canAssign;
        button.onclick = () =>
          begin(scope, target, c.fips + '/' + (c.assigned ? 'revoke' : 'assign'), c.revision);
        row.append(label, button);
        return row;
      }),
    );
  }
  el(config.result).hidden = false;
  return true;
}
async function submitPending(current) {
  const change = pending;
  if (!change) return;
  const { scope, target, command, body } = change;
  let response;
  try {
    response = await api(scopes[scope].path + target + '/' + command, body);
  } catch {
    response = { code: 503 };
  }
  if (version !== current || denied(response.code)) return;
  if (response.code >= 500) {
    el('retry').hidden = false;
    el(scopes[scope].result).hidden = true;
    status('Change unconfirmed. Retry to check the same change.');
    return;
  }
  clearPending();
  const updated = await inspect(scope, target, current);
  if (updated)
    status(
      response.code === 200
        ? 'Change saved.'
        : response.code === 409
          ? 'Access changed since you opened it. Review the current state.'
          : 'Change declined.',
    );
}
function begin(scope, target, command, revision) {
  void run(async (current) => {
    pending = {
      scope,
      target,
      command,
      body: { revision, actionId: crypto.randomUUID() },
    };
    await submitPending(current);
  });
}
for (const [scope, config] of Object.entries(scopes)) {
  el(config.input).oninput = () => {
    el(config.result).hidden = true;
    clearPending();
    status('');
  };
  el('find-' + scope).onsubmit = (event) => {
    event.preventDefault();
    void run(async (current) => {
      clearPending();
      status('');
      await inspect(scope, el(config.input).value.trim().toLowerCase(), current);
    });
  };
}
el('retry').onclick = () => void run(submitPending);
el('signout').onclick = () =>
  void run(async () => {
    const previous = token;
    reset();
    try {
      await signOut(previous);
      status('Signed out.');
    } catch {
      status('Local sign-in cleared. Provider sign-out could not be confirmed.');
    }
  });
addEventListener('pagehide', reset);
