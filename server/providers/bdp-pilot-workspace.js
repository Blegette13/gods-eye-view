import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createPilotMemberMfaVerifier, isCustodianUuid } from './bdp-custodian-assurance.js';
import { createPilotParcelSearch } from './bdp-pilot-parcel-search.js';
import { createBexarWorkspaceSearch, bexarScreeningParcel } from './bdp-pilot-bexar-live.js';
import { createSavedParcelOperations } from './bdp-pilot-saved-parcels.js';
import { createProjectBoards } from './bdp-project-boards.js';
import {
  confirmedSupabaseSubject,
  readSupabaseAuthJson,
  resolveSupabaseAuthConfig,
  validSupabaseAccessToken,
} from './bdp-supabase-auth-user-verifier.js';

const handleFormat = /^[A-Za-z0-9_-]{43}$/;
const confirmWindow = 2 * 60_000;

function remember(map, key, value, expires) {
  clearTimeout(map.get(key)?.timer);
  value.timer = setTimeout(() => map.delete(key), Math.max(0, expires - Date.now()));
  value.timer.unref();
  map.set(key, value);
}

function forget(map, key) {
  clearTimeout(map.get(key)?.timer);
  map.delete(key);
}

// Both scratch-only connections (Auth and PostgreSQL) are supplied by the loopback host.
// Public methods accept only the browser credentials necessary for their own operation.
export function createPilotWorkspace({
  provider,
  pool,
  sessionKey,
  parcelSearch = false,
  bexarLive = false,
  savedParcels = false,
  projectBoards = false,
  publicParcelFetch = fetch,
}) {
  const config = resolveSupabaseAuthConfig(provider);
  if (!Buffer.isBuffer(sessionKey) || sessionKey.length !== 32)
    throw new TypeError('A 32-byte workspace session key is required');
  const signingKey = Buffer.from(sessionKey);
  const issuer = config.baseUrl + '/auth/v1';
  const mfaProvider = Object.freeze({
    projectUrl: config.baseUrl,
    publishableKey: config.publishableKey,
    fetchImpl: config.fetchImpl,
  });
  const challenges = new Map();
  const sessions = new Map();
  const mac = (purpose, ...parts) =>
    createHmac('sha256', signingKey)
      .update([purpose, ...parts].join('\0'))
      .digest();
  const handleDigest = (raw) =>
    typeof raw === 'string' && handleFormat.test(raw) ? mac('ledger', raw).toString('hex') : null;
  const authTag = (token) => mac('provider token', token);

  async function auth(path, token, body) {
    if (!validSupabaseAccessToken(token)) return null;
    const signal = AbortSignal.timeout(5000);
    const response = await config.fetchImpl(issuer + path, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
      signal,
      headers: {
        apikey: config.publishableKey,
        Authorization: 'Bearer ' + token,
        Accept: 'application/json',
        ...(body && { 'Content-Type': 'application/json' }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    try {
      return await readSupabaseAuthJson(response, signal);
    } finally {
      try {
        await response.body?.cancel();
      } catch {
        /* Reader already closed. */
      }
    }
  }

  async function query(sql, values) {
    try {
      return await pool.query(sql, values);
    } catch (error) {
      if (error?.code !== '40001') throw error;
      return pool.query(sql, values);
    }
  }

  async function readMember(raw, sql, parameters = []) {
    const digest = handleDigest(raw);
    const entry = sessions.get(digest);
    if (!entry) return null;
    const evidence = await entry.verify(entry.accessToken);
    if (!evidence || evidence.issuer !== issuer) return null;
    const { rows } = await query(sql, [
      digest,
      evidence.subject,
      issuer,
      evidence.sessionDigest,
      ...parameters,
    ]);
    if (rows.length !== 1 || !(rows[0]?.expires_at instanceof Date)) return null;
    const expiresAt = Math.min(rows[0].expires_at.getTime(), evidence.expiresAt * 1000);
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now() || sessions.get(digest) !== entry) return null;
    return { row: rows[0], expiresAt };
  }

  async function eligible(token) {
    const user = await auth('/user', token);
    const subject = confirmedSupabaseSubject(user);
    if (!subject) return { status: 401 };
    const { rows } = await query('SELECT ldos_workspace.can_sign_in($1,$2) AS eligible', [subject, issuer]);
    if (rows[0]?.eligible !== true) return { status: 403 };
    const factors = (Array.isArray(user.factors) ? user.factors : [])
      .filter((f) => f?.status === 'verified' && f.factor_type === 'totp' && isCustodianUuid(f.id))
      .map((f, i) => ({
        id: f.id,
        name:
          typeof f.friendly_name === 'string' && f.friendly_name.trim()
            ? f.friendly_name.slice(0, 80)
            : 'Authenticator ' + (i + 1),
      }));
    return { status: 200, subject, factors };
  }

  const searchBexar =
    parcelSearch === true && bexarLive === true && createBexarWorkspaceSearch(readMember, publicParcelFetch);
  const shortlist =
    searchBexar && savedParcels === true && createSavedParcelOperations(readMember, searchBexar);
  const projects = shortlist && projectBoards === true && createProjectBoards(readMember, async accountId => {
    const parcel = await bexarScreeningParcel(accountId, publicParcelFetch, AbortSignal.timeout(15000));
    const {screenBdpParcelIntelligence} = await import('./bdp-intelligence.js');
    const {sourceCoverage,evidence} = await screenBdpParcelIntelligence(parcel);
    // The board receives screening measurements. Geometry and the underlying provider payload stay here.
    return {sourceCoverage,reportedAcres:parcel.property.acres,evidence:{
      flood:evidence.flood ? {mapped_flood_percent:evidence.flood.mapped_flood_percent,coverage_complete:evidence.flood.coverage_complete} : null,
      energy:evidence.energy ? {pipeline_crossing_count:evidence.energy.pipeline_crossing_count} : null,
    }};
  });
  return Object.freeze({
    async options(token) {
      const { status, factors } = await eligible(token);
      return status === 200 ? { status, factors } : { status };
    },
    async challenge(token, id) {
      if (!isCustodianUuid(id)) return { status: 400 };
      const member = await eligible(token);
      if (member.status !== 200) return { status: member.status };
      if (!member.factors.some((f) => f.id === id)) return { status: 403 };
      if (challenges.size >= 512) return { status: 429 };
      const factorPath = '/factors/' + id;
      const reply = await auth(factorPath + '/challenge', token, {});
      if (!isCustodianUuid(reply?.id)) return { status: 403 };
      if (challenges.size >= 512) return { status: 429 };
      const attempt = randomUUID();
      const expires = Date.now() + confirmWindow;
      remember(
        challenges,
        attempt,
        { tag: authTag(token), subject: member.subject, factor: id, challenge: reply.id, expires },
        expires,
      );
      return { status: 201, attempt };
    },
    async confirm(token, attempt, code, previous) {
      if (!validSupabaseAccessToken(token)) return { status: 401 };
      if (!isCustodianUuid(attempt) || typeof code !== 'string' || !/^\d{6}$/.test(code))
        return { status: 400 };
      const challenge = challenges.get(attempt);
      if (!challenge || challenge.expires <= Date.now() || !timingSafeEqual(challenge.tag, authTag(token)))
        return { status: 403 };
      // Retrying a lost reply can reuse this exact operation. The provider verifies
      // the one-time code once. A different code requires a new challenge.
      const codeTag = mac('confirmation', attempt, code);
      if (challenge.codeTag && !timingSafeEqual(codeTag, challenge.codeTag)) return { status: 403 };
      challenge.codeTag = codeTag;
      challenge.elevated ??= auth('/factors/' + challenge.factor + '/verify', token, {
        challenge_id: challenge.challenge,
        code,
      })
        .then((data) => (validSupabaseAccessToken(data?.access_token) ? data.access_token : null))
        .catch(() => null);
      const accessToken = await challenge.elevated;
      if (!accessToken) {
        forget(challenges, attempt);
        return { status: 403 };
      }
      const verify = createPilotMemberMfaVerifier(mfaProvider, challenge.factor);
      const evidence = await verify(accessToken);
      if (
        !evidence ||
        evidence.subject !== challenge.subject ||
        evidence.issuer !== issuer ||
        challenge.expires <= Date.now()
      )
        return { status: 403 };
      const handle = mac(
        'cookie',
        issuer,
        evidence.subject,
        evidence.sessionDigest,
        challenge.factor,
      ).toString('base64url');
      const digest = handleDigest(handle);
      const oldDigest = handleDigest(previous);
      const { rows } = await query('SELECT ldos_workspace.sign_in($1,$2,$3,$4,$5,$6,$7) AS expiry', [
        evidence.subject,
        issuer,
        evidence.sessionDigest,
        new Date(evidence.verifiedAt * 1000),
        new Date(evidence.expiresAt * 1000),
        digest,
        oldDigest,
      ]);
      const expiry = rows[0]?.expiry?.getTime();
      if (!Number.isFinite(expiry) || expiry <= Date.now()) return { status: 403 };
      if (oldDigest && oldDigest !== digest) forget(sessions, oldDigest);
      // Supabase tokens live only in this process and expire with the app session.
      // A cold host asks the member to sign in again. PostgreSQL holds only digests.
      if (sessions.get(digest)?.accessToken !== accessToken)
        remember(sessions, digest, { accessToken, verify }, expiry);
      return { status: 200, handle, expiry };
    },
    async status(raw) {
      const member = await readMember(raw, 'SELECT * FROM ldos_workspace.member_status($1,$2,$3,$4)');
      if (!member || !isCustodianUuid(member.row.application_reference)) return { status: 401 };
      const { row, expiresAt } = member;
      if (
        !Array.isArray(row.counties) ||
        !row.counties.every(
          (c) =>
            c &&
            typeof c.fips === 'string' &&
            /^48\d{3}$/.test(c.fips) &&
            (c.name === null || (typeof c.name === 'string' && c.name.length > 0)),
        )
      )
        return { status: 503 };
      return {
        status: 200,
        applicationReference: row.application_reference,
        expiresAt: new Date(expiresAt).toISOString(),
        assignedCounties: row.counties.length,
        counties: row.counties,
        ...(parcelSearch === true && { parcelSearchAvailable: true }),
        ...(searchBexar && row.counties.some((c) => c.fips === '48029') && {
          bexarLiveAvailable: true,
          ...(shortlist && { savedParcelsAvailable: true }),
          ...(projects && { projectBoardsAvailable: true }),
        }),
      };
    },
    ...(parcelSearch === true && { search: createPilotParcelSearch(readMember) }),
    ...(searchBexar && { searchBexar }),
    ...shortlist,
    ...(projects && { projectBoards: projects }),
    async logout(raw) {
      const digest = handleDigest(raw);
      if (digest) {
        const { rows } = await query('SELECT ldos_workspace.sign_out($1) AS ended', [digest]);
        if (rows[0]?.ended !== true) return { status: 503 };
        forget(sessions, digest);
      }
      return { status: 200 };
    },
    close() {
      for (const map of [challenges, sessions]) for (const key of map.keys()) forget(map, key);
    },
  });
}
