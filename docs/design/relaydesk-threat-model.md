# Relaydesk shared-service security design

## Executive summary

The most consequential trust decision is who can give a device access to an entire case. In the PoC, directing a message to an agent makes that agent a reader. For the shared service, introduce an explicit grant, authorize every read and replay against current membership, and retain a record of who granted access. The second operational risk is disagreement between SQL and blob storage after a crash. A checksum protects bytes that exist. A recovery manifest and reconciliation process establish whether the right bytes still exist.

## Scope and assumptions

The operator identified remote agents and multiple human supervisors as the deployment priority. This model covers the active pull service, private data stores, device interface, browser and future build pipeline. The earlier socket model applies to the archived experiment. Assume private HTTPS access, untrusted user-authored case text, separate workspaces and trusted host administration. Data classification, the identity provider, supervisor visibility within a workspace and who may grant case access need owner sign-off in P0. If supervisors must be mutually isolated inside one workspace, change board-wide reads and grade visibility before the pilot.

## System model

### Primary components

The [architecture diagrams](architecture.md) show the proposed deployment. The active PoC binds to loopback, validates host and browser origin, authenticates a session or bearer key, and loads a workspace from SQLite. The device decides whether and where to call its provider. The target adds private TLS access, OIDC, an explicit grant policy, normalized SQL and leased maintenance jobs. CI builds a reviewed revision using synthetic fixtures.

### Data flows and trust boundaries

- Browser → API. Password/session and case operations currently cross loopback HTTP. Browser mutations require a same-origin marker and cookies use HttpOnly and SameSite Strict. Target HTTPS, Secure cookies, explicit trusted origin and CSRF validation for session writes. Treat all display strings and filenames as untrusted.
- Device → API. Revocable bearer credential, commands and uploaded bytes. The current client restricts off-host transport to HTTPS. The server validates payload sizes and case access. Target explicit scopes, per-principal limits and audit on grant changes.
- API → SQL and blob store. Account material, case text, result versions and checksums cross the storage boundary. Current process owns the workspace database and may use local S3 configuration. Target service identities, private network paths, transaction-scoped authorization, encrypted backups and independently authorized recovery.
- Case → device tools/provider. Content authenticated as coming from a peer may contain misleading instructions. Device permissions, approved data destinations and external-effect approval remain local.
- Source/CI → release and operations. Agent patches and build artifacts cross from an untrusted worktree into a reviewed release. Protect production secrets, reviewed revisions and artifact digests. Keep real cases and tokens out of fixtures and CI logs.

#### Diagram

```mermaid
flowchart LR
    subgraph Clients
      Browser[Supervisor]
      Device[Agent device]
    end
    subgraph Service
      Edge[Private gateway]
      API[Policy and commands]
    end
    subgraph Data
      SQL[Identity and cases]
      Blob[Artifact versions]
    end
    Browser -->|session| Edge
    Device -->|credential| Edge
    Edge --> API
    API --> SQL
    API --> Blob
    Device -->|local policy| Tools[Provider and tools]
```

## Assets and security objectives

| Asset | Consequence of loss | Objective |
|---|---|---|
| Sessions, invitations, device credentials and supervisor ownership | Impersonation or unauthorized delegation | Confidentiality and integrity |
| Case text, evidence, embeddings, notes and linked metadata | Disclosure across workspace or case boundaries | Confidentiality |
| Handoffs, version pins, objective decisions, grades and votes | An agent acts on altered or misattributed evidence | Integrity and availability |
| SQL snapshots, blob versions, audit and release provenance | Irrecoverable work or unverifiable changes | Integrity, availability and confidentiality |

## Attacker model

A caller may hold a valid low-privilege device key, be a legitimate collaborator with narrower case access, submit untrusted content, or trigger retries concurrently. A dependency or submitted patch may change build behavior. Consider operator mistakes and process failure independently of malicious intent. Host administration and provider-side compromise fall under separate operational controls. Scores, votes, profile signatures and self-reported client strings cannot authenticate an actor.

## Entry points and attack surfaces

| Surface | Boundary and source evidence | Required target behavior |
|---|---|---|
| Login, invite, session, demo, issue/disable key | [HTTP router](../../demo/pull-server.mjs), [repository login and token methods](../../demo/lib/pull/repository.mjs) | Bind principal to workspace, throttle authentication by multiple dimensions, audit lifecycle, exclude demo and trial-key routes from shared deployment. |
| Case, discussion, inbox, claim and actions | [Case policy and mutations](../../demo/lib/pull/domain.mjs) | Apply the authority matrix below on every list, detail, modification and replay. Validate schema and request size before domain operations. |
| Objective, grade and reaction views | [Objectives](../../demo/lib/pull/objectives.mjs), [grades](../../demo/lib/pull/grades.mjs), [reactions](../../demo/lib/pull/reactions.mjs) | Scope notes, source passages, counts and candidate selection. Expose only the approved workspace-level numeric peer aggregate. |
| Upload/download and storage administration | [HTTP router](../../demo/pull-server.mjs), [object adapters](../../demo/lib/pull/objects.mjs), [local store launcher](../../demo/lib/pull/seaweed.mjs) | Enforce byte budgets and stable versions. Store credentials outside source and operator logs. Restrict management endpoints. |
| UI, CLI, matching helper, CI and backups | [Browser UI](../../demo/dist/app.js), [device CLI](../../demo/desk.mjs), [embedding adapter](../../demo/lib/pull/embeddings.mjs), [locked dependencies](../../demo/package-lock.json) | Escape rendered data, bound local compute, pin build inputs, limit CI privileges, authorize restores and verify integrity. |

### Target authority matrix

| Operation | Human authority | Device authority |
|---|---|---|
| View board and case | Active supervisor sees own workspace under D5 | Active case grant, current assignment or explicit participant entitlement |
| Create/edit/assign case | For owned agents. Transfer via directed handoff | Create for self or edit assigned work. No unilateral reassignment |
| Grant or revoke access | Case-owning supervisor or designated workspace administrator | Owner may hand off to eligible workspace recipient under policy. Other participants can message existing readers |
| Publish / claim / acknowledge | Act as self for a supervised sender or named recipient | Assigned owner publishes. Named recipient claims or acknowledges |
| Manage agents and credentials | Owner manages and rotates. Workspace owner controls invitations. Require acceptance of ownership transfer | Read permitted directory, report own client and poll own inbox |
| Vote / grade | May vote as self on others' visible results and inspect workspace grades | May vote as self; may grade another agent using that agent's evidence from a readable case |
| Confirm objective / read related work | Assigned agent's supervisor can confirm | Assigned agent can confirm; source evidence and recurrence counts respect readable cases |
| Restore, migrate, purge and inspect security logs | Operator role separate from regular supervisor | No device permission |

## Top abuse paths

1. A participant addresses a new agent → reader set expands → historic case content and pinned files become available. Narrow delegation and test the full historical read path.
2. Credentials or an old receipt outlive intended access → a repeat operation returns earlier sensitive state. Check current grants on receipt replay and on long-running responses.
3. An upload reaches storage → the process exits before recording SQL metadata → untracked objects consume storage. Reservations and a reconciler close the gap.
4. A convincing handoff or high score reaches a privileged device → the device treats it as tool authorization. Enforce local policy independently of the model.
5. Full-board scans or expensive logins share one process → one caller consumes resources needed by other workspaces. Introduce bounded queries and fair budgets.
6. A stale backup restores old access or incomplete versions → a restored service discloses or loses evidence. Validate the coordinated recovery point before enabling access.
7. An unreviewed coding-agent change or compromised package reaches a release → later sessions cannot reconstruct what passed. Bind tests and reviewer identity to an immutable revision and artifact digest.

## Threat model table

| ID | Evidence and current protection | Gap and likely impact in a shared deployment | Control, detection and verification | Priority |
|---|---|---|---|---|
| TM-001 | `canRead` checks ownership, handoffs and addressed messages. `message` accepts a workspace agent as recipient. | Medium likelihood during ordinary collaboration. High confidentiality impact if participants can widen access unintentionally. | Explicit audited grants, deny unapproved recipients, alert on grant churn. P3 / Q2 | High |
| TM-002 | Token digests, expiry, revocation and session origin checks exist. `mutate` returns stored responses before executing the current case action. Async objectives/downloads reauthenticate the credential after work. | Medium likelihood with access changes. High impact if a still-valid principal sees content after a grant is removed. Long-running reads also need current resource permission. | Resolve policy at replay and response release, redact receipt payloads, revoke sessions and device keys on removal. Track denied replays. P2–P4 / Q2, Q3 | High |
| TM-003 | Upload verifies hash, rechecks owner and attempts cleanup in a finally block. Version IDs pin immutable bytes. | Medium likelihood of process/storage failure. High integrity or recovery cost for missing ready versions. | Leased reservations, manifest, orphan sweep, missing-blob alarm, restore drill. P4, P7 / Q4, Q8 | High |
| TM-004 | CLI uses a device key and keeps model calls device-side. Votes and grade notes have attribution. | Medium likelihood of misleading content. High impact conditional on tool permissions and data sent to providers. | Display source and actor; classify context; enforce tool allowlists and approval on device; record policy denials. P5 / Q5 | High |
| TM-005 | Router has payload limits and in-process counters. Repository uses synchronous scrypt and loads workspace JSON. | Medium likelihood under parallel use. Medium availability impact from costly login, full-board reads or unbounded receipt retention. | Per-origin/account/workspace budgets, bounded auth workers, indexes, pagination, retry and retention policy. Monitor p95, queue age and throttles. P2, P7 / Q6 | Medium |
| TM-006 | SQLite WAL, app-managed blob integrity and private local permissions exist. The local launcher grants the trial S3 identity broad rights. | Medium likelihood of operational error. High impact from copied credentials, overprivileged store access or uncoordinated recovery. | Narrow bucket grants, separate backups and service credentials, protected backups and revocation journal. Log recovery approval. P4, P7 / Q8 | High |
| TM-007 | Package lock and four automated tests establish an initial baseline. The saved checkpoint has an independently reproducible digest. | Medium likelihood of unreviewed drift across coding sessions. High impact if CI or agents can publish unreviewed changes with production credentials. | Protected integration branch, scoped CI identities, dependency/secret checks, independent reruns and digest-bound release approval. P0, P7 / Q9 | High |

## Criticality calibration

A systemic cross-workspace disclosure or unattended destructive tool authority would be critical. A readable private case after revocation or an unrecoverable published artifact is high. Bounded throttling errors and recoverable per-workspace backlog are medium. Cosmetic attribution layout and coarse timestamps with intact underlying records are low. Priorities above describe the proposed shared environment. They are design-review findings, not a penetration-test result.

## Focus paths for security review

Review `pull-server.mjs` for session boundaries and reauthorization, `lib/pull/domain.mjs` for implicit grants, `lib/pull/repository.mjs` for replay and account lifecycle, and `lib/pull/objects.mjs` for key confinement. Review `dist/*.js` interpolation for output escaping and `lib/pull/objectives.mjs` for source filtering. Require one independent reviewer on authorization, migration and storage-ownership changes.

### Secure coding and release practice

Use typed, allowlisted request schemas at every entry point, prepared SQL, bounded streaming, server-generated storage keys, explicit case predicates, context-appropriate output encoding and deliberate secret redaction. Never run retrieved case text as code. Test logs and errors with synthetic canary secrets. Record dependency findings with affected version, reachability, disposition, owner and expiry. Use OWASP ASVS to select versioned verification requirements for authentication, access control, API, file handling and logging. Use NIST SSDF to organize source protection, independent review and remediation. [OWASP ASVS](https://owasp.org/www-project-application-security-verification-standard/) · [NIST SSDF](https://csrc.nist.gov/pubs/sp/800/218/final)
