import { isCustodianUuid } from './bdp-custodian-assurance.js';

// Each call is one auto-committed statement on a dedicated SCRAM pool. The
// fixture requires SERIALIZABLE and checks the evidence deadline inside SQL.
export async function committedReceipt(pool, sql, values) {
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
