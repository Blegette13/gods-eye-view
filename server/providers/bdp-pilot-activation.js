import { committedReceipt } from './bdp-committed-receipt.js';
import { createEnrollmentReviewerVerifier, isCustodianUuid } from './bdp-custodian-assurance.js';
import { createUnroutedSupabaseAuthVerifier } from './bdp-supabase-auth-user-verifier.js';

const openSql = 'SELECT ldos_enrollment.open_activation($1,$2,$3) AS receipt';
const resultSql = 'SELECT ldos_enrollment.completed_activation($1,$2,$3) AS receipt';
const evidenceSql = 'SELECT ldos_enrollment.record_activation_evidence($1,$2,$3,$4,$5,$6,$7) AS receipt';
const approveSql = 'SELECT ldos_enrollment.approve_activation($1,$2) AS receipt';
const activateSql = 'SELECT ldos_enrollment.activate_account($1,$2) AS receipt';

export function createPilotActivation({ provider, reviewerSubject, verifierPool, reviewerPool, writerPool }) {
  const identity = createUnroutedSupabaseAuthVerifier(provider);
  const verifyMfa = createEnrollmentReviewerVerifier(provider, reviewerSubject);
  return Object.freeze({
    async open(token, request) {
      if (!isCustodianUuid(request)) return { status: 400 };
      const reviewer = await identity.verifyUserToken({
        accessToken: token,
        signal: AbortSignal.timeout(5000),
      });
      if (!reviewer || reviewer.subject !== reviewerSubject) return { status: 403 };
      const action = await committedReceipt(verifierPool, openSql, [
        request,
        reviewer.subject,
        reviewer.issuer,
      ]);
      return action ? { status: 201, action } : { status: 409 };
    },
    async confirm(token, action) {
      if (!isCustodianUuid(action)) return { status: 400 };
      const factor = await verifyMfa(token);
      if (!factor) return { status: 403 };
      const binding = [action, factor.subject, factor.issuer];
      const complete = () => committedReceipt(verifierPool, resultSql, binding);
      const success = { status: 200, state: 'active' };
      if ((await complete()) === action) return success;
      const evidence = await committedReceipt(verifierPool, evidenceSql, [
        ...binding,
        factor.sessionDigest,
        factor.factorType,
        new Date(factor.verifiedAt * 1000),
        new Date(factor.expiresAt * 1000),
      ]);
      if (
        evidence &&
        (await committedReceipt(reviewerPool, approveSql, [action, evidence])) === evidence &&
        (await committedReceipt(writerPool, activateSql, [action, evidence])) === action
      )
        return success;
      // A concurrent confirmation can finish between the first read and the attempted write.
      return (await complete()) === action ? success : { status: 409 };
    },
  });
}
