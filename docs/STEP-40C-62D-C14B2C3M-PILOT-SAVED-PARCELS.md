# Personal Bexar shortlist and acquisition board

A signed-in pilot member with Bexar County access can save a parcel and return to it after signing out and back in.

1. Under **Find a parcel**, choose **Bexar public parcel records**. Search by BCAD property ID or street address, or choose **Try San Antonio City Hall**.
2. Select **Save to shortlist** on the result. Under **My acquisition board**, the parcel starts in **Identified**. Change its stage to **Screening**. Saving City Hall again preserves its stage and leaves one entry for property ID `109766`.
3. Sign out and sign back in. Filter **Show parcels in** to **Screening**. Select **Open latest record** to look up the saved ID in the published source. The workspace brings the result or lookup message into view. You can read the address and lookup time.
4. Select **Remove** to take the ID off your list. A removal affects only the signed-in member’s list.

The shortlist stores each BCAD property ID against the member’s provider issuer and account ID. The street address is read when the record is opened. The list shows up to 20 IDs per page in numerical order. Every list, save and removal checks the active session, the member’s current Bexar assignment and the local source release. Saving also requires an exact match from the public source and a database check that the assignment and source release still match the lookup.

The signed-in board supports the same six stages as the map preview. The stage filter applies to the entire private board before pagination. Existing saved IDs enter **Identified** on upgrade. An edit from an older tab cannot replace a newer, different stage. Removing a parcel and saving it again starts a fresh entry.

On a pilot-enabled map, choose **Acquisition board** to open your account board. A Bexar property card with an explicit BCAD property ID also offers **Review in my signed-in board**. This opens the member workspace, checks county access, and looks up that ID. Choose **Save to shortlist** on the returned record to add it to your account. **Map shortlist** keeps temporary map selections and stages in that browser tab.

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

Windows retrieves the public San Antonio City Hall example and uses those replies with temporary accounts and PostgreSQL 17. Each run starts with a new disposable database. A successful run prints **PASS acquisition board** and **PASS C14B2C3M**. The protected Windows development database uses its own recovery and installation procedures.

On December 9, 2026, the operator reported **PASS C14B2C3M** on Windows at `f717b50`. The member saved one Bexar parcel, signed out, signed back in and reopened it. Another account’s shortlist stayed private. Withdrawing the source and removing the member’s Bexar access each blocked access.
