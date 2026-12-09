import { validSupabaseAccessToken } from '../providers/bdp-supabase-auth-user-verifier.js';
import { readPilotBody } from './pilot-workspace-http.mjs';

const root = '/api/pilot/county-access';
const members = /^\/members\/([a-f0-9-]{36})(?:\/(48[0-9]{3})\/(assign|revoke))?$/;
const managers = /^\/managers\/([a-f0-9-]{36})(?:\/(designate|remove))?$/;

export async function serveCountyAccess(req, origin, service, json) {
  const path = req.url.slice(root.length);
  const member = members.exec(path),
    manager = managers.exec(path);
  if (path && !member && !manager) return json(404);
  const command = member?.[3] ?? manager?.[2];
  if (req.method !== (command ? 'POST' : 'GET')) return json(404);
  const origins = req.headersDistinct.origin ?? [];
  if (
    req.headers.cookie ||
    req.headers['sec-fetch-site'] === 'cross-site' ||
    origins.length > 1 ||
    (origins.length && origins[0] !== origin) ||
    (command && origins.length !== 1)
  )
    return json(403);
  const auth = req.headersDistinct.authorization ?? [];
  const token = auth.length === 1 && auth[0].startsWith('Bearer ') ? auth[0].slice(7) : null;
  if (!validSupabaseAccessToken(token)) return json(401);
  const body = await readPilotBody(req, command ? ['actionId', 'revision'] : []);
  if (!body) return json(400);
  const target = member?.[1] ?? manager?.[1] ?? null;
  const result = command
    ? await service.change(token, command, target, member?.[2] ?? null, body.revision, body.actionId)
    : await service.inspect(token, member ? 'member' : manager ? 'manager' : 'role', target);
  return json(result.status, result.data);
}
