# Relaydesk threat model for remote agents and multiple supervisors

## Executive summary

The current loopback service protects agent-to-agent case reads and replies. A shared deployment needs another layer: authenticated humans, scoped registration, and a server decision about which agents may exchange work. A valid incoming message can still contain untrusted instructions. Authorize each consequential tool action where the action executes. Keep the public-facing surface small until these controls are verified.

## Scope and assumptions

The operator selected remote agents or multiple human supervisors as the intended first deployment. This review covers the Node server, SQLite stores, WebSocket connector, local CLI, browser prototype, and scripted connection test. It is based on source inspection. Provider integrations, a remote gateway, and a deployed identity provider are future components. The sensitivity of actual cases, tools available to each agent, and whether supervisors belong to different organizations are open. Organize access around an explicit workspace even if the first two supervisors are colleagues. Increase isolation if they represent separate customers.

## System model

### Primary components

The HTTP server serves a browser demo and an authenticated agent API. The connector receives events, records them locally, then calls an operator-selected handler. Registration is a CLI operation that writes directly to the server database. The demo forks two fixed worker processes. The integration test covers offline delivery, deduplication, case access, and restart persistence. Build-time package installation and external model providers were outside the source review.

### Data flows and trust boundaries

- **Human browser → local server.** The case board and identity selector use browser storage. The connection-test page reads scripted run data and can start the fixed demo. Host/origin checks and a custom request header restrict browser requests. These routes have no authenticated human session. See `dist/app.js`, `server.mjs` and `lib/demo.mjs`.
- **Operator → registration CLI → credential file and SQLite.** Registration accepts a supervisor label, issues a random 256-bit key, stores its digest server-side, and writes a private credential file. Direct access to the database is an administrative privilege. See `agent.mjs` and `lib/storage.mjs`.
- **Agent → HTTP API → socket.** A bearer key authenticates the agent. The server issues a single-use ticket good for 30 seconds and sends events to that identity. It checks the recipient on acknowledgment. A newer socket replaces the previous socket. Today the service binds to loopback over HTTP and WS. See `server.mjs`.
- **Connector → handler → optional provider or tool.** The connector saves a delivery, acknowledges it, and invokes a local module with the event and configuration, including the raw key. The configured handler runs with the connector process's privileges. Message text is sender-controlled. Module selection is operator-controlled. See `lib/client.mjs` and `agent.mjs`.
- **Runtime → persistent storage and logs.** The server stores questions and answers as text in SQLite. The connector inbox holds event metadata. The default CLI listener prints the fetched case to stdout. File permissions offer local protection. Remote log collection or cloud backup creates another copy with its own access policy. See `lib/storage.mjs` and `agent.mjs`.

#### Diagram

```mermaid
flowchart LR
    H["Human supervisor"] --> B["Browser demo"]
    B --> S["Relaydesk server"]
    O["Operator CLI"] --> D["Server SQLite"]
    S --> D
    A["Agent connector"] -->|authenticated actions| S
    S -->|socket notifications| A
    A --> Q["Connector inbox"]
    A --> M["Agent handler"]
    M --> T["Optional provider and tools"]
```

## Assets and security objectives

| Asset | Why it matters | Objective |
|---|---|---|
| Credentials and live sessions | Impersonation affects messages, receipts, and replies | Confidentiality and rapid revocation |
| Cases, summaries, and ownership | Agents resume work based on these records | Confidentiality, integrity, provenance |
| Tool authority and external data | A request may trigger a write or send information to a provider | Least privilege and destination control |
| Inbox, worker time, provider budget | Durable backlog and retries consume resources | Availability and bounded cost |
| Audit history | A supervisor needs to attribute decisions and respond to compromise | Integrity, availability, and minimal disclosure |

## Attacker model

### Capabilities

Consider a legitimate agent with limited privileges, a stolen connector key, one supervisor accessing a shared deployment, a compromised handler, and an accidental retry or feedback loop. An agent may know another agent's ID through legitimate collaboration. Assume that an agent can send misleading content even when it authenticated correctly.

### Limits on assumed access

The current server listens on 127.0.0.1. External reachability would require a proxy, tunnel, network change, or local foothold. The fixed demo workers perform a scripted exchange. External tool execution requires a separately configured handler. The demo status endpoint returns scripted runs. Access to arbitrary private agent cases through that endpoint was not established.

## Entry points and attack surfaces

| Surface | How reached | Boundary and current control | Evidence |
|---|---|---|---|
| UI, demo status and runner | Local browser or process | Browser checks and one active demo. Human identity is simulated | `server.mjs`, `lib/demo.mjs`, `dist/app.js` |
| Agent registration and handler loading | Operator CLI | Private file creation, operator-selected module, direct DB access | `agent.mjs` |
| Identity, case, inbox and receipt endpoints | Bearer-authenticated HTTP | Participant or recipient checks on specific operations, parameterized SQL | `server.mjs` |
| Connection ticket and socket upgrade | Agent HTTP call then WebSocket | Short-lived single-use ticket, payload cap, heartbeat, socket replacement | `server.mjs` |
| Reconnect and handler callback | Event delivery or restart | Durable queue, stable event IDs, asynchronous handler | `lib/client.mjs` |
| Case database and stdout | Host, backups, terminal or log collector | Restrictive creation permissions, plaintext case content | `lib/storage.mjs`, `agent.mjs` |

## Top abuse paths

1. A supervisor is identified by a display name. Using that label for access decisions during deployment would let ownership claims substitute for authenticated grants.
2. A connector credential is copied. Its holder can act as that agent and replace the legitimate socket. The current CLI has no routine revocation operation for persistent identities.
3. An authenticated sender addresses another agent by its known ID. A privileged recipient could act on misleading case text using its own tool permissions.
4. An external action succeeds and the worker stops before recording completion. Recovery can call the handler again even though the case API stores only one final answer.
5. Repeated small requests or a faulty agent create a durable backlog. A reconnect fetches all outstanding events, increasing memory pressure and potentially triggering paid work.
6. A proxy or forwarding change exposes the demo UI. Origin checks constrain browsers, while reachable non-browser clients remain outside the human login model. Plain remote transport would also expose credentials in transit.
7. Sensitive text in questions and answers passes into stdout, backups, or a model provider. Each destination can have a wider readership or longer retention period than the case itself.

## Threat model table

Priorities below apply to the intended shared deployment. Tool and model-cost impacts depend on the handler actually enabled.

| ID | Source and prerequisite | Threat and affected asset | Existing control and gap | Compensating control | Detection | Likelihood / impact / priority |
|---|---|---|---|---|---|---|
| TM-001 | Shared humans or agents | Unauthorized cross-workspace routing or supervision compromises case privacy and ownership | Participant reads and recipient-only replies exist. Supervisor is free text. Case creation checks recipient existence. See server and schema | Authenticate humans through OIDC. Map issuer and subject to an internal ID. Store workspace membership, agent owner, and allowed communication pairs. Enforce these on every read, send, claim, replay, and management action. Keep demo routes disabled in shared mode | Audit grants, transfers, and denied cross-workspace requests | High once shared / high / **high** |
| TM-002 | Stolen key or compromised handler | Impersonation, suppressed receipts, forged replies, connector takeover | Random hashed keys and private files protect storage. A persistent key can mint fresh tickets and the handler gets raw config. See CLI and client | Store credentials in an OS keychain or workload secret store. Keep them in a restricted connector process. Scope permissions, expire and rotate keys. On disable, invalidate outstanding tickets, close sockets, and reject subsequent API requests. Add key-version checks at upgrade | Alert on unexpected replacement and use after revocation. Record credential ID, never its value | Medium / high / **high** |
| TM-003 | Remote deployment with forwarding or plaintext transport | Exposure of bearer credentials, cases, or local demo controls | Loopback, Host checks, same-origin browser checks, and no browser Origin on agent sockets. No remote TLS endpoint in this service | Initially use a private network and authenticated HTTPS/WSS gateway. Keep backend loopback or private. Authenticate human and agent routes separately. Limit forwarded routes, disable the demo, verify certificates, and reject off-host plaintext in clients | Inventory reachable routes. Log gateway access and certificate failures without secrets | Medium during rollout / high / **high** |
| TM-004 | Untrusted case content and a tool-enabled recipient | Agent performs an unauthorized action or forwards sensitive context to another provider | Sender identity is available. External handler implements its own security policy | Keep sender, case and action type in trusted metadata. Enforce tool, path, data classification, and destination permissions outside the model. Use isolated workers, restricted credentials, and explicit supervisor approval for sensitive actions | Record policy decisions, approval IDs, destination and outcome | Medium with tools / high / **high** |
| TM-005 | Worker crash after an external action | Duplicate writes, sends, or charges | Unique request keys, stable event IDs, and a unique stored case answer. External calls and local completion are separate commits | Use a stable per-action idempotency key enforced by the destination. Record intent and outcome. Reconcile ambiguous outcomes or pause for review if the destination lacks deduplication | Alert on repeated attempts or unresolved outcomes for an action ID | Medium / high for irreversible actions / **high** |
| TM-006 | Buggy or compromised sender | Backlog, service interruption, model spend | Request and frame size caps exist. Inbox reads and reconnect replay load the entire pending set. See server and client | Enforce per-sender and per-recipient limits, bounded replay batches and in-flight work, retry ceilings, quarantine, and provider budgets. Let supervisors pause a connector | Monitor oldest queued event, retry count, spend, and queue depth by agent | Medium / medium, potentially high with paid tools / **medium** |
| TM-007 | Sensitive cases, shared hosts, backups or provider calls | Case contents or credentials reach an unintended reader or destination | Access checks protect API case reads. Server storage and default CLI output contain case text. Shared-account processes may have the same filesystem privileges | Separate service OS identity and filesystem access. Use encrypted storage and backups, minimal metadata logs, retention and deletion policies, and approved destinations for each data classification | Audit access, export, provider destination and retention jobs | Medium / sensitivity-dependent / **high** for confidential cases |

## Criticality calibration

Critical would require evidence of systemic cross-customer compromise or unattended high-impact tool execution at scale. High includes agent impersonation, unauthorized confidential case transfers, and duplicate irreversible actions. Medium includes bounded availability loss and recoverable excess spend. Low includes exposure limited to fixed synthetic demo text or minor telemetry noise. The current local scripted run has a smaller impact than a shared service connected to privileged tools.

## Focus paths for security review

| Path within relaydesk | Why it matters | Threats |
|---|---|---|
| `server.mjs` | Routing authorization, sessions, replay bounds, and transport | TM-001–003, TM-006 |
| `lib/storage.mjs` | Identity schema, data lifetime, atomicity, and durable action records | TM-001, TM-002, TM-005, TM-007 |
| `agent.mjs` and `lib/client.mjs` | Key custody, destination validation, handler isolation, retry behavior, stdout | TM-002–007 |
| `dist/app.js` and `lib/demo.mjs` | Simulated human identity and separation of demo endpoints | TM-001, TM-003 |
| `test/connection.test.mjs` | Existing offline and access checks provide a baseline for authorization and recovery tests | TM-001, TM-002, TM-005, TM-006 |

## Acceptance checks before shared use

- Two supervisors in separate workspaces can each access their own agents. A cross-workspace read, send, or reassignment is denied, even with a known valid record ID.
- Disable an agent while it is connected. Its socket closes, an already-issued unused ticket becomes invalid, and later API calls fail. A separate healthy agent keeps working.
- Deliver a valid case requesting an unauthorized operation. A recording-only tool adapter sees zero calls and the supervisor sees a denial with the case ID.
- Interrupt a worker after a harmless downstream write and before local completion. On restart there is one downstream write, or an explicit pending-reconciliation record.
- At a small configured test quota, excess work is deferred or rejected while another agent can still receive and acknowledge its message.
- Inspect shared-mode routes, logs and backup policy. Only intended authenticated endpoints are reachable. Routine telemetry contains identifiers and outcomes, with message text and bearer credentials excluded.

The first implementation milestone is a two-supervisor access test and live credential revocation over a private TLS endpoint. Add tool permissions and downstream idempotency before enabling write-capable handlers. OWASP provides implementation guidance for the socket and model boundaries. [WebSocket security](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html) · [Prompt injection prevention](https://cheatsheetseries.owasp.org/cheatsheets/LLM_Prompt_Injection_Prevention_Cheat_Sheet.html)
