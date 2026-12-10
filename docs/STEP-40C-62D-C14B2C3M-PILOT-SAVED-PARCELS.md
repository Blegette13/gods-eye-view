# Personal Bexar shortlist and acquisition board

A signed-in pilot member with Bexar County access can save a parcel and return to it after signing out and back in.

1. Under **Find a parcel**, choose **Bexar public parcel records**. Search by BCAD property ID or street address, or choose **Try San Antonio City Hall**.
2. Select **Save to shortlist** on the result. Under **My acquisition board**, the parcel starts in **Identified**. Change its stage to **Screening**. Saving City Hall again preserves its stage and leaves one entry for property ID `109766`.
3. Sign out and sign back in. Filter **Show parcels in** to **Screening**. Select **Open latest record** to look up the saved ID in the published source. The workspace brings the result or lookup message into view. You can read the address and lookup time.
4. Open **Add follow-up or decision**, enter one **Next action** and a **Due date**, then choose **Save changes**. For example, a reviewer could enter “Request written confirmation of water capacity” and the day they intend to follow up.
5. Open **Needs attention** to see active actions due today or earlier, oldest first. Due dates use the Bexar County calendar in Central time. Choosing **Mark done** clears the action and due date and keeps the parcel and its acquisition stage on the board.
6. Choose **Parked** or **Passed** in the parcel’s **Decision** field and enter a reason. The matching board view shows the parcel, its reason and any scheduled action. Choosing **Active** puts it back into consideration with its existing note and schedule.
7. Select **Remove** to take the parcel off your personal board.

The shortlist stores each BCAD property ID against the member’s provider issuer and account ID. The street address is read when the record is opened. Every view shows up to 20 parcels per page. The attention view sorts by due date and then property ID. The other views sort by property ID. Switching views clears the stage filter. Every list and change checks the active session, the member’s current Bexar assignment and the local source release. Saving a new parcel also requires an exact match from the public source and a database check that the assignment and source release still match the lookup.

The signed-in board supports the same six stages as the map preview. The filters apply to the entire private board before pagination. The follow-up upgrade preserves existing stages and starts each parcel as **Active** with an empty schedule. Stage and follow-up edits check the version the member last saw. Removing a parcel and saving it again starts a fresh entry.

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

Windows retrieves the public San Antonio City Hall example and uses those replies with temporary accounts and PostgreSQL 17. The five-parcel rehearsal adds four fictional board entries to the public example. After a fresh sign-in, the member can identify the oldest overdue action, complete it and retrieve the reasons for parked and passed parcels. Each run starts with a new disposable database. A successful run prints **PASS five-parcel follow-ups**, **PASS acquisition board** and **PASS C14B2C3M**. The protected Windows development database uses its own recovery and installation procedures.

On December 9, 2026, the operator reported **PASS C14B2C3M** on Windows at `f717b50`. The member saved one Bexar parcel, signed out, signed back in and reopened it. Another account’s shortlist stayed private. Withdrawing the source and removing the member’s Bexar access each blocked access.

Members in the collaborative pilot can share a selected private parcel with a project. [Project roles and the supervisor workflow](STEP-40C-62D-C14-PROJECT-ACQUISITION-BOARDS.md)
