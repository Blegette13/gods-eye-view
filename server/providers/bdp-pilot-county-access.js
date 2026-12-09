import { createCountyAccessActorVerifier, isCustodianUuid } from './bdp-custodian-assurance.js';

const inspectSql = 'SELECT ldos_county.inspect($1,$2,$3,$4) AS result';
const changeSql = 'SELECT ldos_county.change($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS revision';
const errors = new Map([
  ['42501', 403],
  ['LD404', 404],
  ['LD409', 409],
]);

export function createPilotCountyAccess({ provider, pool }) {
  const verify = createCountyAccessActorVerifier(provider);
  async function query(sql, values) {
    for (let attempt = 0; ; attempt++) {
      try {
        const { rows } = await pool.query(sql, values);
        return rows.length === 1 ? { status: 200, row: rows[0] } : { status: 503 };
      } catch (error) {
        // A concurrent first insert can conflict on the action ID or the target.
        // Read the committed receipt and revisions in a new transaction.
        if (attempt < 2 && ['40001', '40P01', '23505'].includes(error.code)) continue;
        return { status: errors.get(error.code) ?? 503 };
      }
    }
  }
  return Object.freeze({
    async inspect(token, scope, target = null) {
      if (
        !['role', 'member', 'manager'].includes(scope) ||
        (scope === 'role' ? target !== null : !isCustodianUuid(target))
      )
        return { status: 400 };
      const proof = await verify(token);
      if (!proof) return { status: 403 };
      const result = await query(inspectSql, [proof.subject, proof.issuer, scope, target]);
      if (result.status !== 200) return { status: result.status };
      if (Date.now() >= proof.expiresAt * 1000) return { status: 403 };
      return {
        status: 200,
        data:
          scope === 'role'
            ? {
                ...result.row.result,
                expiresAt: new Date(proof.expiresAt * 1000).toISOString(),
              }
            : result.row.result,
      };
    },
    async change(token, command, target, fips, revision, id) {
      const countyAction = command === 'assign' || command === 'revoke';
      if (
        (!countyAction && !['designate', 'remove'].includes(command)) ||
        (countyAction ? typeof fips !== 'string' || !/^48[0-9]{3}$/.test(fips) : fips !== null) ||
        !isCustodianUuid(target) ||
        !isCustodianUuid(id) ||
        typeof revision !== 'string' ||
        !/^(0|[1-9][0-9]{0,18})$/.test(revision) ||
        BigInt(revision) > 9223372036854775807n
      )
        return { status: 400 };
      const proof = await verify(token);
      if (!proof) return { status: 403 };
      const result = await query(changeSql, [
        proof.subject,
        proof.issuer,
        id,
        command,
        target,
        fips,
        revision,
        proof.sessionDigest,
        new Date(proof.verifiedAt * 1000),
        new Date(proof.expiresAt * 1000),
      ]);
      return result.status === 200
        ? { status: 200, data: { actionId: id, revision: result.row.revision } }
        : { status: result.status };
    },
  });
}
