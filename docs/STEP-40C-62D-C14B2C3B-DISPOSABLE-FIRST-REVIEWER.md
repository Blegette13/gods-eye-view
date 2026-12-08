# First enrollment reviewer approval in disposable PostgreSQL 17

**C14B2C3B, December 7, 2026.** The Linux proof ran against PostgreSQL 17.12. Two independently authenticated test custodians approved the same candidate, a separate executor installed one enrollment reviewer, and a recovery login revoked that reviewer. The 1,748 land tests and Vite production build passed. The preceding Windows checkpoint at `b0dc946` passed 29 focused checks, 1,745 land tests and a 12.37-second build. Windows Docker verification of this new proof is pending.

## Who can approve

The fixture installer binds a random challenge, candidate UUID, synthetic issuer and an expiry of at most 15 minutes. It also pins each test operator's role OID, login name, duty and subject in an immutable roster. The three SQL entry points take only the challenge, candidate and issuer. PostgreSQL supplies the authentication identity from the connection. [PostgreSQL 17 session information](https://www.postgresql.org/docs/17/functions-info.html#FUNCTIONS-INFO-SESSION)

| Actor | Allowed action |
| --- | --- |
| Security custodian | Record the security attestation for the bound candidate. |
| Operations custodian | Record the operations attestation for that same candidate and challenge. |
| Executor | Install the first enrollment reviewer after both attestations. |
| Recovery operator | Revoke the installed reviewer and append a recovery receipt. |

Each connection authenticates separately with SCRAM. At installation the database checks the ceremony clock, signer eligibility, both attestations and the empty application ledger inside a serializable transaction. The effective authority is `account_enrollment_review`. The unique installation receipt covers all candidates and stays recorded after revocation. Auditors can join the immutable receipts, witnesses and ceremony to recover the candidate, issuer, authenticated identities, duties, times and authority revisions.

## What the proof exercises

- A single signature, two signatures for different challenges, an expired pair, self-review, a disabled custodian and the earlier application service logins all fail to install a reviewer.
- A forced audit failure rolls back the authority insert. Two transactions for different, fully approved candidates hold concurrent snapshots. Exactly one commits.
- Recovery advances the winning reviewer's revision from 1 to 2 and changes its scope to `none`. A second installation stays blocked. The test verifies the privilege matrix before and after, and checks that account, session and county-grant counts are all zero.

The harness creates a fresh cluster in a private temporary directory. It generates all fixture passwords in memory, authenticates against its own loopback server and removes the cluster before reporting success. Windows uses the existing `postgres:17` Docker image with external networking disabled. A native Linux run starts the same fixture with PostgreSQL 17 binaries on `PATH`.

## Windows verification

Start Docker Desktop and use Window 2 from the existing checkout. Run each command in order.

```powershell
Set-Location -LiteralPath 'C:\Users\brand\gods-eye-view' -ErrorAction Stop
git pull --ff-only origin bdp-development
node --test src/bdp/ingestion/parcelFirstReviewerFixture.test.mjs
npm.cmd run test:land
node scripts/bdp/first-reviewer-bootstrap-disposable-smoke.mjs --disposable-only
```

Expect 3 focused checks, 1,748 land tests, and a final line beginning with `PASS C14B2C3B`. If Docker reports the image is missing, run `docker pull postgres:17` and repeat the last command. On Linux with the PostgreSQL 17 server and client installed, append `--native` to run the same SQL and assertions in a fresh local cluster.

## Production boundary

This fixture uses synthetic subjects and separate database credentials managed by a single test harness. Real deployment still needs independently managed human credentials, provider-verified custodian and candidate identities, MFA evidence, and an operational recovery process. The application consumes none of these fixture roles or credentials. The next integration step is checking the real provider identity and assurance evidence against the approved custodian roster before recording an attestation.
