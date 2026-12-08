import { setTimeout as delay } from 'node:timers/promises';
import { isCustodianUuid } from './bdp-custodian-assurance.js';
import { readSupabaseAuthJson } from './bdp-supabase-auth-user-verifier.js';

const safeAddress = (value) =>
  typeof value === 'string' &&
  value.length <= 254 &&
  !/\s/.test(value) &&
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(value);

// getUserById is a server-held directory operation for one fixed Auth project.
// The caller supplies a provider subject, never an address chosen by a sponsor.
export function createInvitationMailDirectory(issuer, getUserById) {
  if (
    !/^https:\/\/[a-z0-9]{8,40}\.supabase\.co\/auth\/v1$/.test(issuer) ||
    typeof getUserById !== 'function'
  ) {
    throw new TypeError('A fixed Auth project and a private user directory are required');
  }
  return async (project, subject, signal) => {
    if (project !== issuer || !isCustodianUuid(subject)) return null;
    const { data, error } = await getUserById(subject, signal);
    const user = data?.user;
    const confirmed = Date.parse(user?.email_confirmed_at);
    if (
      error ||
      user?.id !== subject ||
      user.role !== 'authenticated' ||
      user.is_anonymous !== false ||
      user.deleted_at ||
      (user.banned_until && !(Date.parse(user.banned_until) <= Date.now())) ||
      !Number.isFinite(confirmed) ||
      confirmed > Date.now() ||
      !safeAddress(user.email)
    )
      return null;
    return user.email;
  };
}

export function createInvitationMailTransport({ from, apiKey, inboxUrl, fetchImpl = fetch }) {
  const url = new URL(inboxUrl);
  const local = url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port;
  if (
    !safeAddress(from) ||
    typeof apiKey !== 'string' ||
    !/^[A-Za-z0-9_-]{8,256}$/.test(apiKey) ||
    (url.protocol !== 'https:' && !local) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/pilot/invitations'
  )
    throw new TypeError('A fixed sender, mail credential and inbox URL are required');
  const message =
    'You have an invitation to the Land Development Operating System pilot.\n\n' +
    'Sign in with the account that received this message to view the invitation and request review.\n\n' +
    url.href;
  return async (inviteId, to) => {
    if (!isCustodianUuid(inviteId) || !safeAddress(to)) return false;
    const signal = AbortSignal.timeout(5000);
    const response = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
      signal,
      headers: {
        Authorization: 'Bearer ' + apiKey,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'pilot-invitation/' + inviteId,
      },
      body: JSON.stringify({
        from,
        to: [to],
        subject: 'Your land development pilot invitation',
        text: message,
      }),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      return false;
    }
    return isCustodianUuid((await readSupabaseAuthJson(response, signal))?.id);
  };
}

export function createInvitationNotificationWorker({ pool, lookupAddress, send }) {
  async function processOne() {
    const { rows } = await pool.query('SELECT * FROM ldos_enrollment.claim_invitation_notice()');
    if (rows.length === 0) return 'idle';
    const job = rows[0];
    let accepted = false;
    const lookup = new AbortController();
    const deadline = setTimeout(() => lookup.abort(), 5000);
    try {
      const address = await Promise.race([
        lookupAddress(job.issuer, job.subject, lookup.signal),
        new Promise((resolve) =>
          lookup.signal.addEventListener('abort', () => resolve(null), { once: true }),
        ),
      ]);
      if (address) {
        const current = await pool.query('SELECT ldos_enrollment.notice_is_current($1,$2) AS ok', [
          job.invite_id,
          job.lease,
        ]);
        if (current.rows[0]?.ok) accepted = (await send(job.invite_id, address)) === true;
      }
    } catch {
      /* A delivery with an unknown outcome retries with the same relay key. */
    } finally {
      clearTimeout(deadline);
    }
    const result = await pool.query('SELECT ldos_enrollment.finish_invitation_notice($1,$2,$3) AS ok', [
      job.invite_id,
      job.lease,
      accepted,
    ]);
    return result.rows[0]?.ok && accepted ? 'accepted' : 'retry';
  }
  return Object.freeze({
    processOne,
    async run(signal) {
      while (!signal.aborted) {
        let result;
        try {
          result = await processOne();
        } catch {
          result = 'retry';
        }
        if (!signal.aborted && result !== 'accepted') {
          try {
            await delay(1000, undefined, { signal });
          } catch (error) {
            if (!signal.aborted) throw error;
          }
        }
      }
    },
  });
}
