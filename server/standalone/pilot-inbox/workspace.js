import { signIn } from './auth.js';
import { enterWorkspace, workspaceRequest } from './workspace-access.js';
import { connectParcelSearch } from './workspace-parcels.js';
import { connectProjectBoards } from './workspace-projects.js';

const el = (id) => document.getElementById(id);
const peers = typeof BroadcastChannel === 'function' ? new BroadcastChannel('ldos-pilot-session') : null;
const date = (value) =>
  new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
let expiryTimer,
  generation = 0;
const refreshAccess = async (status) => {
  if ((await load()) && status === 403)
    el('status').textContent = 'Your access changed. Your assignments have been refreshed.';
};
const parcelSearch = connectParcelSearch(workspaceRequest, refreshAccess);
const projects = connectProjectBoards(workspaceRequest, refreshAccess, parcelSearch.openBexar);
function clearMember() {
  clearTimeout(expiryTimer);
  parcelSearch.reset();
  projects.reset();
  el('member').hidden = true;
  for (const id of ['assigned', 'reference', 'expires']) el(id).textContent = '';
}
async function load() {
  const sequence = ++generation;
  clearMember();
  el('login').hidden = el('retry').hidden = true;
  el('status').textContent = 'Checking your session…';
  try {
    const { status, data } = await workspaceRequest();
    if (generation !== sequence) return;
    if (status === 401) {
      el('login').hidden = false;
      el('status').textContent = 'Use your pilot sign-in and enrolled authenticator.';
      return;
    }
    if (status !== 200) throw new Error('Session unavailable');
    const remaining = Date.parse(data.expiresAt) - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0) {
      el('login').hidden = false;
      el('status').textContent = 'Session expired. Sign in again.';
      return;
    }
    if (!Array.isArray(data.counties) || data.counties.length !== data.assignedCounties)
      throw new Error('County assignments unavailable');
    el('reference').textContent = data.applicationReference;
    if (data.counties.length) {
      const list = document.createElement('ul');
      list.className = 'assigned-counties';
      for (const { name, fips } of data.counties) {
        const item = document.createElement('li');
        item.textContent = name
          ? name + ' County (' + fips + ')'
          : 'County ' + fips + ' (outside the pilot catalog)';
        list.append(item);
      }
      el('assigned').replaceChildren(list);
    } else el('assigned').textContent = 'No counties assigned';
    el('status').textContent = '';
    const shared = data.projectBoardsAvailable === true;
    if (shared) projects.show();
    if (data.parcelSearchAvailable === true)
      parcelSearch.setCounties(
        data.counties,
        data.bexarLiveAvailable === true,
        data.savedParcelsAvailable === true,
        shared ? projects.share : null,
      );
    el('expires').textContent = date(data.expiresAt);
    el('expires').title = data.expiresAt;
    el('member').hidden = false;
    expiryTimer = setTimeout(load, remaining);
    return true;
  } catch {
    if (generation === sequence) {
      el('retry').hidden = false;
      el('status').textContent = 'Unable to check your session. Try again.';
    }
  }
}
el('login-form').onsubmit = async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  try {
    const token = await signIn(el('email').value, el('password').value);
    el('password').value = '';
    await enterWorkspace(token);
  } catch {
    el('status').textContent = 'Unable to sign in. Check your details and try again.';
  } finally {
    button.disabled = false;
    el('password').value = '';
  }
};
el('refresh').onclick = el('retry').onclick = load;
el('logout').onclick = async () => {
  ++generation;
  parcelSearch.reset();
  projects.reset();
  el('logout').disabled = true;
  try {
    const { status } = await workspaceRequest('logout');
    if (status !== 200) throw new Error('Sign-out unavailable');
    peers?.postMessage('signed_out');
    el('email').value = '';
    await load();
    el('status').textContent = 'Signed out of the pilot workspace.';
  } catch {
    el('status').textContent = 'Sign-out could not be confirmed. Try Sign out again.';
  } finally {
    el('logout').disabled = false;
  }
};
peers?.addEventListener('message', (event) => {
  if (event.data === 'signed_out') void load();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { parcelSearch.reset(); projects.reset(); }
  else if (!el('member').hidden) void load();
});
addEventListener('pageshow', () => void load());
addEventListener('pagehide', () => {
  ++generation;
  clearMember();
  el('password').value = '';
  document.querySelector('dialog[open]')?.close();
});
