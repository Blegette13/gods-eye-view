# Pilot invitations from the owner and designated team sponsors

The owner can issue invitations and explicitly designate or remove a team sponsor. A sponsor can invite a known provider account to apply. Each applicant needs a different reviewer from both the applicant and the person who issued that invitation. Sponsorship grants invitation authority only.

This checkpoint implements one pilot team in an isolated PostgreSQL 17 and Supabase Auth environment. The installer binds a temporary provider subject as owner. A real pilot still needs an independently verified owner identity, provisioned service credentials and a delivery channel for invitation secrets.

## Windows verification

With Docker Desktop running, paste this block into PowerShell Window 2. It uses the dependencies already installed for suspended enrollment. The exercise waits for successive authenticator codes and can take about two minutes.

```powershell
& {
    Set-Location -LiteralPath 'C:\Users\brand\gods-eye-view' -ErrorAction Stop
    if ((git branch --show-current) -ne 'bdp-development') { throw 'Expected bdp-development' }
    git pull --ff-only origin bdp-development
    if ($LASTEXITCODE -ne 0) { return }
    node scripts/bdp/first-reviewer-provider-receipt-smoke.mjs --disposable-only --pilot-invitations
}
```

The final line begins with `PASS C14B2C3F`. The test signs in temporary users, verifies actual authenticator challenges, issues and redeems invitations, and finishes with one suspended account, zero application sessions and zero county grants. The test database and temporary identities are discarded. An isolated Linux installation can supply `--native /absolute/path/to/auth /absolute/path/to/migrations` before `--pilot-invitations`.

## Issuing and removing invitations

| Action | Behavior |
| --- | --- |
| Designate a sponsor | Recent verified MFA establishes the owner's provider identity. The management connection applies the designation and writes the audit event in one transaction. An ordinary teammate or sponsor cannot appoint another sponsor. |
| Issue an invitation | The verifier binds the sender, applicant, project, sponsor revision and secret digest to one action. A separate issuing connection checks the current designation and commits the invitation with its audit event. Only a successful issue returns the one-time secret. |
| Retry issuance | The server retains a prepared invitation during delivery. Repeating the same operation can recover the same pending invitation while its authorization is valid. The database stores the digest of the 32-byte secret. The prepared secret stays in memory. |
| Redeem an invitation | The invited subject authenticates and presents the code within 20 minutes. The database checks the original sponsor designation under a row lock and records the sponsor on the request audit. Subsequent review and enrollment events identify the independent reviewer. |
| Remove or reappoint a sponsor | Removal immediately blocks new issuance and redemption of unused invitations from that designation. Reappointment creates a new revision. A previously redeemed application continues to independent review. |

The proof checks repeated issuance, a delayed management action, an invitation prepared under a prior designation, a redemption transaction opened before removal, and an audit failure at commit. The owner and a designated sponsor each issue an invitation that a real test applicant redeems. The exercise also gives the reviewer an explicit sponsor designation to verify that the same person cannot approve their own invitation. All delivery takes place inside the test.

Windows PowerShell and Docker passed this exercise on December 7, 2026 at `59f5788`. The operator's screenshot confirms issuance by the owner and designated sponsors, removal invalidating unused invitations, and independent review enrolling one suspended account.
