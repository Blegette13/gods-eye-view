import { AuthClient } from '@supabase/auth-js';
import { createHash } from 'node:crypto';
import {
  readSupabaseAuthJson,
  resolveSupabaseAuthConfig,
  validSupabaseAccessToken,
} from './bdp-supabase-auth-user-verifier.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FRESH_SECONDS = 15 * 60;
const FACTOR_TYPES = new Map([
  ['totp', 'totp'],
  ['mfa/totp', 'totp'],
  ['mfa/phone', 'phone'],
  ['mfa/webauthn', 'webauthn'],
]);

export function isCustodianUuid(value) {
  return typeof value === 'string' && UUID.test(value) && value !== '00000000-0000-0000-0000-000000000000';
}

function seconds(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function authenticatedAudience(value) {
  return value === 'authenticated' || (Array.isArray(value) &&
    value.every(audience => typeof audience === 'string') && value.includes('authenticated'));
}

// One client per token check. The SDK may call /user during getClaims for a
// symmetric key. Reuse that one live reply only within this check.
function clientForToken({ baseUrl, publishableKey, fetchImpl }, token, signal) {
  const issuer = baseUrl + '/auth/v1';
  const userUrl = issuer + '/user';
  const keysUrl = issuer + '/.well-known/jwks.json';
  let currentUser;

  async function read(url, bearer) {
    const headers = { apikey: publishableKey, Accept: 'application/json', 'Cache-Control': 'no-store' };
    if (bearer) headers.Authorization = 'Bearer ' + token;
    const reply = await fetchImpl(url, {
      method: 'GET', headers, redirect: 'error', cache: 'no-store', credentials: 'omit', signal,
    });
    const data = await readSupabaseAuthJson(reply, signal);
    if (!data || typeof data !== 'object' || Array.isArray(data) || signal.aborted) {
      try { await reply.body?.cancel(); } catch { /* Already closed or cancelled. */ }
      throw new Error('Provider evidence unavailable');
    }
    return data;
  }

  return new AuthClient({
    url: issuer,
    // The SDK keys its process-wide public signing-key cache by storageKey.
    storageKey: 'ldos-custodian:' + issuer,
    autoRefreshToken: false, persistSession: false, detectSessionInUrl: false, skipAutoInitialize: true,
    fetch: async (url, options) => {
      signal.throwIfAborted();
      if (options?.method !== 'GET') throw new Error('Unexpected Auth request');
      const authorization = new Headers(options.headers).get('authorization');
      if (url === userUrl && authorization === 'Bearer ' + token) {
        currentUser ??= read(userUrl, true);
        return Response.json(await currentUser);
      }
      if (url === keysUrl && authorization === null) return Response.json(await read(keysUrl, false));
      throw new Error('Unexpected Auth endpoint');
    },
  });
}

function eligibleClaims(claims, issuer, now) {
  return claims && claims.iss === issuer && authenticatedAudience(claims.aud) &&
    claims.role === 'authenticated' && claims.is_anonymous === false && claims.aal === 'aal2' &&
    isCustodianUuid(claims.sub) && isCustodianUuid(claims.session_id) && Array.isArray(claims.amr) &&
    seconds(claims.iat) && claims.iat <= now && seconds(claims.exp) && claims.exp > now &&
    (claims.nbf === undefined || (seconds(claims.nbf) && claims.nbf <= now));
}

function recentMfa(claims, user, now, requiredAuthenticator) {
  if (user?.id !== claims.sub || user.role !== 'authenticated' ||
      user.is_anonymous !== false || !Array.isArray(user.factors)) return null;
  const activeTypes = new Set(user.factors.filter(f => f?.status === 'verified' &&
    (!requiredAuthenticator || (f.factor_type === 'totp' && f.id === requiredAuthenticator))).map(f => f.factor_type));
  let latest = null;
  for (const entry of claims.amr) {
    const type = FACTOR_TYPES.get(entry?.method);
    if (!type || !activeTypes.has(type) || !seconds(entry.timestamp) ||
        entry.timestamp > claims.iat || now - entry.timestamp >= FRESH_SECONDS) continue;
    if (!latest || entry.timestamp > latest.verifiedAt) {
      latest = { factorType: type, verifiedAt: entry.timestamp };
    }
  }
  return latest;
}

function createMfaVerifier(config, acceptsSubject, sessionPurpose, requiredAuthenticator = null) {
  const provider = resolveSupabaseAuthConfig(config);
  const issuer = provider.baseUrl + '/auth/v1';

  return async function verifyMfa(token) {
    if (!validSupabaseAccessToken(token)) return null;
    try {
      const signal = AbortSignal.timeout(5000);
      const client = clientForToken(provider, token, signal);
      const { data, error } = await client.getClaims(token);
      if (error || !['ES256', 'RS256', 'HS256'].includes(data?.header?.alg) ||
          !eligibleClaims(data.claims, issuer, Math.floor(Date.now() / 1000))) return null;
      if (acceptsSubject && !acceptsSubject(data.claims.sub)) return null;
      const live = await client.getUser(token);
      const now = Math.floor(Date.now() / 1000);
      if (live.error || signal.aborted || !eligibleClaims(data.claims, issuer, now)) return null;
      const mfa = recentMfa(data.claims, live.data?.user, now, requiredAuthenticator);
      if (!mfa) return null;
      const sessionDigest = createHash('sha256')
        .update(sessionPurpose + '\0' + issuer + '\0' + data.claims.session_id).digest('hex');
      return Object.freeze({ issuer, subject: data.claims.sub, sessionDigest, ...mfa,
        expiresAt: Math.min(data.claims.exp, mfa.verifiedAt + FRESH_SECONDS) });
    } catch {
      return null;
    }
  };
}

/** Only the fixed roster assigns a custodian duty. */
export function createCustodianEvidenceVerifier(config, { securitySubject, operationsSubject, candidateSubject }) {
  const people = [securitySubject, operationsSubject, candidateSubject];
  if (!people.every(isCustodianUuid) || new Set(people).size !== 3) {
    throw new TypeError('Two distinct custodians and a separate reviewer candidate are required');
  }
  const duties = new Map([[securitySubject, 'security'], [operationsSubject, 'operations']]);
  const verify = createMfaVerifier(config, subject => duties.has(subject), 'land-os:first-reviewer:session');
  return async token => {
    const evidence = await verify(token);
    return evidence && Object.freeze({ ...evidence, duty: duties.get(evidence.subject) });
  };
}

/** The database independently checks that this provider subject still holds the installed authority. */
export function createEnrollmentReviewerVerifier(config, reviewerSubject) {
  if (!isCustodianUuid(reviewerSubject)) throw new TypeError('A fixed enrollment reviewer is required');
  return createMfaVerifier(config, subject => subject === reviewerSubject, 'land-os:enrollment-review:session');
}

export function createPilotMemberMfaVerifier(config, authenticatorId) {
  if (!isCustodianUuid(authenticatorId)) throw new TypeError('An enrolled authenticator is required');
  return createMfaVerifier(config, null, 'land-os:pilot-member:session', authenticatorId);
}

/** The pilot sponsor roster is read from the private database for each action. */
export function createInvitationActorVerifier(config) {
  return createMfaVerifier(config, null, 'land-os:pilot-invitation:session');
}

export function createCountyAccessActorVerifier(config) {
  return createMfaVerifier(config, null, 'land-os:pilot-county-access:session');
}

export function createCustodianAssuranceCheck(config, roster) {
  const verify = createCustodianEvidenceVerifier(config, roster);
  return async token => {
    const evidence = await verify(token);
    if (!evidence) return null;
    const { duty, factorType, verifiedAt, expiresAt } = evidence;
    return Object.freeze({ duty, factorType, verifiedAt, expiresAt });
  };
}
