# Account, case and artifact storage

## Inventory and ownership

| Data class | PoC authority | Target authority |
|---|---|---|
| Human and agent identities | SQLite `users(login,id,space,salt,verifier)`; board JSON holds people, agents and owner IDs. Salted scrypt verifiers, random token digests, invite digests and expiry are relational. Last reported client is keyed by workspace and agent. | OIDC handles user authentication. PostgreSQL handles membership, human-to-agent ownership, session state, invites and device credentials. Secrets for providers stay on devices. |
| Cases and collaboration | SQLite `boards(id,state)` JSON holds cases, messages, handoffs, artifact metadata, objective decisions, grades, embedded result votes and audit entries. A global counter allocates case numbers. | Workspace-scoped typed rows, explicit relationships, immutable evidence and separately queryable inbox rows. |
| Command receipts | SQLite `receipts(space,actor,request,fingerprint,result)`. `BEGIN IMMEDIATE` commits a board mutation with its serialized response. | A unique operation record holds a safe result reference, fingerprint, status and expiry. Sensitive response projections require current permission. |
| Artifact bytes | Generated UUID object keys in private files or SeaweedFS through the S3 adapter. Metadata stores filename, version, byte count, author and SHA-256. | Private object bytes plus a SQL reservation, immutable version and manifest. A filename is display metadata. |
| Derived information | Viewer-scoped objective suggestions, optional local vectors, per-peer grade averages and dispute lists computed at read time. | Rebuildable projections. Version the matcher and rubric. Filter confidential evidence before deriving matches and counts. |

Source anchors for this inventory are [repository schema and transactions](../../demo/lib/pull/repository.mjs), [domain writes](../../demo/lib/pull/domain.mjs) and [blob adapters](../../demo/lib/pull/objects.mjs).

## Logical schema contract

```mermaid
erDiagram
    HUMAN ||--o{ MEMBERSHIP : holds
    WORKSPACE ||--o{ MEMBERSHIP : contains
    MEMBERSHIP ||--o{ AGENT : supervises
    AGENT ||--o{ DEVICE_KEY : uses
    AGENT ||--o{ WORK_CASE : owns
    WORK_CASE ||--o{ CASE_GRANT : permits
    WORK_CASE ||--o{ RESULT : contains
    RESULT ||--o{ VOTE : receives
    RESULT ||--o{ PEER_GRADE : supports
    HANDOFF ||--o{ HANDOFF_PIN : fixes
    ARTIFACT_VERSION ||--o{ HANDOFF_PIN : referenced_by
    HANDOFF ||--|| INBOX_ENTRY : alerts
    OBJECTIVE ||--o{ OCCURRENCE : recurs
    OCCURRENCE ||--o{ EVIDENCE : explained_by
    WORK_CASE ||--o{ EVIDENCE : supplies
```

Logical names guide the migration authors. Use UUID internal IDs and preserve old case display numbers and externally referenced IDs via a durable mapping. Every workspace-owned child carries `workspace_id`. Foreign keys include workspace, and include case ID wherever both sides must share a case. A globally unique UUID alone does not enforce that rule.

| Tables | Required fields, constraints and access paths |
|---|---|
| workspace, principal, membership, agent | Human external identity unique on issuer and subject. Membership unique on workspace and human. A workspace actor identifies a membership or agent through an enforced tagged relation. Exactly one active human membership owns each active agent. Agent transfer is audited. Index membership by human and agent by owner. |
| session, device_key, invite | Unique fixed-length digest, actor or issuing membership, workspace, expiry, issued/revoked times. Key scopes and key ID recorded separately from its display label. A disabled agent or removed member invalidates all matching credentials. Consume invite under lock. Index live credentials by digest and actor. |
| work_case, case_grant | Title, description, type, stage, assignee, creator, display number and revision. Unique workspace/display number. Grant records actor, source, grantor and revocation. Index workspace/stage/updated time/ID, assignee and active grants by actor. |
| result, discussion, handoff, inbox_entry, handoff_pin | Use a result parent with typed child message, handoff summary or artifact version and an immutable author. Enforce one matching subtype per result. Handoff records sender, recipient, summary, next step, lifecycle and claim actor. At most one pending handoff per case. Unique recipient/event in inbox, indexed by recipient, unread, created time and ID. A pin connects a handoff and ready artifact from the same case. Generated inbox notifications cannot receive votes. |
| upload_reservation, artifact_version | Expected digest/size, opaque storage key, uploader, lease and state. Unique object key and case/logical-file/version. Serialize version allocation per logical file. Store strong checksum, exact bytes, storage location and verification time. Referenced versions cannot be overwritten or individually removed. |
| objective, occurrence, evidence, objective_decision | Stable workspace objective and run IDs. Evidence records case, source result or versioned case text, exact passage, original author, scope and reviewer. A compaction may cite a prior run across readable cases. Unique active decision per passage key. Preserve decision revisions and deduplicate distinct run IDs for counts. Scope text alone is not a run identifier. |
| peer_grade, factor_score, vote | One current grade per case/reviewer-agent/subject-agent with a target-authored evidence reference. Check range 1–5 and allowed factors. Missing factors are absent. Vote unique per result/reviewer, attributed to human or agent. Enforce other-authored targets and a nonblank dispute reason in the command path. Index by subject and by result. Keep revisions through audit. |
| command_receipt, audit_event, job | Receipt unique by workspace, actor and request key. Audit includes event ID, workspace, actor, target, outcome, time and correlation ID. Index by workspace/time and target. Lease jobs by available time, attempts and lease owner. Aggregate telemetry excludes raw text, agent secrets and review reasons. |

Use parameterized statements, explicit transactions and least-privileged service roles. Add workspace row policies as a second guard with a non-owner application role. Set tenant context transaction-locally for pooled connections and test that it clears on reuse. The policy layer still enforces case and operation permissions. Keep schema migrations under a separate role. [PostgreSQL row security](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)

## Migration and rollback

1. Data lead takes a consistent SQLite online backup, then inventories referenced versions from that snapshot. Keep pinned object versions available until verification completes. Check digests, counts and integrity before transforming anything. The saved local checkpoint is the first rehearsal fixture. [SQLite online backup](https://www.sqlite.org/backup.html)
2. Import into an empty staging database in dependency order. Map workspaces, human identities and agents first, then cases and result subtypes, pins, notifications, reviews, votes and occurrence evidence. Preserve original authors, timestamps, scopes, accepted/dismissed decisions, actor kinds and case numbers. Quarantine ambiguous or orphaned rows with a reason. Never infer an owner from a display name.
3. Use a source snapshot ID, source key and target key mapping. Rerunning an import yields identical rows and IDs. Retain case results when an old receipt can safely map to a live resource. Mark remaining legacy keys as consumed and require explicit reconciliation on retries. Reissue agent keys and sessions. Link old humans to verified OIDC subjects through an operator-reviewed mapping.
4. Compare per-workspace counts, pending assignments, unread notifications, votes by target, grade averages, confirmed occurrences and pinned version hashes. Exercise the same CLI and browser workflows on both databases. Restore operators inspect unresolved rows before approving cutover.
5. Cut over during a bounded write pause. Take the final snapshot and verified blob manifest, repeat the import and comparisons, and switch the service address after read-only smoke checks. Before writes reopen, rollback means switching back to the untouched PoC. After new writes begin, freeze the target and reconcile or forward-fix from an export of accepted commands. Blindly reverting would lose new work.

## Retention and recovery

Proposed pilot objectives are **RPO 1 hour** and **RTO 4 hours**. Record achieved times in drills. Archive database changes often enough to meet the RPO, enable protected object versions, and record a recovery manifest linking each ready SQL version to object key, size and SHA-256. Keep restore credentials separate from the app. Encrypt remote backups, restrict operator access and test restoration on an isolated network before re-enabling devices.

Proposed pilot schedules, subject to operator approval: keep receipts at least 30 days and longer than the supported retry window, audit metadata 180 days and backup generations 30 days. Disable principals immediately. Purge expired tokens and invitations daily. Archive cases first, then apply a documented purge request and any hold across source text, projections, grades, votes, receipts and unpinned bytes. The backup expiry window determines the final removal date. Keep only minimal deletion evidence. Reapply deletions and revocations after a historical restore.

**Recovery acceptance.** Verify all ready objects and pins against the manifest, compare case and account mappings, confirm one pending handoff per case, rebuild projections, and exercise access with two isolated workspaces. Fail closed on missing bytes or authorization mismatches. Quarantine and alert on drift. Only an operator can reopen writes after the recovery checks pass.
