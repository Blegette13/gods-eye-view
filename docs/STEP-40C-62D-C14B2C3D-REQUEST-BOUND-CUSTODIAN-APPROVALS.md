# One-time custodian approvals for the first reviewer

Two designated custodians each completed a Supabase Authenticator challenge and approved the same reviewer request in an isolated PostgreSQL 17 database. When two connections tried to record the same receipt concurrently, exactly one committed. An expired pair of receipts rolled back the reviewer installation and its audit record. Recovery revoked the reviewer installed by the successful run.

## How a request is approved

1. The fixture installer pins the project issuer and each custodian's provider subject to the corresponding database login. A database-generated challenge identifies one candidate in that project.
2. The custodian completes MFA after the request opens. The server checks the signed session, verified subject, duty and current factor. The provider reports whole seconds, so the first full second after opening is eligible.
3. A dedicated verifier login records a receipt. It is tied to the immutable request and operator, a project-specific hash of the session ID, the factor type, and the MFA timestamp. Its deadline is the earliest of the token expiry, the 15-minute MFA window and the request expiry. A retry of the same proof can recover the original handle. The same session and MFA event cannot issue a receipt for another request.
4. Each custodian confirms the receipt on their separately authenticated database connection. A unique, append-only attestation consumes it. A transaction rollback leaves the receipt available. A committed attestation consumes it once. The executor needs both duties and current receipts to install the first reviewer.

The database stores the pseudonymous roster, session hash and audit times. Tokens, passwords and authenticator codes stay out of the approval ledger. The issuing service checks the provider when it creates a receipt. PostgreSQL checks its binding and deadline at confirmation and installation. The original three-argument fixture attestation is removed when this integration is installed.

## Windows verification

Start Docker Desktop and run this block in PowerShell Window 2. The first run downloads the pinned PostgreSQL, Node and Supabase Auth images as needed. The test container runs with external networking disabled. All three accounts, their authenticators and the database live inside the disposable exercise.

```powershell
& {
    Set-Location -LiteralPath 'C:\Users\brand\gods-eye-view' -ErrorAction Stop
    if ((git branch --show-current) -ne 'bdp-development') { throw 'Expected bdp-development' }
    git pull --ff-only origin bdp-development
    if ($LASTEXITCODE -ne 0) { return }
    npm.cmd install --no-save --ignore-scripts --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { return }
    node scripts/bdp/first-reviewer-provider-receipt-smoke.mjs --disposable-only
}
```

Expect a final line beginning with `PASS C14B2C3D`. Linux can run the same exercise directly with PostgreSQL 17 on `PATH` by appending `--native /absolute/path/to/auth /absolute/path/to/migrations`. The tested native versions were Supabase Auth v2.199.0 and PostgreSQL 17.12.

## Scope of the result

The exercise provisions an isolated Auth service and a separate application database. It tests two actual TOTP verifications, candidate exclusion, wrong request and duty, replay, concurrent recording, rollback, expiry during installation, and recovery. The deadline test uses a deliberately short receipt lifetime. The final application account, application session and county-grant counts are zero. A test harness controls the fixture identities. Operating this workflow with real people still requires a designated candidate, independently controlled custodians and an approved deployment.

On December 7, 2026, Windows PowerShell and Docker completed the exercise at `27193ed`. The operator's screenshot shows the PASS for both request-bound MFA approvals, concurrent replay, rollback, expiry and revocation.
