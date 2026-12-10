# First reviewer approves a suspended application account

The isolated PostgreSQL 17 and Supabase Auth exercise continues from the two-person approval of the first reviewer. A separate applicant redeems an invitation. The reviewer completes another challenge using their enrolled authenticator. A dedicated writer creates one suspended application account at revision 1. The resulting application session and county-grant counts are both zero.

## Running the exercise on Windows

With Docker Desktop running, paste this block into PowerShell Window 2 from any directory. The existing C3D checkout already has the required dependencies. The exercise waits for fresh 30-second authenticator codes and cleans up the temporary database and identities after the checks.

```powershell
& {
    Set-Location -LiteralPath 'C:\Users\brand\gods-eye-view' -ErrorAction Stop
    if ((git branch --show-current) -ne 'bdp-development') { throw 'Expected bdp-development' }
    git pull --ff-only origin bdp-development
    if ($LASTEXITCODE -ne 0) { return }
    node scripts/bdp/first-reviewer-provider-receipt-smoke.mjs --disposable-only --enroll-suspended
}
```

The last line begins with `PASS C14B2C3E`. For an isolated Linux installation with PostgreSQL 17 binaries on PATH, place `--native /absolute/path/to/auth /absolute/path/to/migrations` immediately before `--enroll-suspended`.

## What each party does

| Party | Action and evidence |
| --- | --- |
| Invitation sponsor | The fixture seeds a separate test sponsor and an invitation for the intended applicant. The invitation stores the digest of a random single-use secret. Production invitation issuance and sponsor selection are still open. |
| Applicant | Presents the invitation secret and a provider token. A live lookup confirms the subject at the configured issuer. A single transaction redeems the matching invitation, creates a pending request and records its sponsor in the request audit. |
| Provider verifier | Verifies the installed reviewer's signed MFA session and current provider identity. PostgreSQL requires an MFA event after the request opened and ties it to the request, reviewer revision, hashed session ID and expiry. An exact retry can recover the receipt handle. |
| Reviewer | Uses a separately authenticated database connection to confirm the receipt for this applicant. The database checks the original installation and current authority, creates a one-use suspended-enrollment approval and records the review together. |
| Account writer | Rechecks the approval, reviewer and deadline, then consumes the approval, updates the request and creates the suspended account and audit event in one transaction. Its role can insert only the subject into the account table. |

The role credentials and identities exist only inside the fixture. In deployment, independent control of the provider, reviewer and writer credentials requires an operational design. The application service uses individual auto-committed statements on dedicated connections. The test also holds a transaction open to check expiry with the initially deferred audit trigger.

## What the exercise checks

- A different applicant or incorrect invitation secret cannot redeem the invitation. A later replay creates no second request.
- Password-only sign-in, a custodian acting as a reviewer, MFA predating the request, applicant self-review and an invitation issuer approving their own invitation all fail.
- A receipt belongs to a specific request. The same MFA event cannot authorize a second request. A review held past its shortened deadline rolls back.
- A forced audit failure rolls back approval consumption and account creation. Two concurrent writers then attempt the same enrollment. Exactly one commits, with one account and one enrollment audit event.
- Revoking the reviewer after a second approval was issued prevents the writer from enrolling that applicant. The existing suspended account and its audit event remain available to verify the result.

Windows PowerShell and Docker passed this exercise on December 7, 2026 at `368bf0a`. The screenshot confirms one suspended enrollment, audit rollback, reviewer revocation, and zero application sessions and county grants.

The owner chose direct invitations plus explicitly designated team sponsors for the pilot. The [pilot invitation exercise](STEP-40C-62D-C14B2C3F-PILOT-INVITATIONS.md) implements that choice in a fresh disposable database.
