# Pilot county access

The pilot owner and the people the owner designates as county-access managers can assign or remove a member’s county access. Only the owner can appoint or remove managers. Invitation sponsorship and enrollment review each have their own authority. New members start with zero assignments.

## Using the pilot screens

1. Open **County manager sign-in** from the invitation inbox, or open `/pilot/county-access` on the disposable pilot host. Sign in with your provider account and verify your authenticator.
2. As the owner, enter the person’s user ID from the pilot identity provider under **County-access managers**. Check their designation, then select **Designate manager** or **Remove manager**.
3. As the owner or a designated manager, enter the member’s application reference under **Member counties**. The member can find this reference in their workspace. The screen lists Bexar, Dallas, Harris, Hays, Travis and Williamson. Select **Assign** or **Remove access** for one county.
4. The member selects **Refresh status** in their workspace to see the county names and five-digit codes. Returning to the tab also refreshes the assignments. Removing a manager ends their ability to make further changes. Earlier assignments stay on the member’s account until an authorized operator removes them.

An account must have a current activation to receive a county. Operators can remove an existing assignment from a suspended account. Assignment records control membership in a county’s workspace scope. Showing parcel geometry still requires a separately approved data source and release policy.

## What the disposable check verifies

The fixture starts its own PostgreSQL 17 database, Supabase Auth service and temporary users. It exercises real authenticator sign-ins, an owner designation, named county assignments, revocation, a lost-response retry and competing updates. It checks that an invitation sponsor needs a separate county designation, a manager cannot designate other managers and an assignment cannot transfer to a different member. An audit failure or a change that expires before commit rolls back the write. Removed assignments retain their prior revisions and the exercise finishes with zero allowed counties.

The access service verifies the current identity and recent MFA for each request. PostgreSQL verifies the operator’s current role and the target revision in the transaction that writes the change and its audit event. Each retry uses the original operation ID. A stale screen must reread the target before applying a different change. Only the private pilot host mounts the screens and endpoints.

## Windows verification

With Docker Desktop running, use PowerShell Window 2.

```powershell
& {
    Set-Location -LiteralPath 'C:\Users\brand\gods-eye-view' -ErrorAction Stop
    if ((git branch --show-current) -ne 'bdp-development') { throw 'Expected bdp-development' }
    git pull --ff-only origin bdp-development
    if ($LASTEXITCODE -ne 0) { return }
    node scripts/bdp/first-reviewer-provider-receipt-smoke.mjs --disposable-only --pilot-county-access
}
```

The final line starts with `PASS C14B2C3J`. A native run can also set `LDOS_FIXTURE_CHROMIUM` to a Chromium executable to exercise the owner, manager and member screens in separate browser contexts.

The Linux proof passed with the pinned PostgreSQL and Auth binaries. Chromium verified designation, assignment, recovery of a lost response, member refresh and manager removal. All 1,799 land tests passed and Vite completed the production build.

The Windows Docker check passed at `f92c33a` with zero allowed counties at the end. [Search parcels in an assigned county](STEP-40C-62D-C14B2C3K-PILOT-PARCEL-SEARCH.md)
