import { createHash } from 'node:crypto';
import { committedReceipt } from './bdp-committed-receipt.js';
import { createEnrollmentReviewerVerifier, isCustodianUuid } from './bdp-custodian-assurance.js';
import { createUnroutedSupabaseAuthVerifier } from './bdp-supabase-auth-user-verifier.js';

export function createInvitationRedemption(provider, verifierPool) {
  const verifier = createUnroutedSupabaseAuthVerifier(provider);
  return async (token, inviteId, nonce) => {
    if (!isCustodianUuid(inviteId) || typeof nonce !== 'string' || !/^[0-9a-f]{64}$/.test(nonce)) return null;
    const identity = await verifier.verifyUserToken({ accessToken: token, signal: AbortSignal.timeout(5000) });
    if (!identity || !isCustodianUuid(identity.subject)) return null;
    const digest = createHash('sha256').update(nonce, 'ascii').digest('hex');
    return committedReceipt(verifierPool, 'SELECT ldos_enrollment.redeem_invitation($1,$2,$3,$4) AS receipt',
      [inviteId, identity.subject, identity.issuer, digest]);
  };
}

export function createEnrollmentReviewEvidence(provider, reviewerSubject, verifierPool) {
  const verify = createEnrollmentReviewerVerifier(provider, reviewerSubject);
  return async (token, requestId) => {
    if (!isCustodianUuid(requestId)) return null;
    const proof = await verify(token);
    if (!proof) return null;
    return committedReceipt(verifierPool, 'SELECT ldos_enrollment.record_review_evidence($1,$2,$3,$4,$5,$6,$7) AS receipt',
      [requestId, proof.subject, proof.issuer, proof.sessionDigest, proof.factorType,
        new Date(proof.verifiedAt * 1000), new Date(proof.expiresAt * 1000)]);
  };
}

export async function approveSuspendedEnrollment(reviewerPool, requestId, evidenceId) {
  if (!isCustodianUuid(requestId) || !isCustodianUuid(evidenceId)) return null;
  const approved = await committedReceipt(reviewerPool, 'SELECT ldos_enrollment.approve_suspended($1,$2) AS receipt', [requestId, evidenceId]);
  return approved === evidenceId ? approved : null;
}

export async function executeSuspendedEnrollment(writerPool, requestId, approvalId) {
  if (!isCustodianUuid(requestId) || !isCustodianUuid(approvalId)) return null;
  return committedReceipt(writerPool, 'SELECT ldos_enrollment.enroll_suspended($1,$2) AS receipt', [requestId, approvalId]);
}
