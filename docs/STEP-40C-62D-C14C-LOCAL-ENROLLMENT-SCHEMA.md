# Local enrollment schema review

On December 9, 2026, the operator reported **PASS C14-C enrollment schema** for the installer from `bf70bff`. It installed five empty enrollment tables in the Windows `ldos_auth_dev` database and verified the gateway and reader permissions. The operator had already restored the database and roles in an independent PostgreSQL 17 instance. [Windows recovery result](STEP-40C-62D-C14C-LOCAL-RECOVERY.md)

## Exact scope

| New table in `ldos_app_auth` | Purpose |
| --- | --- |
| `enrollment_reviewer_authorities` | Reviewer status, scope and revision |
| `enrollment_invitations` | Recipient, issuer, invitation digest and expiry |
| `enrollment_requests` | An invitation's enrollment request and state |
| `enrollment_approvals` | A purpose-specific review decision and its consumption |
| `enrollment_audit_events` | Append-only history of review and account transitions |

The first schema version includes the two invoker functions `guard_enrollment_revision()` and `guard_enrollment_audit()` and ten triggers. All five tables start empty. The table, function and trigger definitions come from the previously tested C14B1 source, Git blob `5f10c530c7c5e801e7ad0d9733fcb48a2abcf5f8`. The renderer combines those definitions with the persistent target's installed-gateway check and revokes public privileges on the five new tables and both new functions. [Object definitions](../server/standalone/sql/landOsEnrollmentReviewDisposable.sql) · [Transaction and permission checks](../scripts/bdp/app-auth-local-enrollment-schema.sql) · [Installer](../scripts/bdp/app-auth-local-enrollment-schema.mjs)

To read the exact SQL offline, run `node scripts/bdp/app-auth-local-enrollment-schema.mjs --plan-only`. The rendered UTF-8 SQL with LF endings has SHA-256 `1452abbab5de6c05995cd2e287e986ee332183086626a6fe02e0f76fcaa7d1d0`.

The installer requires the existing local Docker Desktop container, its Compose labels, the development volume and port `127.0.0.1:54338`. It runs the 19 reader checks through the gateway role before and after installation. A single transaction checks the empty primary ledger under a lock, creates the objects, verifies that the tables are empty and rejects unexpected grants before commit.

## Pilot approvals and writer credentials

The operator indicated that two people could approve a future pilot reviewer with independently controlled accounts and authenticators. Live enrollment is on hold while the pilot has no participants. Installing a reviewer later requires each person's approval for the same candidate and request. [First-reviewer approval workflow](STEP-40C-62D-C14B2C3D-REQUEST-BOUND-CUSTODIAN-APPROVALS.md)

Before enabling real enrollment, incorporate the pilot's later sponsor and activation definitions. They bind invitations to the sponsor's current designation, identify the sponsor on the request audit and record a separate activation receipt. The owner or a designated sponsor can invite. A different person reviews the applicant. The activation action requires fresh MFA. [Sponsor changes](../server/standalone/sql/landOsPilotInvitationSponsorsDisposable.sql) · [Activation changes](../server/standalone/sql/landOsPilotActivationDisposable.sql)

For that later change, provision distinct protected credentials for the provider verifier, the reviewer connection and the enrollment executor. The executor calls the reviewed function under a `NOLOGIN` writer owner. Keep custody of each human approval separate. Rotation includes pausing the affected service, replacing its credential in the protected store and database, closing old sessions and testing a new connection under the restricted role before resuming. A recovery from the password-free role backup requires independently recovered or reset credentials. [Suspended enrollment and role grants](../server/standalone/sql/landOsSuspendedEnrollmentDisposable.sql)

## Verification and rollback

On an independent Linux PostgreSQL 17.12 instance, the rehearsal restored a synthetic C12 database and its installed roles, then ran the rendered transaction. All eight ledger and enrollment tables were empty following installation. PostgreSQL reported invoker privileges on both new functions and ten enabled enrollment triggers. The role definitions matched and all 19 gateway/reader checks passed. An unexpected default grant rolled back every new object. A populated ledger refused installation. A repeat installation left the five tables intact. All 1,825 land tests and the Vite build passed.

Before commit, an error rolls back the transaction. After a lost connection, inspect the five catalog entries and the gateway permissions to determine whether the commit reached PostgreSQL. For reversal of an unused installation, obtain separate operator approval, lock the five tables together, check that each is empty, then remove exactly those tables and the two functions using `RESTRICT` in one transaction. The disposable rehearsal verified that this restored the baseline and that a dependent view blocked reversal. If the tables have acquired data or dependencies, retain them and use the verified recovery copy in a separate instance for comparison.

## Windows installation command of record

The operator ran the opt-in installer with Docker Desktop running. The installation is complete on this database.

```powershell
& {
    Set-Location -LiteralPath 'C:\Users\brand\gods-eye-view' -ErrorAction Stop
    if ((git branch --show-current) -ne 'bdp-development') { throw 'Expected bdp-development' }
    git pull --ff-only origin bdp-development
    if ($LASTEXITCODE -ne 0) { return }
    node scripts/bdp/app-auth-local-enrollment-schema.mjs --apply-local-auth-only
}
```

The operator reported `PASS C14-C enrollment schema: five empty tables installed in local auth-dev. Gateway and reader permissions verified.`
