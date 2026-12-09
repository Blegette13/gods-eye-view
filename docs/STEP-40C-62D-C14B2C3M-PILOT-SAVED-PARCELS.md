# Personal Bexar parcel shortlist

A signed-in pilot member with Bexar County access can save a parcel and return to it after signing out and back in.

1. Under **Find a parcel**, choose **Bexar public parcel records**. Search by BCAD property ID or street address, or choose **Try San Antonio City Hall**.
2. Select **Save to shortlist** on the result. Saving City Hall twice leaves one entry for property ID `109766`.
3. After signing in again, select **Open latest record** under **My parcel shortlist**. The workspace looks up the saved ID in the published source and brings the returned parcel into view. You can read its address and the lookup time. If the record has disappeared or the lookup fails, the workspace brings the status message into view. Moving focus to another control while waiting keeps it there.
4. Select **Remove** to take the ID off your list. A removal affects only the signed-in member’s list.

The shortlist stores each BCAD property ID against the member’s provider issuer and account ID. The street address is read when the record is opened. The list shows up to 20 IDs per page in numerical order. Every list, save and removal checks the active session, the member’s current Bexar assignment and the local source release. Saving also requires an exact match from the public source and a database check that the assignment and source release still match the lookup.

## Windows verification

With Docker Desktop running, paste this block into PowerShell Window 2.

```powershell
& {
    Set-Location -LiteralPath 'C:\Users\brand\gods-eye-view' -ErrorAction Stop
    if ((git branch --show-current) -ne 'bdp-development') { throw 'Expected bdp-development' }
    git pull --ff-only origin bdp-development
    if ($LASTEXITCODE -ne 0) { return }
    node scripts/bdp/first-reviewer-provider-receipt-smoke.mjs --disposable-only --pilot-saved-parcels
}
```

Windows retrieves the public San Antonio City Hall example, then uses those replies with temporary accounts and PostgreSQL 17. Saved IDs survive sign-out within this database. Each run starts with a new disposable database. The check covers duplicate saves, a fresh sign-in and lookup, account separation, pagination, removal, source withdrawal and loss of county access. A successful run ends with **PASS C14B2C3M**.

On December 9, 2026, the operator reported **PASS C14B2C3M** on Windows at `f717b50`. The member saved one Bexar parcel, signed out, signed back in and reopened it. Another account’s shortlist stayed private. Withdrawing the source and removing the member’s Bexar access each blocked access.
