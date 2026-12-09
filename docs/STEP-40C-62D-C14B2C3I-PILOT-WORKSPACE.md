# Pilot member sign-in

The pilot owner requires members to enroll an authenticator with their identity provider before signing in to the workspace. An activated member can select **Open pilot workspace** from their invitation inbox or go directly to `/pilot/workspace`. The inbox carries the existing sign-in into the authenticator prompt. A returning member can refresh the page or open another tab during the same application session.

The six-digit code must come from one of the member’s verified authenticator apps. A member with no verified app sees instructions to complete setup with the identity provider and return. Account activation, invitation sponsorship and enrollment review confer no workspace session on their own.

## What the member can see

The signed-in page shows the member’s application reference, the session expiry and the count of county assignments on their account. **No counties assigned** comes from a successful database read. An unavailable read hides these details and offers a retry. County assignments and permission to release parcel data are separate decisions.

## How the session works

- The server checks the current provider identity, the committed activation, and the account’s current revision. It offers only verified TOTP factors from the provider’s current user record. It challenges and verifies the chosen factor at the pinned provider endpoint.
- The browser receives a host-only, Secure, HttpOnly, SameSite=Strict application cookie. The database stores its keyed digest. Each provider sign-in can create one workspace session. Repeating a successful confirmation after a lost reply recovers the same session. The server records sign-in and sign-out with the session change in the same transaction.
- The pilot uses the existing 15-minute MFA freshness limit. The provider token’s earlier expiry also bounds the session. Refreshing the page does not extend it.
- Every workspace read rechecks the selected authenticator with the provider and verifies the private session, account revision and original activation on the database primary. Signing out marks the session revoked. Removing the authenticator or suspending the account blocks the next read. Restoring an account’s active flag alone cannot revive an old session.
- The disposable service keeps its short-lived provider access token in process memory for those checks. A service restart requires a fresh sign-in. The browser keeps its initial password sign-in token in memory only. The workspace never persists provider credentials, authenticator codes or refresh tokens to the database or browser storage.

## Windows verification

Run the following in PowerShell with Docker Desktop running. Allow several minutes for the fixture to enroll its temporary devices at the identity provider and wait for successive one-time codes.

```powershell
& {
    Set-Location -LiteralPath 'C:\Users\brand\gods-eye-view' -ErrorAction Stop
    if ((git branch --show-current) -ne 'bdp-development') { throw 'Expected bdp-development' }
    git pull --ff-only origin bdp-development
    if ($LASTEXITCODE -ne 0) { return }
    node scripts/bdp/first-reviewer-provider-receipt-smoke.mjs --disposable-only --pilot-workspace
}
```

The pass line starts with `PASS C14B2C3I`. The exercise checks a member with no verified device, a suspended applicant, a successful member sign-in, concurrent confirmations, an audit failure, expiry before commit, sign-out, factor removal and an account revision change. It finishes with zero active application sessions and zero county grants. An optional native Chromium run also exercises the member screens, refresh and sign-out across two tabs.

This step runs on isolated PostgreSQL and Supabase Auth with temporary accounts. A hosted pilot still needs a persistent session service, server-held keys, HTTPS configuration and operational account provisioning.

Windows verification passed at `d88c2cc`. The next step adds named assignments and owner-designated county-access managers. [Pilot county access](STEP-40C-62D-C14B2C3J-PILOT-COUNTY-ACCESS.md)
