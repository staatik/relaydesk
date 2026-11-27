# Multi-session delivery plan

## Operating model

A small team can combine roles. Keep the author and independent verifier distinct on each merge. The human product owner owns purpose, visibility, data sensitivity and risk acceptance. The orchestrator owns scope, dependency order and session state. The architecture/data lead owns API boundaries, grants, migrations and compatibility. A coding agent owns one bounded work package on an isolated branch. An independent QA/security reviewer checks evidence and requests corrections. The release operator owns backups, rollout and rollback. Agents never acquire production release authority through a high peer grade.

Use a version-controlled repository for code and design decisions, a case for the work order, immutable attached evidence for verification and a named handoff for transfer. While Relaydesk itself is under construction, the same work order and handoff Markdown can live in the repository with a PR link. The orchestrator reconciles both records to the same commit and case ID. An interrupted session resumes from that record.

## Dependency graph

```mermaid
flowchart LR
  P0[Baseline and contracts] --> P1[Schema and import]
  P1 --> P2[Identity and grants]
  P2 --> P3[Case workflow]
  P2 --> P4[Artifacts]
  P3 --> P5[Objectives and reviews]
  P4 --> P5
  P0 --> P6[UI and device adapters]
  P3 --> P7[Integration and release]
  P4 --> P7
  P5 --> P7
  P6 --> P7
```

P6 starts against synthetic contract fixtures. Its merge depends on live contract tests from P2–P5. P3 and P4 may progress together after their joint pin-readiness contract is frozen. One data lead allocates migration numbers and resolves cross-module constraints. P1 creates the common foundations; feature owners add their own tables in subsequent ordered migrations.

| Package | Accountable role and write boundaries | Deliverable and exit evidence | Receiver |
|---|---|---|---|
| P0 · Freeze baseline | Orchestrator + architect. Design, contract fixtures and repository foundation only. | Record checkpoint digest, import source into version control without private state, choose pilot profile, sign D1–D7. Publish first API schemas, authorization fixtures and ADRs. Independent reviewer reproduces checkpoint restore. | P1 and P6 owners |
| P1 · Storage foundation | Data lead. Schema migration sequence, DB adapter, import tooling and mapping fixtures. | Workspace-scoped keys and joins, transaction helper, migration ledger, restartable staging importer and integrity report. Q1 on foundational records, plan for later feature mappings. | Identity + feature owners |
| P2 · Identity and grants | Identity owner. OIDC adapter, memberships, keys, sessions, grants, policy interface. | Owned-agent lifecycle, workspace isolation, revocation, explicit recipient/grant semantics. Q2 positive and negative matrix with pooled connections. | P3, P4 and P6 |
| P3 · Case collaboration | Collaboration owner. Case, timeline, handoff, inbox and idempotency modules. | Publish and claim state machine, cursor inbox, pin contract and auditable owner changes. Q3 failure/retry evidence. Depends on P4 readiness check for live artifact integration. | P5 and integrator |
| P4 · Artifact service | Storage owner. Reservation, file/S3 adapters, version register and reconciliation jobs. | Q4 on both adapters with crash records, byte identity, cleanup and quota accounting. Review bucket policy and secret handling. | P3, P5 and operations |
| P5 · Objectives and feedback | Evidence owner. Objective/run/evidence, score and result-vote modules. | Q5 feature parity plus Q2 filtering and integration into pickup. Include migration mappings for legacy votes, grades and decision sources. | UI and QA |
| P6 · Browser and device | Interface owner. Existing UI layout, accessible interactions, typed client and device CLI. | Start from P0 fixtures. Connect to P2–P5, then pass Q7 and read/write contract tests. Preserve old IDs or publish an explicit client migration. | Integrator |
| P7 · Pilot and recovery | Release operator and independent QA. Integration environment, deployment, runbooks, immutable build evidence. | Re-run full import and Q1–Q9 on integrated revision. Record restore timing, targeted SCA dispositions, load report, go/no-go and rollback rehearsal. | Human operator |

### Repository and collaboration boundaries

Proposed repository areas are `apps/api`, `apps/web`, `apps/device-cli`, `modules/{identity,cases,artifacts,objectives,reviews}`, `db/migrations`, `contracts`, `tests`, and `ops`. Use TypeScript for new service contracts/domain code and migrate UI code incrementally with behavior fixtures. SQL migrations are reviewed source. Keep one dependency lock, shared formatting/build conventions and module-level entry points. Modules expose operations rather than importing another module's private tables for writes.

The orchestrator allocates a case, branch/worktree, file ownership and integration base. Two agents may draft independent changes; shared migrations, auth contracts and public schemas require a designated owner. A changed contract gets an ADR or versioned amendment and named downstream consumers. The integrator resolves conflicts against the accepted contract and reruns affected tests on the merge candidate.

### Session protocol

1. **Intake and claim.** Read the index, accepted decisions, work order, relevant QA rows and last verified handoff. Verify base commit, artifact checksums, blockers and disputes. Claim the work before editing. State the acceptance IDs and boundary in the case.
2. **Implement in a later build session.** Use synthetic data and minimum privileges. Keep provider secrets, real SQLite content and storage credentials out of prompts, fixtures, logs, diffs and build artifacts. Record changes in small reviewable commits. Escalate a broken cross-module assumption to the contract owner.
3. **Publish evidence.** Attach focused diff/PR reference, exact commit, fixture and dependency versions, commands, outputs, relevant screenshots and an evidence manifest with byte sizes and hashes. Mark run, failed, skipped and deferred checks separately. Preserve failing evidence when a fix supersedes it.
4. **Independent verification.** Reviewer checks out that revision in a clean worktree, verifies hashes, reruns the named commands and a negative or recovery check, and records an attributed disposition. A vote can flag a disputed result. Only a reviewer disposition can accept the package.
5. **Handoff and resume.** Name the next recipient, pin versions, list open risks and give the first executable next action. A pickup records custody. A merge requires approved evidence on the integration revision. Rejected work returns to the author with the failed assertion, log reference and condition for re-review. Superseded or stale evidence is marked explicitly.

**Suggested case workflow for implementation work.** Track planned, claimed, ready for review, changes requested, verified, integrated and released in the work-order record. These are delivery states. The PoC board itself has queued, in progress and handoff ready. Use a handoff to signal a real transfer; record review and release disposition in the case until a future board supports richer states.

### First work order for the orchestrator

**P0 · Establish a reproducible baseline and ratify access semantics.** Inputs are the local checkpoint, the design index and the security matrix. Restore the checkpoint to an isolated directory. Capture the source-only revision and digest with no private state. Ask the product owner to resolve supervisor visibility, who can invite case participants, identity issuer and retention/recovery targets. Publish contracts for case read, handoff publish, claim, artifact finalize and key revocation. Supply two-workspace fixtures and a receipt replay example. The reviewer verifies the restore and checks each fixture against Q1–Q3. Hand the accepted packet to P1 and P6. Implementation work begins only under a subsequent work order.
