import { createCustodianEvidenceVerifier, isCustodianUuid } from './bdp-custodian-assurance.js';

const ISSUE = 'SELECT ldos_bootstrap.issue_provider_receipt($1::uuid,$2::uuid,$3::text,$4::uuid,' +
  '$5::text,$6::text,$7::text,$8::timestamptz,$9::timestamptz) AS receipt';
const ATTEST = 'SELECT ldos_bootstrap.attest_with_receipt($1::uuid,$2::uuid,$3::text,$4::uuid) AS receipt';

function requestBinding({ challenge, candidate, issuer }, pool) {
  if (!isCustodianUuid(challenge) || !isCustodianUuid(candidate) || typeof issuer !== 'string' ||
      !/^https:\/\/[a-z0-9]{8,40}\.supabase\.co\/auth\/v1$/.test(issuer) || typeof pool?.query !== 'function') {
    throw new TypeError('A fixed first-reviewer request and a dedicated database pool are required');
  }
  return Object.freeze([challenge, candidate, issuer]);
}

// Each call is one auto-committed statement on a dedicated SCRAM pool. The
// fixture requires SERIALIZABLE and checks the evidence deadline inside SQL.
async function committedReceipt(pool, sql, values) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { rows } = await pool.query(sql, values);
      return rows.length === 1 && isCustodianUuid(rows[0].receipt) ? rows[0].receipt : null;
    } catch (error) {
      if (error?.code !== '40001' || attempt > 0) return null;
    }
  }
  return null;
}

// Only the provider verifier's pool can issue evidence. Its caller supplies
// the token. The roster, candidate and request come from server configuration.
export function createFirstReviewerReceiptIssuer({ provider, securitySubject, operationsSubject, ceremony, pool }) {
  const binding = requestBinding(ceremony, pool);
  const verify = createCustodianEvidenceVerifier(provider, { securitySubject, operationsSubject, candidateSubject: binding[1] });
  return async token => {
    const evidence = await verify(token);
    if (!evidence || evidence.issuer !== binding[2]) return null;
    return committedReceipt(pool, ISSUE, [...binding, evidence.subject, evidence.duty, evidence.sessionDigest,
      evidence.factorType, new Date(evidence.verifiedAt * 1000), new Date(evidence.expiresAt * 1000)]);
  };
}

// The independently authenticated custodian connection determines the duty.
export function createFirstReviewerAttestation(ceremony, custodianPool) {
  const binding = requestBinding(ceremony, custodianPool);
  return async receipt => {
    if (!isCustodianUuid(receipt)) return null;
    const recorded = await committedReceipt(custodianPool, ATTEST, [...binding, receipt]);
    return recorded === receipt ? recorded : null;
  };
}
