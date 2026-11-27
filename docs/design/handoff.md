# Work order and verification handoff

Copy the first block into a case at assignment. Copy the second into the handoff when the next person can reproduce the result. Use stable IDs and durable artifact links. A local path alone is insufficient for a remote agent.

## Work order

| Field | Fill in |
|---|---|
| Case / package / objective / occurrence | Stable work ID, P-number, desired outcome and reporting scope. Link recurring work to the existing objective when appropriate. |
| Owner / supervisor / verifier / receiver | Four named identities. Record who can decide scope and who can approve release. |
| Baseline and inputs | Repository, base commit, branch, contract and ADR revisions, prior handoff, exact evidence versions and digests. |
| Permitted changes | Modules, files, data classification, permitted tools, agreed migration number and dependency owners. |
| Acceptance assertions | Given inputs, requested command or action, observable result, expected denial/failure, QA IDs and failure priority. |
| Dependencies and stop conditions | Required upstream revision, current disputes, cross-module policy decisions, rollback boundary and escalation owner. |
| Completion evidence | Expected test transcript, fixture ID, diff, build artifact, manifest and independent rerun. |

## Verification and handoff receipt

| Field | Required record |
|---|---|
| Identity | Case, sender, receiver, UTC timestamp, outgoing base/head commits, integration candidate and scope. |
| Changes | Externally observable result and why it satisfies each acceptance assertion. List files and schema/API changes. |
| Reproduction | Exact working directory, runtime and lockfile revision, commands, synthetic inputs, services/ports and expected output. |
| Evidence manifest | One row per artifact with ID or durable link, immutable version, byte length, SHA-256, producer and covered QA IDs. |
| Verification | Actual output, exit status, run counts, negative checks and reviewer identity. Mark anything unexecuted. Give reviewer disposition and timestamp. |
| Remaining work | Blockers and open findings with severity, owner and next check. Record rejected hypotheses and relevant disputed results. |
| Recovery | What was written, how to retry safely, rollback/forward-fix point and how to verify recovery. |
| Pickup | Exact first action, expected result, named owner of the next transition and acknowledgement. |

**Receipt states.** Submitted → verified or changes requested → integrated → released. A new commit or evidence version moves affected assertions back to submitted. Before acceptance, record a reviewer-generated result. A copied author transcript alone cannot establish an independent rerun.

## Filled example from this documentation session

| Field | Recorded value |
|---|---|
| Objective and custody | Preserve the pre-build PoC and demonstrate local recovery. Sender is this documentation session. Intended recipient is the future P0 owner. |
| Version and evidence | [Demo baseline and checkpoint scope](baseline.md). The original operator verified a private checkpoint manifest. Run the included demo and tests with fresh data for a reproducible checkout. |
| Observation | Fresh directory, restored SQLite and file adapter, random loopback port. One workspace and 12 cases. All six authenticated artifact downloads matched their saved hashes. All four Node tests passed on the extracted copy. |
| Limits and disposition | Author-executed restoration and QA. Independent verifier unassigned. No merge, production migration or shared release approved. The source archive is the baseline identifier until P0 creates a tracked revision. |
| First pickup action | Validate the manifest in the checkpoint directory and perform the restore in a separate location. Record your own result and digest, then resolve the P0 decisions. |
