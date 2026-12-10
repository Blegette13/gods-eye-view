# Custodian identity and MFA for the first reviewer

On December 7, 2026, two temporary Supabase users each completed a TOTP challenge and passed the Land OS custodian check for their assigned duties. A third user completed MFA and was denied because that user was the reviewer candidate. Removing a custodian's factor also caused the previously accepted token to be denied. This ran on Supabase Auth v2.199.0 and PostgreSQL 17.12 on loopback. The earlier reviewer transaction passed independently in Windows Docker at `72c07c4`.

## What the server checks

The server configuration supplies the hosted project, a publishable key, two distinct custodian subject IDs and a separate candidate ID. The operator supplies only the access token. The server derives the duty from the verified subject. The command prints the duty and verdict.

The Supabase SDK verifies the token. For asymmetric project keys it checks the signature against the project's public signing keys. For legacy symmetric keys it sends the token to the project's Auth server. The check always requires a live user response for the same token, checks the authenticated subject against the roster, and requires a currently verified factor of the same type. Each new check reads the current user again. [Supabase claim verification](https://supabase.com/docs/reference/javascript/auth-getclaims) and [current user verification](https://supabase.com/docs/reference/javascript/auth-getuser)

The Land OS policy requires the expected issuer and audience, an authenticated non-anonymous user, a valid session ID, an unexpired token, assurance level `aal2` and a timestamped second-factor method. Evidence expires at the earlier of token expiry and 15 minutes after the factor check. Refreshing a token does not restart the 15 minutes. App-authenticator codes, phone MFA and WebAuthn MFA are supported when both the signed method and enrolled factor type match. Recovery codes and methods without timestamps provide insufficient evidence for this operation. The provider integration exercise covers TOTP. The offline regression suite also covers the phone and WebAuthn method shapes. [Supabase MFA](https://supabase.com/docs/guides/auth/auth-mfa)

## Repeat the Windows checks

Use Window 2. This runs the custodian regressions, the existing identity checks and the browser module boundary without credentials.

```powershell
& {
    Set-Location -LiteralPath 'C:\Users\brand\gods-eye-view' -ErrorAction Stop
    if ((git branch --show-current) -ne 'bdp-development') { throw 'Expected bdp-development' }
    git pull --ff-only origin bdp-development
    if ($LASTEXITCODE -ne 0) { return }
    npm.cmd install --no-save --ignore-scripts --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { return }
    node --test src/bdp/ingestion/parcelCustodianAssurance.test.mjs src/bdp/ingestion/parcelSupabaseAuthUserVerifier.test.mjs src/browserModuleBoundary.test.mjs
}
```

At `e8769eb`, Windows PowerShell passed all 33 checks with zero failures and zero skips. The Linux run passed those 33 checks, all 1,761 land tests, and the Vite production build. Later revisions add receipt tests to the same files.

## Repeat the isolated provider exercise

On Linux, use PostgreSQL 17 server and client executables on `PATH` and the Auth executable and migrations directory from the same Supabase Auth release. Run from the repository root as a regular user. [Supabase Auth v2.199.0 release](https://github.com/supabase/auth/releases/tag/v2.199.0)

```sh
node scripts/bdp/custodian-assurance-provider-smoke.mjs --disposable-only /absolute/path/to/auth /absolute/path/to/migrations
```

The harness creates a temporary cluster and a schema owned by a dedicated Auth login. It starts GoTrue on loopback, checks its randomly generated issuer, signs up three temporary test subjects, and completes a separate authenticator challenge for each. The verifier's two allowed provider reads go to that local process. The harness stops both services and removes the cluster before reporting success.

## Read-only check for a designated development custodian

For a hosted check, configure the approved project URL and publishable key in `LDOS_SUPABASE_DEV_URL` and `LDOS_SUPABASE_DEV_PUBLISHABLE_KEY`. Set the independently approved user IDs in `LDOS_BOOTSTRAP_SECURITY_SUBJECT`, `LDOS_BOOTSTRAP_OPERATIONS_SUBJECT` and `LDOS_BOOTSTRAP_CANDIDATE_SUBJECT`. Each custodian uses their own development sign-in and a fresh MFA verification. From the repository directory, pipe that person's access token through a masked prompt.

```powershell
& {
    $credential = Read-Host 'Development access token after MFA' -AsSecureString
    try {
        ([System.Net.NetworkCredential]::new('', $credential)).Password |
            node scripts/bdp/custodian-assurance-check.mjs --dev-only --stdin-token
    } finally {
        $credential.Dispose()
    }
}
```

The provider smoke used test accounts controlled by one harness. Organizational custody and a hosted run with designated people still need independent confirmation. This command is read-only. The [disposable receipt integration](STEP-40C-62D-C14B2C3D-REQUEST-BOUND-CUSTODIAN-APPROVALS.md) binds the provider evidence to a database challenge and consumes it once when recording the approval.
