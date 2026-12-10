# Finding a parcel in the pilot workspace

An activated member with an assigned pilot county can open **Find a parcel** in the signed-in workspace. Choose a county and enter a parcel or account ID, or choose **Street address** and enter the full address. **Try a sample ID** runs a working example in the selected county.

The in-app catalog contains fictional sample records. Results show the parcel ID and site address. Account IDs retain leading zeros and use an exact, case-sensitive match. Addresses ignore letter case, surrounding spaces and repeated spaces. A shared address can return several separate accounts. If it matches more than ten, the workspace asks for an account ID. A missing address is labeled unavailable.

A search that runs against an available sample catalog can report that it found no match. A withdrawn or unavailable catalog has its own message. Changing counties, editing a query, refreshing, expiring the session or signing out clears the prior result. Each search rechecks the member’s current authenticator, session and account. The database holds the current county grant and the selected sample catalog under shared locks while it reads.

## Live property records

The official lookup opens in a separate tab. The member enters their search on the district’s site. The workspace link carries neither the search term nor the member’s session. In-app use of real parcel data still requires a reviewed source and a release policy for the displayed fields.

| Pilot county | Official property search |
| --- | --- |
| Bexar | [Bexar Appraisal District property search](https://hgo.harrisgovern.com/bexar/property/search) |
| Dallas | [Account number](https://www.dallascad.org/SearchAcct.aspx) or [street address](https://www.dallascad.org/SearchAddr.aspx) |
| Harris | [Harris Central Appraisal District Quick Search](https://hcad.org/quicksearch) |
| Hays | [Hays CAD Property Search](https://esearch.hayscad.com/) |
| Travis | [Travis Central Appraisal District property search](https://travis.prodigycad.com/property-search) |
| Williamson | [Williamson Central Appraisal District property search](https://search.wcad.org/) |

## Windows verification

With Docker Desktop running, paste the block into PowerShell Window 2.

```powershell
& {
    Set-Location -LiteralPath 'C:\Users\brand\gods-eye-view' -ErrorAction Stop
    if ((git branch --show-current) -ne 'bdp-development') { throw 'Expected bdp-development' }
    git pull --ff-only origin bdp-development
    if ($LASTEXITCODE -ne 0) { return }
    node scripts/bdp/first-reviewer-provider-receipt-smoke.mjs --disposable-only --pilot-parcel-search
}
```

The final line starts with `PASS C14B2C3K`. The fixture creates its own PostgreSQL 17 database, identity provider and sample records. It checks an ID shared by two counties, multiple accounts at one address, an unavailable catalog, account suspension and county removal. A native proof with `LDOS_FIXTURE_CHROMIUM` also checks the member’s form, late replies, the Dallas district lookup link and the screen after a county is removed.

Windows confirmed the ID and address lookups, withdrawal of the sample catalog and removal of county access at commit `af6ba65`. [Live Bexar lookup](STEP-40C-62D-C14B2C3L-BEXAR-LIVE-LOOKUP.md)
