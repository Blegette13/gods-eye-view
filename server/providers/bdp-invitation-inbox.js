import { createHash, createHmac, randomUUID } from 'node:crypto';
import { committedReceipt } from './bdp-committed-receipt.js';
import { isCustodianUuid } from './bdp-custodian-assurance.js';
import { createSponsorActionRecorder } from './bdp-pilot-invitations.js';
import {
  createUnroutedSupabaseAuthVerifier,
  resolveSupabaseAuthConfig,
} from './bdp-supabase-auth-user-verifier.js';

const keyName = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const bindingSql = 'SELECT ldos_enrollment.inbox_issuance_version($1,$2,$3,$4,$5) AS version';
const issueSql = 'SELECT ldos_enrollment.issue_inbox_invitation($1,$2,$3,$4) AS receipt';
const acceptSql = 'SELECT ldos_enrollment.accept_inbox_invitation($1,$2,$3,$4) AS receipt';

// The application holds these versioned keys outside PostgreSQL. The original
// one-use invitation verifier consumes the same SHA-256 digest as code delivery.
export function createInvitationKeys(active, entries) {
  if (!Array.isArray(entries) || typeof active !== 'string') throw new TypeError('Invitation keys required');
  const keys = new Map();
  for (const { version, key } of entries) {
    if (
      typeof version !== 'string' ||
      !keyName.test(version) ||
      keys.has(version) ||
      !Buffer.isBuffer(key) ||
      key.length !== 32
    )
      throw new TypeError('Invalid invitation key');
    keys.set(version, Buffer.from(key));
  }
  if (!keys.has(active)) throw new TypeError('Active invitation key unavailable');
  const versions = Object.freeze([active, ...[...keys.keys()].filter((version) => version !== active)]);
  return Object.freeze({
    versions,
    digest(version, issuer, subject, inviteId) {
      const key = keys.get(version);
      if (!key) throw new Error('Invitation key unavailable');
      const nonce = createHmac('sha256', key)
        .update(JSON.stringify(['land-os:recipient-invitation:v1', version, issuer, subject, inviteId]))
        .digest('hex');
      return createHash('sha256').update(nonce, 'ascii').digest('hex');
    },
  });
}

export function createInboxInvitationIssuer({ provider, verifierPool, issuerPool, keys }) {
  const record = createSponsorActionRecorder(provider, verifierPool);
  const issuer = resolveSupabaseAuthConfig(provider).baseUrl + '/auth/v1';
  return async function issue(token, subject, id = randomUUID()) {
    if (!isCustodianUuid(subject) || !isCustodianUuid(id)) return null;
    const digests = keys.versions.map((version) => keys.digest(version, issuer, subject, id));
    const { rows } = await issuerPool.query(bindingSql, [id, subject, issuer, keys.versions, digests]);
    const version = rows[0]?.version;
    const index = keys.versions.indexOf(version);
    if (index === -1) return null;
    const digest = digests[index];
    if (!(await record(token, id, 'invite', subject, digest))) return null;
    const issued = await committedReceipt(issuerPool, issueSql, [id, subject, digest, version]);
    return issued === id ? id : null;
  };
}

export function createRecipientInbox({ provider, pool, keys }) {
  const verifier = createUnroutedSupabaseAuthVerifier(provider);
  const identify = (token) =>
    verifier.verifyUserToken({ accessToken: token, signal: AbortSignal.timeout(5000) });
  return Object.freeze({
    async list(token, before = null) {
      if (before !== null && !isCustodianUuid(before)) return { status: 400 };
      const identity = await identify(token);
      if (!identity) return { status: 401 };
      const { rows } = await pool.query('SELECT * FROM ldos_enrollment.list_inbox_invitations($1,$2,$3)', [
        identity.subject,
        identity.issuer,
        before,
      ]);
      const invitations = rows.slice(0, 20).map((row) => ({
        id: row.id,
        issuedAt: row.issued_at.toISOString(),
        expiresAt: row.expires_at.toISOString(),
        state: row.state,
        ...(row.state === 'submitted' && {
          requestId: row.request_id,
          applicationStatus: row.application_status ?? 'unavailable',
        }),
      }));
      return { status: 200, invitations, next: rows.length > 20 ? invitations.at(-1).id : null };
    },
    async accept(token, id) {
      if (!isCustodianUuid(id)) return { status: 400 };
      const identity = await identify(token);
      if (!identity) return { status: 401 };
      const { rows } = await pool.query('SELECT * FROM ldos_enrollment.inbox_submission_binding($1,$2,$3)', [
        id,
        identity.subject,
        identity.issuer,
      ]);
      const invitation = rows[0];
      if (!invitation) return { status: 404 };
      if (invitation.state === 'submitted') return { status: 200, state: 'submitted' };
      const digest = keys.digest(invitation.key_version, identity.issuer, identity.subject, id);
      const request = await committedReceipt(pool, acceptSql, [
        id,
        identity.subject,
        identity.issuer,
        digest,
      ]);
      return request ? { status: 200, state: 'submitted' } : { status: 409 };
    },
  });
}
