import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { committedReceipt } from './bdp-committed-receipt.js';
import { createInvitationActorVerifier, isCustodianUuid } from './bdp-custodian-assurance.js';

const record = 'SELECT ldos_enrollment.record_sponsor_action($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS receipt';
const apply = 'SELECT ldos_enrollment.apply_sponsor_action($1,$2,$3,$4) AS receipt';

export function createSponsorActionRecorder(provider, verifierPool) {
  const verify = createInvitationActorVerifier(provider);
  return async (token, id, action, target, digest) => {
    if (!isCustodianUuid(id) || !isCustodianUuid(target)) return null;
    const proof = await verify(token);
    if (!proof || proof.subject === target) return null;
    const staged = await committedReceipt(verifierPool, record, [id, action, proof.subject, target, proof.issuer, digest,
      proof.sessionDigest, proof.factorType, new Date(proof.verifiedAt * 1000), new Date(proof.expiresAt * 1000)]);
    return staged === id ? id : null;
  };
}

export function createPilotInvitations({ provider, verifierPool, managerPool, issuerPool }) {
  const recordAction = createSponsorActionRecorder(provider, verifierPool);
  async function perform(token, id, action, target, digest, pool) {
    if (!await recordAction(token, id, action, target, digest)) return null;
    const applied = await committedReceipt(pool, apply, [id, action, target, digest]);
    return applied === id ? id : null;
  }

  return Object.freeze({
    designateSponsor(token, target, id = randomUUID()) {
      return perform(token, id, 'designate', target, null, managerPool);
    },
    removeSponsor(token, target, id = randomUUID()) {
      return perform(token, id, 'remove', target, null, managerPool);
    },
    prepareInvitation(target) {
      if (!isCustodianUuid(target)) throw new TypeError('An applicant provider subject is required');
      const id = randomUUID();
      const nonce = randomBytes(32).toString('hex');
      const digest = createHash('sha256').update(nonce, 'ascii').digest('hex');
      return Object.freeze({ id, async issue(token) {
        const issued = await perform(token, id, 'invite', target, digest, issuerPool);
        return issued && Object.freeze({ inviteId: issued, nonce });
      } });
    },
  });
}
