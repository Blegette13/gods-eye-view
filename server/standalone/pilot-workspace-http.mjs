import { validSupabaseAccessToken } from '../providers/bdp-supabase-auth-user-verifier.js';
import { projectCommands } from '../providers/bdp-project-boards.js';

const cookieName = '__Host-ldos_pilot';
const cookiePolicy = '; Path=/; Secure; HttpOnly; SameSite=Strict';
const routes = new Map([
  ['/api/pilot/workspace', ['GET', 'status', []]],
  ['/api/pilot/workspace/options', ['POST', 'options', []]],
  ['/api/pilot/workspace/challenge', ['POST', 'challenge', ['factor']]],
  ['/api/pilot/workspace/confirm', ['POST', 'confirm', ['attempt', 'code']]],
  ['/api/pilot/workspace/logout', ['POST', 'logout', []]],
  ['/api/pilot/workspace/search', ['POST', 'search', ['county', 'by', 'term']]],
  ['/api/pilot/workspace/search-bexar', ['POST', 'searchBexar', ['county', 'by', 'term']]],
  ['/api/pilot/workspace/list-saved', ['POST', 'listSaved', ['county', 'after']]],
  ['/api/pilot/workspace/list-board', ['POST', 'listBoard', ['county', 'after', 'stage']]],
  ['/api/pilot/workspace/list-followups', ['POST', 'listFollowups', ['county', 'view', 'stage', 'after']]],
  [
    '/api/pilot/workspace/save-followup',
    [
      'POST',
      'saveFollowup',
      ['county', 'accountId', 'version', 'nextAction', 'dueOn', 'disposition', 'reason'],
      6144,
    ],
  ],
  ['/api/pilot/workspace/move-parcel', ['POST', 'moveParcel', ['county', 'accountId', 'stage', 'version']]],
  ['/api/pilot/workspace/save-parcel', ['POST', 'saveParcel', ['county', 'accountId']]],
  ['/api/pilot/workspace/remove-parcel', ['POST', 'removeParcel', ['county', 'accountId']]],
]);
const parcelOperations = new Set([
  'projectBoards',
  'search',
  'searchBexar',
  'listSaved',
  'listBoard',
  'listFollowups',
  'saveFollowup',
  'moveParcel',
  'saveParcel',
  'removeParcel',
]);
for (const [command, fields] of Object.entries(projectCommands)) {
  routes.set('/api/pilot/workspace/projects/' + command, ['POST', 'projectBoards', fields, command === 'work' ? 65536 : 9500, command]);
}

export async function readPilotBody(req, fields, maxBytes = 256) {
  const length = req.headers['content-length'];
  if (req.headers['transfer-encoding']) return null;
  if (!fields.length) return !length || length === '0' ? {} : null;
  if (
    !/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '') ||
    !/^[1-9]\d{0,4}$/.test(length || '') ||
    Number(length) > maxBytes
  )
    return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) return null;
    chunks.push(chunk);
  }
  if (size !== Number(length)) return null;
  try {
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    return data &&
      typeof data === 'object' &&
      !Array.isArray(data) &&
      fields.length === Object.keys(data).length &&
      fields.every((k) => typeof data[k] === 'string' && Object.hasOwn(data, k))
      ? data
      : null;
  } catch {
    return null;
  }
}

export async function serveWorkspace(req, res, origin, workspace, json) {
  const route = routes.get(req.url);
  if (!route || req.method !== route[0]) return json(404);
  const isParcelOperation = parcelOperations.has(route[1]);
  if (isParcelOperation && typeof workspace[route[1]] !== 'function') return json(404);
  const source = req.headersDistinct.origin ?? [];
  if (
    source.length > 1 ||
    (source.length && source[0] !== origin) ||
    (req.method === 'POST' && source.length !== 1) ||
    req.headers['sec-fetch-site'] === 'cross-site'
  )
    return json(403);
  const matches = (req.headers.cookie || '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(cookieName + '='));
  if (matches.length > 1) return json(400);
  const raw = matches[0]?.slice(cookieName.length + 1);
  const values = req.headersDistinct.authorization ?? [];
  const token = values.length === 1 && values[0].startsWith('Bearer ') ? values[0].slice(7) : null;
  const operation = route[1];
  if (operation === 'status' || operation === 'logout' || isParcelOperation) {
    if (values.length) return json(400);
    if (isParcelOperation && !raw) return json(401);
  } else if (!validSupabaseAccessToken(token)) return json(401);
  const body = await readPilotBody(req, route[2], route[3] ?? (isParcelOperation ? 1024 : 256));
  if (!body) return json(400);
  if (isParcelOperation) {
    const { status, ...result } = operation === 'projectBoards'
      ? await workspace.projectBoards(raw, route[4], body)
      : await workspace[operation](raw, body);
    return json(status, result);
  }
  if (operation === 'confirm') {
    const result = await workspace.confirm(token, body.attempt, body.code, raw);
    if (result.status !== 200) return json(result.status);
    const seconds = Math.floor((result.expiry - Date.now()) / 1000);
    if (seconds < 1) return json(401);
    res.setHeader('Set-Cookie', cookieName + '=' + result.handle + cookiePolicy + '; Max-Age=' + seconds);
    return json(200, { state: 'signed_in' });
  }
  if (operation === 'logout') {
    const { status } = await workspace.logout(raw);
    if (status === 200) res.setHeader('Set-Cookie', cookieName + '=' + cookiePolicy + '; Max-Age=0');
    return json(status);
  }
  const { status, ...result } =
    operation === 'status'
      ? await workspace.status(raw)
      : operation === 'options'
        ? await workspace.options(token)
        : await workspace.challenge(token, body.factor);
  return json(status, result);
}
