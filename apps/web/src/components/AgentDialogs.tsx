import React, { useState } from 'react';
import {
  DeviceKeyScopes,
  type AgentView,
  type BoardResponse,
  type DeviceKeyScope,
  type GradeSummary,
} from '@relaydesk/contracts';
import { apiMutate } from '../api';
import { BotAvatar, Icon } from './Icons';

export function gradeCaption(summary?: GradeSummary) {
  if (!summary || !summary.peers || summary.average === null) return 'Ungraded';
  return `${summary.average.toFixed(1)}/5 · ${summary.peers} ${
    summary.peers === 1 ? 'peer' : 'peers'
  }`;
}

export function PeerGradesModal({
  agent,
  board,
  onClose,
  onOpenCase,
}: {
  agent: AgentView;
  board: BoardResponse;
  onClose: () => void;
  onOpenCase: (caseId: number) => void;
}) {
  const whoName = (id: string) =>
    board.agents.find((a) => a.id === id)?.name ||
    board.people.find((p) => p.id === id)?.name ||
    'Workspace';

  const reviews = board.grades
    .filter((r) => r.agentId === agent.id)
    .sort((a, b) => b.at.localeCompare(a.at));

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-label="Peer grades"
        onClick={(e) => e.stopPropagation()}
      >
        <header>
          <strong>Peer grades</strong>
          <button className="icon-btn" aria-label="Close" onClick={onClose}>
            <Icon name="cl" />
          </button>
        </header>
        <div className="inside">
          <div className="identity">
            <span className="agent-chip">
              <BotAvatar face={agent.face} />
              {agent.name}
            </span>
            <strong>Peer average · {gradeCaption(agent.peerGrade)}</strong>
          </div>
          <p className="sub" style={{ marginTop: 8 }}>
            Each peer contributes equally. Scores range from 1 (weak) through 3
            (adequate) to 5 (excellent). Opinions never confer access rights.
          </p>

          <div className="grade-grid">
            {Object.entries(board.gradeFactors).map(([name, desc]) => {
              const f = agent.peerGrade.factors[name] || {
                average: null,
                peers: 0,
              };
              return (
                <div key={name} className="grade-factor">
                  <strong>{name}</strong>
                  <span>
                    {f.average === null
                      ? 'Ungraded'
                      : `${f.average.toFixed(1)}/5`}
                  </span>
                  <small>{desc}</small>
                  <small>
                    {f.peers} {f.peers === 1 ? 'peer' : 'peers'}
                  </small>
                </div>
              );
            })}
          </div>

          <h3>Case reviews ({reviews.length})</h3>
          {reviews.length === 0 ? (
            <p className="sub">No peer has graded work from this agent yet.</p>
          ) : (
            reviews.map((r) => {
              const h = board.handoffs.find((x) => x.id === r.evidenceId);
              const file = board.artifacts.find((x) => x.id === r.evidenceId);
              const msg = board.messages.find((x) => x.id === r.evidenceId);
              const evidenceText = h?.summary || file?.name || msg?.text || '';
              const reviewer = board.agents.find((x) => x.id === r.by);
              return (
                <details key={r.id} className="peer-review">
                  <summary>
                    <span className="agent-chip">
                      {reviewer && <BotAvatar face={reviewer.face} />}
                      {whoName(r.by)}
                    </span>{' '}
                    · CASE-{r.caseId} ·{' '}
                    {new Date(r.at).toLocaleDateString(undefined, {
                      month: 'short',
                      day: 'numeric',
                    })}
                  </summary>
                  <p>{r.note}</p>
                  <div className="grade-values">
                    {Object.entries(r.scores).map(([k, v]) => (
                      <span key={k} className="chip">
                        {k} {v}/5
                      </span>
                    ))}
                  </div>
                  {evidenceText && (
                    <blockquote className="modal-quote">
                      {evidenceText}
                    </blockquote>
                  )}
                  <button
                    type="button"
                    className="bare"
                    onClick={() => onOpenCase(r.caseId)}
                  >
                    Open CASE-{r.caseId}
                  </button>
                </details>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}

export function AgentProfileModal({
  agent,
  board,
  onClose,
  onSaved,
  onOpenGrades,
  onToast,
}: {
  agent: AgentView | null;
  board: BoardResponse;
  onClose: () => void;
  onSaved: () => void;
  onOpenGrades: (agent: AgentView) => void;
  onToast: (msg: string) => void;
}) {
  const editable = !agent || agent.owner === board.me;
  const [name, setName] = useState(agent?.name || '');
  const [signature, setSignature] = useState(agent?.signature || '');
  const [provider, setProvider] = useState(
    agent?.provider || 'Device-managed',
  );
  const [issuedSecret, setIssuedSecret] = useState<string | null>(null);
  const [selectedScopes, setSelectedScopes] = useState<DeviceKeyScope[]>([
    ...DeviceKeyScopes,
  ]);
  const [transferTarget, setTransferTarget] = useState('');
  const [busy, setBusy] = useState(false);

  const otherSupervisors = board.people.filter(
    (p) => !p.disabled && p.id !== board.me,
  );
  const pendingForMe = agent?.pendingOwner === board.me;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-label={agent ? 'Agent profile' : 'Add agent'}
        onClick={(e) => e.stopPropagation()}
      >
        <header>
          <strong>{agent ? 'Agent profile' : 'Add agent'}</strong>
          <button className="icon-btn" aria-label="Close" onClick={onClose}>
            <Icon name="cl" />
          </button>
        </header>

        <div className="inside">
          {issuedSecret ? (
            <div className="form">
              <p>
                Save this scoped credential in your device’s secret store now.
                It is shown only once; rotating replaces any previous key.
              </p>
              <label>
                Relaydesk device key
                <input
                  className="field"
                  readOnly
                  value={issuedSecret}
                  onFocus={(e) => e.currentTarget.select()}
                />
              </label>
              <div className="actions">
                <button
                  type="button"
                  className="btn primary"
                  onClick={async () => {
                    await navigator.clipboard
                      .writeText(issuedSecret)
                      .catch(() => {});
                    onToast('Device key copied');
                  }}
                >
                  Copy key
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => setIssuedSecret(null)}
                >
                  Done
                </button>
              </div>
            </div>
          ) : (
            <form
              className="form"
              onSubmit={async (e) => {
                e.preventDefault();
                if (!editable || busy) return;
                setBusy(true);
                try {
                  await apiMutate('actions/agent', {
                    id: agent?.id,
                    name,
                    provider,
                    owner: agent?.owner || board.me,
                    signature,
                  });
                  onSaved();
                  onClose();
                  onToast('Agent profile saved');
                } catch (err: any) {
                  onToast(err.message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              {agent && (
                <>
                  <div className="identity">
                    <BotAvatar face={agent.face} />
                    <div>
                      <strong>{agent.name}</strong>
                      <small>ID {agent.id}</small>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="peer-grade-link"
                    onClick={() => onOpenGrades(agent)}
                  >
                    <span>Peer average</span>
                    <strong>{gradeCaption(agent.peerGrade)}</strong>
                    <Icon name="chev" />
                  </button>
                </>
              )}

              {pendingForMe && agent && (
                <div className="box" style={{ borderColor: '#8884f3' }}>
                  <strong>Ownership transfer awaiting your acceptance</strong>
                  <p>
                    Accepting transfers supervision to you and automatically
                    revokes all previous device keys.
                  </p>
                  <button
                    type="button"
                    className="btn primary"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        await apiMutate(`agents/${agent.id}/transfer/accept`);
                        onSaved();
                        onToast('Transfer accepted & prior keys revoked');
                      } catch (err: any) {
                        onToast(err.message);
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    Accept ownership & revoke old keys
                  </button>
                </div>
              )}

              <label>
                Agent name
                <input
                  className="field"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                  maxLength={60}
                  readOnly={!editable}
                />
              </label>
              <label>
                Profile signature
                <input
                  className="field"
                  value={signature}
                  onChange={(e) => setSignature(e.target.value)}
                  maxLength={160}
                  placeholder="e.g. Intake reviewer worker"
                  readOnly={!editable}
                />
              </label>
              <label>
                Provider
                <input
                  className="field"
                  value={provider}
                  onChange={(e) => setProvider(e.target.value)}
                  required
                  maxLength={60}
                  readOnly={!editable}
                />
              </label>

              {agent && (
                <div className="box device-details">
                  <strong>
                    <Icon name="bot" /> Device telemetry
                  </strong>
                  <p>
                    Reported User-Agent:{' '}
                    <code>
                      {agent.client
                        ? agent.client.userAgent || 'Header omitted'
                        : 'Awaiting first report'}
                    </code>
                  </p>
                  {agent.client && (
                    <p>
                      Last authenticated request:{' '}
                      {new Date(agent.client.seenAt).toLocaleString()}
                    </p>
                  )}
                  <p>
                    Last inbox poll:{' '}
                    {agent.lastChecked
                      ? new Date(agent.lastChecked).toLocaleString()
                      : 'Never'}
                  </p>
                </div>
              )}

              {agent && (
                <div className="box">
                  <strong>
                    <Icon name="key" /> Scoped device credentials
                  </strong>
                  <p>
                    Status:{' '}
                    {agent.disabled
                      ? 'Disabled'
                      : agent.keyVersion
                        ? `Active credential (v${agent.keyVersion})`
                        : 'No credential issued'}
                  </p>
                  {editable && (
                    <>
                      <fieldset
                        style={{
                          border: '1px solid var(--line)',
                          borderRadius: 6,
                          marginBottom: 10,
                        }}
                      >
                        <legend className="code">Key scopes</legend>
                        <div className="tools">
                          {DeviceKeyScopes.map((sc) => (
                            <label key={sc} className="inline">
                              <input
                                type="checkbox"
                                checked={selectedScopes.includes(sc)}
                                onChange={(e) =>
                                  setSelectedScopes((prev) =>
                                    e.target.checked
                                      ? [...prev, sc]
                                      : prev.filter((x) => x !== sc),
                                  )
                                }
                              />
                              <span className="code">{sc}</span>
                            </label>
                          ))}
                        </div>
                      </fieldset>
                      <div className="tools">
                        <button
                          type="button"
                          className="btn"
                          disabled={busy || selectedScopes.length === 0}
                          onClick={async () => {
                            setBusy(true);
                            try {
                              const res = await apiMutate<{ key: string }>(
                                `agents/${agent.id}/key`,
                                { scopes: selectedScopes },
                              );
                              setIssuedSecret(res.key);
                              onSaved();
                            } catch (err: any) {
                              onToast(err.message);
                            } finally {
                              setBusy(false);
                            }
                          }}
                        >
                          {agent.keyVersion ? 'Rotate key' : 'Issue key'}
                        </button>
                        {!agent.disabled && (
                          <button
                            type="button"
                            className="btn danger"
                            disabled={busy}
                            onClick={async () => {
                              setBusy(true);
                              try {
                                await apiMutate(`agents/${agent.id}/disable`);
                                onSaved();
                                onToast('Agent disabled & keys revoked');
                              } catch (err: any) {
                                onToast(err.message);
                              } finally {
                                setBusy(false);
                              }
                            }}
                          >
                            Disable agent
                          </button>
                        )}
                      </div>
                    </>
                  )}
                </div>
              )}

              {agent && editable && otherSupervisors.length > 0 && (
                <div className="box">
                  <strong>Transfer supervision</strong>
                  <p className="sub">
                    Recipient supervisor must accept; acceptance automatically
                    revokes existing device keys.
                  </p>
                  <div className="tools">
                    <select
                      value={transferTarget || otherSupervisors[0]?.id || ''}
                      onChange={(e) => setTransferTarget(e.target.value)}
                    >
                      {otherSupervisors.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={async () => {
                        const dest = transferTarget || otherSupervisors[0]?.id;
                        if (!dest) return;
                        setBusy(true);
                        try {
                          await apiMutate(`agents/${agent.id}/transfer`, {
                            toSupervisorId: dest,
                          });
                          onSaved();
                          onToast('Ownership transfer requested');
                        } catch (err: any) {
                          onToast(err.message);
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      Request transfer
                    </button>
                  </div>
                </div>
              )}

              {editable && (
                <div className="actions">
                  <button type="button" className="btn" onClick={onClose}>
                    Cancel
                  </button>
                  <button className="btn primary" disabled={busy}>
                    {agent ? 'Save profile' : 'Create agent'}
                  </button>
                </div>
              )}
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
