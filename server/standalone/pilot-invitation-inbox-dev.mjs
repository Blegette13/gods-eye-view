import { serveWorkspace } from './pilot-workspace-http.mjs';
import { serveCountyAccess } from './pilot-county-access-http.mjs';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { validSupabaseAccessToken } from '../providers/bdp-supabase-auth-user-verifier.js';
import { isCustodianUuid } from '../providers/bdp-custodian-assurance.js';

const resources = new Map(
  [
    ['/pilot/invitations', ['index.html', 'text/html; charset=utf-8']],
    ['/pilot/county-access', ['county-access.html', 'text/html; charset=utf-8']],
    ['/pilot/county-access.js', ['county-access.js', 'text/javascript; charset=utf-8']],
    ['/pilot/workspace', ['workspace.html', 'text/html; charset=utf-8']],
    ['/pilot/workspace.js', ['workspace.js', 'text/javascript; charset=utf-8']],
    ['/pilot/workspace-parcels.js', ['workspace-parcels.js', 'text/javascript; charset=utf-8']],
    ['/pilot/workspace-saved-parcels.js', ['workspace-saved-parcels.js', 'text/javascript; charset=utf-8']],
    ['/pilot/workspace-parcel-followup.js', ['workspace-parcel-followup.js', 'text/javascript; charset=utf-8']],
    ['/pilot/workspace-projects.js', ['workspace-projects.js', 'text/javascript; charset=utf-8']],
    ['/pilot/workspace-project-cards.js', ['workspace-project-cards.js', 'text/javascript; charset=utf-8']],
    ['/pilot/workspace-access.js', ['workspace-access.js', 'text/javascript; charset=utf-8']],
    ['/pilot/auth.js', ['auth.js', 'text/javascript; charset=utf-8']],
    ['/pilot/activation', ['activation.html', 'text/html; charset=utf-8']],
    ['/pilot/activation.js', ['activation.js', 'text/javascript; charset=utf-8']],
    ['/pilot/inbox.js', ['inbox.js', 'text/javascript; charset=utf-8']],
    ['/pilot/inbox.css', ['inbox.css', 'text/css; charset=utf-8']],
  ].map(([path, [filename, type]]) => [
    path,
    { type, body: readFileSync(new URL('./pilot-inbox/' + filename, import.meta.url)) },
  ]),
);

for (const name of ['acquisition/workbook.js', 'acquisition/workbook.css', 'acquisition/casework.js',
  'economics/acquisitionEconomics.js', 'title/ownershipReview.js']) {
  resources.set('/pilot/' + name, {
    type: name.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
    body: readFileSync(new URL('../../src/bdp/' + name, import.meta.url)),
  });
}

export async function startDisposableInvitationInbox({
  inbox,
  activation,
  workspace,
  countyAccess,
  authOrigin,
  publishableKey,
  port = 0,
}) {
  const auth = new URL(authOrigin);
  if (
    auth.origin !== authOrigin ||
    auth.protocol !== 'http:' ||
    auth.hostname !== '127.0.0.1' ||
    !auth.port ||
    !/^sb_publishable_[A-Za-z0-9_-]{8,256}$/.test(publishableKey)
  )
    throw new Error('A loopback fixture Auth service is required');
  const server = createServer(
    { maxHeaderSize: 12288, requestTimeout: 6000, headersTimeout: 6000 },
    async (req, res) => {
      const host = '127.0.0.1:' + server.address().port;
      const origin = 'http://' + host;
      const json = (status, data = {}) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(data));
      };
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self' " +
          auth.origin +
          "; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
      );
      try {
        if (!req.url.startsWith('/') || req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== host)
          return json(404);
        if (req.url.startsWith('/api/pilot/county-access'))
          return countyAccess ? await serveCountyAccess(req, origin, countyAccess, json) : json(404);
        if (!countyAccess && req.url.startsWith('/pilot/county-access')) return json(404);
        if (req.url.startsWith('/api/pilot/workspace')) {
          if (!workspace) return json(404);
          return await serveWorkspace(req, res, origin, workspace, json);
        }
        if (
          req.headers['transfer-encoding'] ||
          (req.headers['content-length'] && req.headers['content-length'] !== '0')
        )
          return json(404);
        if (!workspace && req.url.startsWith('/pilot/workspace')) return json(404);
        if (!activation && (req.url === '/pilot/activation' || req.url === '/pilot/activation.js'))
          return json(404);
        const resource = resources.get(req.url);
        if (req.method === 'GET' && resource) {
          res.writeHead(200, { 'Content-Type': resource.type });
          res.end(resource.body);
          return;
        }
        if (req.method === 'GET' && req.url === '/pilot/config')
          return json(200, { authOrigin, publishableKey });
        if (
          req.headers.cookie ||
          (req.headers.origin && req.headers.origin !== origin) ||
          (req.method === 'POST' && req.headers.origin !== origin)
        )
          return json(403);
        const url = new URL(req.url, origin);
        if (url.origin !== origin) return json(404);
        const list = req.method === 'GET' && url.pathname === '/api/pilot/invitations';
        const accept =
          req.method === 'POST' &&
          !url.search &&
          /^\/api\/pilot\/invitations\/([a-f0-9-]{36})\/accept$/.exec(url.pathname);
        const reviewerAction =
          activation &&
          req.method === 'POST' &&
          !url.search &&
          /^\/api\/pilot\/activation\/([a-f0-9-]{36})\/(open|confirm)$/.exec(url.pathname);
        if (!list && !accept && !reviewerAction) return json(404);
        const values = req.headersDistinct.authorization ?? [];
        const token = values.length === 1 && values[0].startsWith('Bearer ') ? values[0].slice(7) : null;
        if (!validSupabaseAccessToken(token)) return json(401);
        if (
          list &&
          (url.searchParams.size > 1 ||
            (url.searchParams.size && !isCustodianUuid(url.searchParams.get('before'))))
        )
          return json(400);
        if (reviewerAction) {
          const { status, ...body } = await activation[reviewerAction[2]](token, reviewerAction[1]);
          return json(status, body);
        }
        const { status, ...body } = list
          ? await inbox.list(token, url.searchParams.get('before'))
          : await inbox.accept(token, accept[1]);
        return json(
          status,
          list && status === 200
            ? {
                ...body,
                ...(workspace && { workspaceAvailable: true }),
                ...(countyAccess && { countyAccessAvailable: true }),
              }
            : body,
        );
      } catch {
        if (!res.headersSent) json(503);
        else res.end();
      }
    },
  );
  server.keepAliveTimeout = 1000;
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', fail);
      ok();
    });
  });
  return {
    url: 'http://127.0.0.1:' + server.address().port + '/pilot/invitations',
    close: () => new Promise((ok, fail) => server.close((error) => (error ? fail(error) : ok()))),
  };
}
