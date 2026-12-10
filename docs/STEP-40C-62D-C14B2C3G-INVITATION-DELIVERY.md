# Pilot invitations by email and in the app

A pilot owner or a designated sponsor can invite a known Supabase account. The invitation appears in that person's inbox as soon as the database commits. An email to the account's confirmed address points to the same inbox. The applicant signs in, selects **Request review**, and sees **Application submitted**. A separate reviewer must approve the request before the enrollment writer can create a suspended account.

## What each channel contains

| Channel | What the applicant receives |
| --- | --- |
| Email | A short notification and the team's fixed `/pilot/invitations` address. The link can be opened on another device. Authorization comes from signing in with the invited account. |
| In-app inbox | The signed-in applicant's pending invitations, their deadlines, and submitted applications. The 20-minute invitation window begins at issuance. Removing a sponsor withdraws unused invitations from that designation. |
| Acquisition board | In a pilot build with the inbox mounted at the same origin, **Pilot invitations** opens the inbox in a new tab so the current map selection and acquisition board stay open. Enable the navigation link with `VITE_LDOS_PILOT_INVITATIONS=true` when building that workspace. The ordinary map build leaves it disabled. |

## Delivery and recovery

Issuance commits the invitation, sponsor audit, inbox entry and mail queue entry together. The issuer supplies a stable invitation ID when retrying an operation. Versioned, 32-byte server-held keys bind the existing one-use verifier to that invitation, recipient and project. PostgreSQL stores the verifier digest and key version. Retain prior keys through the lifetime of their pending invitations. The applicant can still see a submitted application and repeat its confirmation after that key is retired.

The mail worker claims a notification through a dedicated database function. A lease expires if the worker stops. Before sending, the worker looks up the confirmed address by provider subject and checks that the invitation is still available. A separate function records the relay acknowledgment. The recipient signs in directly with Auth and the inbox server verifies the resulting identity for each list or submission request. Opening an email or viewing the inbox leaves the invitation pending until the applicant acts.

Delivery uses a Resend-compatible transport. A retry uses the same relay idempotency key, including when a worker restarts after an uncertain delivery. A successful acknowledgment records the relay's acceptance. Delivery to a particular external mailbox is a separate event. [Resend idempotency keys](https://resend.com/docs/dashboard/emails/idempotency-keys)

## Windows verification

With Docker Desktop running, paste the block into PowerShell Window 2. The disposable test creates temporary accounts, signs in with Supabase Auth, uses PostgreSQL 17 and captures the email on loopback.

```powershell
& {
    Set-Location -LiteralPath 'C:\Users\brand\gods-eye-view' -ErrorAction Stop
    if ((git branch --show-current) -ne 'bdp-development') { throw 'Expected bdp-development' }
    git pull --ff-only origin bdp-development
    if ($LASTEXITCODE -ne 0) { return }
    node scripts/bdp/first-reviewer-provider-receipt-smoke.mjs --disposable-only --invitation-delivery
}
```

The last line begins with `PASS C14B2C3G`. The exercise checks a lost email acknowledgment, abandoned worker lease, key rotation during issuance, database rollback, inbox pagination and concurrent submission. One independent approval creates one suspended account. Application sessions and county grants both end at zero. The Windows fixture uses HTTP to check the same inbox as the browser, including the password sign-in and its cross-origin preflight.

The Linux integration also exercised a Chromium browser at a 390-pixel viewport. It signed in, requested review, saw the submitted application and signed out. A separate browser check opened the inbox from the pilot-enabled acquisition board and confirmed the board stayed open. To run the applicant browser check in a native isolated fixture, set `LDOS_FIXTURE_CHROMIUM` to the absolute path of a local Chromium executable and pass `--native /absolute/path/to/auth /absolute/path/to/migrations` before `--invitation-delivery`.

## Live pilot setup still required

The current web server is loopback-only. The exercise supplies a synthetic owner, a disposable Auth directory and a capture mailbox. A live pilot needs its verified owner and account directory, a verified sending domain and mail credential, server-held invitation keys, a hosted inbox and worker, and an approved persistent database setup. The production build switch only exposes workspace navigation.

Windows PowerShell and Docker passed C14B2C3G at `477c90d`. The operator reported one captured email after retry and one signed-in submission that led to independently reviewed suspended enrollment.
