# Collaborative acquisition boards

The signed-in Bexar development pilot supports private parcel screening and shared acquisition projects. A shared parcel has one accountable owner within each project. Team members, the owner and project leads see the same record. An organization provisions its directory and designates supervisors separately from its county grants.

## Where to work

| View | Daily use |
| --- | --- |
| My acquisition board | Keep a personal shortlist and private notes. Choose **Add to project** on one saved parcel, select its destination, and choose whether to include the next action and date or the decision note. Both choices start cleared. |
| My project assignments | See the parcels you own across active projects. Open the project for its roster, plan, comments and history. |
| Project board | See the team’s parcels and accountable owners. Owners and leads can update the stage, next action, due date and blocker. Any current teammate can add evidence, comment or request a decision. |
| Supervisor overview | Review requests across projects you lead. Each request includes the question, recommendation, requester and optional evidence. Record a decision and reason directly in the queue. Switch to blocked work or overdue follow-ups to see which owner needs help. |

**Proceed**, **Park**, **Pass** and **Request follow-up** record the lead’s direction on the shared record. Parked and passed work leaves the overdue queue. Reopening a pursuit resumes active follow-up. Overdue starts after the due date in Bexar local time. The project and parcel activity lists identify who changed a record and when.

## Company and project roles

| Role | Authority |
| --- | --- |
| Organization supervisor | Create a project in their company and become its first lead. Access to other projects comes through their individual project memberships. |
| Project lead | Add teammates from the company directory, delegate lead responsibilities, assign work, resolve requests, and archive or restore projects and individual project parcels. Removing a teammate who owns work requires a successor. Each transferred parcel records the change. Each project retains at least one active lead when changing the roster. |
| Project member | See shared records within their projects, edit work they own, contribute findings, and ask leads for decisions. Private shortlists are visible only to their account holder. |

The first share copies the parcel ID, stage and any fields the member selects. The member becomes the initial owner. A repeat share preserves the existing team record. Personal edits and removal affect that member’s private draft. The shared history stays with the project when the owner changes. The application offers reversible archiving for shared work. Permanent board deletion and organization-wide browsing of personal shortlists are outside the pilot.

Every project read and change checks the signed-in session, current Bexar grant, source release and organization membership. Individual project requests also check the roster. A project lead’s authority applies only inside that project. Archived projects remain available to their members for reference and restoration. Concurrent edits use record versions, and retrying the same submitted change creates a single activity entry.

## Rehearse the workflow

On the updated development branch with Node dependencies installed and Docker running, run the command below.

```powershell
node scripts/bdp/first-reviewer-provider-receipt-smoke.mjs --disposable-only --pilot-project-boards
```

The rehearsal retrieves the BCAD property ID and address for the San Antonio City Hall example, then runs in an isolated database with four temporary sign-ins across two fictional companies. It exercises private sharing, assignment, decisions, concurrent edits, history, archiving, ownership transfer and revoked access. Success prints **PASS collaborative acquisition pilot**. The automated rehearsal removes its temporary accounts and database when finished.

The project schema and organization roster in this phase are for the disposable development pilot. A customer rollout needs a managed organization roster and a deployment migration. The current rehearsal uses explicit project memberships. A company reporting tree and delegated department-wide access remain future design decisions.

## Parcel work and acquisition packets

Open **Parcel workspace** from a map shortlist card or shared project card.

| Workspace | Work recorded there |
| --- | --- |
| Screening | Record the seller or listing source and date. Compare acreage and purchase budget, set a flood-share limit and flag pipeline crossings. Run the parcel GIS checks to see source coverage, then save the measurements used in your review. |
| Due diligence | Track deed, seller authority, taxes, survey, easements, title and access checks. Give each check a responsible person, due date and document reference. Keep office, seller, surveyor and title contacts in the directory. |
| Deal | Record offers and counters and move into the signed-contract phase with a signature date. Track the deposit, contingencies and deadlines. Choose a purchase price and enter costs to calculate the total and cost per acre. Comparable sales supply a weighted price per acre and an estimate for the subject tract. |
| Notes | Add dated conversation or decision notes. A shared project attributes each note to the signed-in teammate. |

In **Acquisition packets**, group two or more parcels, enter a combined budget and review the combined acreage, acquisition cost and remaining budget. Enter shared transaction costs once across the parcels. A missing purchase price or cost keeps the combined total open. Parcel grouping records a proposed assembly. Confirm common boundaries against a survey. Project leads manage shared packets and current project members can read them.

The local map preview keeps its parcel work in the current browser tab across refreshes when session storage is available. Signed-in team records use the Bexar development project service. The public map and a shared project have separate audiences.
