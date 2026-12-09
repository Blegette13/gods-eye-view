# Live Bexar parcel lookup

In the signed-in pilot workspace, a member assigned Bexar County can choose **Bexar public parcel records** under **Find a parcel**. Enter a numeric BCAD property ID, enter a full street address, or select **Try San Antonio City Hall**. City Hall’s property ID is **109766** and the published site address is **100 MILITARY PLAZA, SAN ANTONIO, TX 78205**. Enter the street line alone or the address with the published city, state and ZIP. [City Hall](https://www.sa.gov/Directory/Departments/Mayor-Council/Mayor/Contact)

The workspace displays the property ID and the source’s site address. A blank site address is marked unavailable. Each response that completes a search identifies the dataset, its publication date and the time of retrieval. A source outage, changed permission or incomplete reply produces an unavailable message. A complete search with zero results reports no match. The appraisal district search remains available for follow-up. Other pilot counties retain sample records and district links. [Bexar Appraisal District property search](https://hgo.harrisgovern.com/bexar/property/search)

## Source and scope

City of San Antonio GIS Open Data published **BCAD Parcels** on May 22, 2024, using Bexar Appraisal District data. The reviewed item identifies the public feature service and states that the source permits use and distribution. The city’s terms require attribution, a link and the publication date. The live search rechecks the item, publisher, endpoint and reviewed terms before sending a property query. The publication date belongs to the item. The age of any individual appraisal record is unknown. [BCAD Parcels](https://www.arcgis.com/home/item.html?id=72ec3aacab004c819e029669ff660c25) · [Item metadata and terms](https://www.arcgis.com/sharing/rest/content/items/72ec3aacab004c819e029669ff660c25?f=pjson) · [City open-data terms](https://www.sanantonio.gov/Portals/0/Files/ITSD/COSA-OpenDataPortalTermsofUs.pdf)

Each search requests the published **PropID** and **Situs** attributes from layer 0. The private pilot server sends the search term to the public GIS service with geometry turned off, then reads at most eleven records. For more than ten exact address matches the workspace asks for an ID. The server keeps the results in memory for the request and sends only the search criteria and public query options upstream. [Published fields](https://services.arcgis.com/g1fRTDLeMgspWrYp/ArcGIS/rest/services/BCAD_Parcels/FeatureServer/0)

The local host enables this source with both the parcel search and Bexar live options. The database checks the active member session, Bexar grant revision and source release version. The service checks them before contacting the publisher, before transmitting the term and after receiving the reply. A changed grant or source version invalidates a pending result even if access is restored before delivery.

## Windows verification

Start Docker Desktop and paste the block into PowerShell Window 2.

```powershell
& {
    Set-Location -LiteralPath 'C:\Users\brand\gods-eye-view' -ErrorAction Stop
    if ((git branch --show-current) -ne 'bdp-development') { throw 'Expected bdp-development' }
    git pull --ff-only origin bdp-development
    if ($LASTEXITCODE -ne 0) { return }
    node scripts/bdp/first-reviewer-provider-receipt-smoke.mjs --disposable-only --bexar-live-lookup
}
```

Windows first contacts the public source for the item and City Hall’s ID and address. It passes those three replies in memory to the disposable PostgreSQL 17 and Auth check. The Docker container keeps its network disabled. A successful run prints a public-source confirmation followed by **PASS C14B2C3L**. A native Chromium run also checks both searches in the member’s form, the source credit, switching to sample records and a revoked county assignment.

On December 9, 2026, the operator reported **PASS C14B2C3L** on Windows at `32fa73f`. The assigned member found San Antonio City Hall by BCAD property ID and by street address. Withdrawing the source during a lookup blocked the pending result. Removing the member’s Bexar access during a lookup also blocked the pending result. [Personal parcel shortlist](STEP-40C-62D-C14B2C3M-PILOT-SAVED-PARCELS.md)
