# Separate pilot account activation

The pilot owner allows the reviewer who approved enrollment to activate the same account. The reviewer opens the previously approved application and completes a new MFA check. The applicant and invitation issuer cannot activate that account. Enrollment creates a suspended account, and activation is a separate recorded decision.

## What the applicant and reviewer see

The applicant's invitation inbox displays the application reference, review progress, **Awaiting activation** after suspended enrollment, and **Pilot account active** after activation commits. The active label requires the current account revision and an activation audit entry for the same application. Unavailable or inconsistent records show **Status unavailable**.

The reviewer's local pilot page is `/pilot/activation`. The reviewer signs in, enters the reference from the enrollment review, selects **Begin activation**, and confirms the displayed reference with a fresh authenticator code. If the confirmation reply is interrupted, **Check activation again** retrieves the outcome using the same action. The browser keeps its sign-in token in memory. The HTTP service also accepts the verifier's supported MFA methods. The browser form uses an enrolled authenticator app.

## How activation commits

- The restricted provider verifies the signed-in reviewer's identity. PostgreSQL checks the current reviewer designation, issuer, independent parties, completed enrollment, matching audit record, suspended account and current revision before it opens an activation.
- Each activation is valid for five minutes from opening. Provider timestamps must show an MFA event after the activation was opened. The existing enrollment verifier and the database share a one-use record of the session and factor timestamp across both decisions.
- A dedicated review connection records the activation approval. A separate activation writer consumes it, changes the suspended account to active, advances the application and appends the audit event in one transaction. The writer checks the deadline and current authority again at commit. The enrollment writer retains its original account privileges.
- An expired invitation that the applicant had already redeemed does not strand a completed enrollment. A new activation has its own time limit. An expired activation attempt can be restarted with fresh MFA. The database allows one consumed activation approval per application.
- A retry of the successful action reads the committed result for its authorized reviewer. Activation creates zero application sessions and zero county grants. Signing in to the identity provider is a separate operation.

## Windows verification

With Docker Desktop running, paste the following into PowerShell Window 2. The isolated fixture waits for an invitation to expire and uses successive authenticator codes. Allow several minutes.

```powershell
& {
    Set-Location -LiteralPath 'C:\Users\brand\gods-eye-view' -ErrorAction Stop
    if ((git branch --show-current) -ne 'bdp-development') { throw 'Expected bdp-development' }
    git pull --ff-only origin bdp-development
    if ($LASTEXITCODE -ne 0) { return }
    node scripts/bdp/first-reviewer-provider-receipt-smoke.mjs --disposable-only --pilot-activation
}
```

The result starts with `PASS C14B2C3H`. One temporary applicant becomes active at revision 2. A second applicant stays suspended at revision 1 after the reviewer loses authority. The proof also checks rollback after an audit failure, an approval that expires before commit, activation after the original invitation expires, and repeated confirmations. A native Linux fixture can additionally drive both the applicant and reviewer forms by setting `LDOS_FIXTURE_CHROMIUM` to an absolute Chromium executable path and supplying the Auth binary and migrations with `--native`.

The pages, roles, accounts and delivery services in this exercise use an isolated development environment. A live rollout still needs the hosted inbox, verified sender, persistent database setup, separate service credentials and operational reviewer setup.

Windows PowerShell and Docker passed at `082b35a`. The reviewer activated one applicant with fresh MFA. Revocation prevented activation of the second applicant. The database contained zero application sessions and zero county grants.
