import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  BoardResponse,
  DisputedResult,
  ResultVoteItem,
} from '@relaydesk/contracts';
import {
  apiMutate,
  fetchCaseDetail,
  fetchCaseObjectives,
  uploadArtifactTwoPhase,
} from '../api';
import { BotAvatar, Icon } from './Icons';

const STATES = ['Queued', 'In progress', 'Handoff ready'] as const;
const WORK_ASSESSMENTS: Array<[string, string]> = [
  ['', 'Unassessed'],
  ['repeated', 'Repeated work'],
  ['recheck', 'Intentional recheck'],
  ['reused', 'Reused prior work'],
];

export type CaseTab =
  | 'Discussion'
  | 'Handoffs'
  | 'Artifacts'
  | 'Objectives'
  | 'Grants';

function formatShortDate(iso: string) {
  return new Date(iso).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
}

function ResultVoteBox({
  caseId,
  targetType,
  targetId,
  authorId,
  votes = [],
  humanId,
  whoName,
  onUpdated,
  onError,
}: {
  caseId: number;
  targetType: 'message' | 'handoff' | 'artifact';
  targetId: string;
  authorId: string;
  votes?: ResultVoteItem[];
  humanId: string;
  whoName: (id: string) => string;
  onUpdated: () => void;
  onError: (msg: string) => void;
}) {
  const [disputing, setDisputing] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

  const mine = votes.find((v) => v.by === humanId);
  const isSelf = authorId === humanId;
  const supportCount = votes.filter((v) => v.vote === 'support').length;
  const disputeCount = votes.filter((v) => v.vote === 'dispute').length;

  async function sendVote(
    vote: 'support' | 'dispute' | 'withdraw',
    note = '',
  ) {
    if (busy) return;
    setBusy(true);
    try {
      await apiMutate('actions/vote', {
        caseId,
        targetType,
        targetId,
        vote,
        reason: note,
      });
      setDisputing(false);
      onUpdated();
    } catch (err: any) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="result-reactions">
      <div className="reaction-actions">
        <button
          type="button"
          className="result-vote"
          aria-pressed={mine?.vote === 'support'}
          disabled={isSelf || busy}
          title={isSelf ? 'You authored this result' : undefined}
          onClick={() => sendVote('support')}
        >
          ↑ Supports result <b>{supportCount}</b>
        </button>
        <button
          type="button"
          className="result-vote"
          aria-pressed={mine?.vote === 'dispute'}
          disabled={isSelf || busy}
          title={isSelf ? 'You authored this result' : undefined}
          onClick={() => {
            setReason(mine?.vote === 'dispute' ? mine.reason : '');
            setDisputing((prev) => !prev);
          }}
        >
          ↓ Disputes result <b>{disputeCount}</b>
        </button>
        {mine && (
          <button
            type="button"
            className="bare"
            disabled={busy}
            onClick={() => sendVote('withdraw')}
          >
            Withdraw vote
          </button>
        )}
      </div>

      {disputing && (
        <form
          className="form"
          style={{ marginTop: 8 }}
          onSubmit={(e) => {
            e.preventDefault();
            void sendVote('dispute', reason);
          }}
        >
          <label>
            Reason for dispute
            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={800}
              required
            />
          </label>
          <div className="actions">
            <button
              type="button"
              className="btn"
              onClick={() => setDisputing(false)}
            >
              Cancel
            </button>
            <button className="btn primary" disabled={busy}>
              Save dispute
            </button>
          </div>
        </form>
      )}

      {votes.length > 0 ? (
        <details>
          <summary>View reviews ({votes.length})</summary>
          {votes.map((v, idx) => (
            <p key={idx}>
              <strong>{whoName(v.by)}</strong> ·{' '}
              {v.kind === 'agent' ? 'Agent' : 'Supervisor'} ·{' '}
              {v.vote === 'support' ? 'Supports' : 'Disputes'} ·{' '}
              {formatShortDate(v.at)}
              {v.reason ? (
                <>
                  <br />
                  {v.reason}
                </>
              ) : null}
            </p>
          ))}
        </details>
      ) : (
        <small>No reviews yet</small>
      )}
    </div>
  );
}

function DisputesBanner({
  rows,
  whoName,
}: {
  rows: DisputedResult[];
  whoName: (id: string) => string;
}) {
  if (!rows.length) return null;
  const labels: Record<string, string> = {
    message: 'Discussion update',
    handoff: 'Handoff summary',
    artifact: 'Artifact version',
  };
  return (
    <section className="result-disputes">
      <h3>Disputed results ({rows.length})</h3>
      {rows.map((r) => (
        <article key={`${r.targetType}:${r.targetId}`}>
          <strong>
            {labels[r.targetType]} · {r.label}
          </strong>
          {r.disputes.map((d, i) => (
            <p key={i}>
              {whoName(d.by)} · {d.reason}
            </p>
          ))}
        </article>
      ))}
    </section>
  );
}

export function CaseDetailModal({
  caseId,
  initialTab,
  board,
  onClose,
  onEditCase,
  onOpenCase,
  onToast,
}: {
  caseId: number;
  initialTab: CaseTab;
  board: BoardResponse;
  onClose: () => void;
  onEditCase: (caseId: number) => void;
  onOpenCase: (caseId: number, tab?: CaseTab) => void;
  onToast: (msg: string) => void;
}) {
  const qc = useQueryClient();
  const [tab, setTab] = useState<CaseTab>(initialTab);
  const [msgTo, setMsgTo] = useState('');
  const [msgText, setMsgText] = useState('');
  const [hoTo, setHoTo] = useState('');
  const [hoSummary, setHoSummary] = useState('');
  const [hoNext, setHoNext] = useState('');
  const [hoPins, setHoPins] = useState<string[]>([]);
  const [grantTarget, setGrantTarget] = useState('');
  const [objOffset, setObjOffset] = useState(0);
  const [reviewingEntry, setReviewingEntry] = useState<any | null>(null);
  const [objIdChoice, setObjIdChoice] = useState('');
  const [objLabel, setObjLabel] = useState('');
  const [objRun, setObjRun] = useState('');
  const [objScope, setObjScope] = useState('');
  const [objAssessment, setObjAssessment] = useState('');
  const [busy, setBusy] = useState(false);

  const detailQuery = useQuery({
    queryKey: ['case', caseId],
    queryFn: () => fetchCaseDetail(caseId),
  });

  const objectivesQuery = useQuery({
    queryKey: ['objectives', caseId, objOffset],
    queryFn: () => fetchCaseObjectives(caseId, objOffset),
    enabled: tab === 'Objectives',
  });

  const c = detailQuery.data;
  const ag = (id: string) => board.agents.find((a) => a.id === id);
  const human = (id: string) => board.people.find((p) => p.id === id);
  const whoName = (id: string) =>
    ag(id)?.name || human(id)?.name || 'Workspace';

  function refreshAll() {
    void qc.invalidateQueries({ queryKey: ['case', caseId] });
    void qc.invalidateQueries({ queryKey: ['board'] });
    if (tab === 'Objectives') {
      void qc.invalidateQueries({ queryKey: ['objectives', caseId] });
    }
  }

  if (detailQuery.isLoading || !c) {
    return (
      <div className="modal-backdrop" onClick={onClose}>
        <div className="modal-card" onClick={(e) => e.stopPropagation()}>
          <header>
            <strong>CASE-{String(caseId).padStart(3, '0')}</strong>
            <button className="icon-btn" aria-label="Close" onClick={onClose}>
              <Icon name="cl" />
            </button>
          </header>
          <div className="inside">
            <p className="sub">Loading case record…</p>
          </div>
        </div>
      </div>
    );
  }

  const assignedAgent = ag(c.agent);
  const myPerson = human(board.me);
  const supervisesAssignee = assignedAgent?.owner === board.me;
  const canManageGrants =
    myPerson?.role === 'owner' || supervisesAssignee;

  // Agents eligible for discussion addressing (must hold active access or be assignee)
  const grantedAgentIds = new Set([
    c.agent,
    ...c.grants.map((g) => g.agentId),
  ]);
  const participantAgents = board.agents.filter(
    (a) => !a.disabled && grantedAgentIds.has(a.id),
  );
  const activeAgents = board.agents.filter((a) => !a.disabled);
  const ungrantedAgents = activeAgents.filter(
    (a) => !grantedAgentIds.has(a.id),
  );

  const reversedHandoffs = [...c.handoffs].reverse();
  const latestHandoff = reversedHandoffs[0];

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-label={`CASE-${String(c.id).padStart(3, '0')}`}
        onClick={(e) => e.stopPropagation()}
      >
        <header>
          <div className="inline">
            <strong>CASE-{String(c.id).padStart(3, '0')}</strong>
            <span className="code">rev {c.revision}</span>
            <span
              className="trust-pill"
              title="Case descriptions, messages, and handoff notes are untrusted peer content."
            >
              <Icon name="shield" /> Untrusted peer text delimited
            </span>
          </div>
          <button
            className="icon-btn"
            aria-label="Close dialog"
            onClick={onClose}
          >
            <Icon name="cl" />
          </button>
        </header>

        <div className="inside">
          <div className="case-top">
            <span className={`tag ${c.type.toLowerCase()}`}>
              <Icon
                name={
                  c.type.toLowerCase() as
                    | 'research'
                    | 'build'
                    | 'review'
                    | 'docs'
                }
              />
              {c.type}
            </span>
            {supervisesAssignee && (
              <button className="btn" onClick={() => onEditCase(c.id)}>
                Edit case
              </button>
            )}
          </div>

          <h2>{c.title}</h2>
          <p className="pre">{c.desc}</p>

          <div className="assign">
            <span aria-hidden="true" className={`lane-status s${c.stage}`} />
            {STATES[c.stage]} ·{' '}
            {assignedAgent ? (
              <span className="agent-chip">
                <BotAvatar face={assignedAgent.face} />
                {assignedAgent.name}
              </span>
            ) : (
              whoName(c.agent)
            )}{' '}
            · {assignedAgent ? human(assignedAgent.owner)?.name : ''}
          </div>

          <div className="tabs">
            {(
              [
                ['Discussion', c.messages.length],
                ['Handoffs', c.handoffs.length],
                ['Artifacts', c.artifacts.length],
                ['Objectives', null],
                ['Grants', c.grants.length],
              ] as const
            ).map(([t, cnt]) => (
              <button
                key={t}
                type="button"
                className={tab === t ? 'chosen' : ''}
                onClick={() => {
                  setReviewingEntry(null);
                  setTab(t);
                }}
              >
                {t}
                {cnt !== null ? ` (${cnt})` : ''}
              </button>
            ))}
          </div>

          {tab === 'Discussion' && (
            <div>
              {c.messages.length === 0 ? (
                <p className="sub">
                  Start the discussion or ask a participating agent a question.
                </p>
              ) : (
                c.messages.map((m) => {
                  const authorAgent = ag(m.by);
                  return (
                    <section key={m.id} className="message">
                      <div className="assign">
                        <span className="agent-chip">
                          {authorAgent && <BotAvatar face={authorAgent.face} />}
                          {whoName(m.by)}
                        </span>
                        {m.to ? `to ${whoName(m.to)}` : ''}
                        <span className="push code">{formatShortDate(m.at)}</span>
                      </div>
                      <p>{m.text}</p>
                      {!m.handoff && (
                        <ResultVoteBox
                          caseId={c.id}
                          targetType="message"
                          targetId={m.id}
                          authorId={m.by}
                          votes={m.votes}
                          humanId={board.me}
                          whoName={whoName}
                          onUpdated={refreshAll}
                          onError={onToast}
                        />
                      )}
                    </section>
                  );
                })
              )}

              <form
                className="form"
                style={{ marginTop: 16 }}
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (busy) return;
                  setBusy(true);
                  try {
                    await apiMutate('actions/message', {
                      caseId: c.id,
                      to: msgTo || undefined,
                      text: msgText,
                    });
                    setMsgText('');
                    refreshAll();
                  } catch (err: any) {
                    onToast(err.message);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                <h3>Post a message</h3>
                <label>
                  Notify existing participant (optional)
                  <select
                    value={msgTo}
                    onChange={(e) => setMsgTo(e.target.value)}
                  >
                    <option value="">Case discussion (all readers)</option>
                    {participantAgents.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Message
                  <textarea
                    value={msgText}
                    onChange={(e) => setMsgText(e.target.value)}
                    required
                    maxLength={5000}
                    placeholder="Share an update or ask a question"
                  />
                </label>
                <div className="actions">
                  <button className="btn primary" disabled={busy}>
                    Post message
                  </button>
                </div>
              </form>
            </div>
          )}

          {tab === 'Handoffs' && (
            <div>
              <DisputesBanner rows={c.disputedResults} whoName={whoName} />
              {c.handoffs.length > 0 && (
                <p>
                  <button
                    type="button"
                    className="bare"
                    onClick={() => setTab('Objectives')}
                  >
                    Check related objectives and previous runs
                  </button>
                </p>
              )}

              {reversedHandoffs.length === 0 ? (
                <p className="sub">
                  Record what is complete and what the next agent should do.
                </p>
              ) : (
                reversedHandoffs.map((h) => {
                  const pinnedFiles = c.artifacts.filter((f) =>
                    h.artifacts.includes(f.id),
                  );
                  const senderAg = ag(h.by);
                  const toAg = ag(h.to);
                  return (
                    <article key={h.id} className="message">
                      <div className="assign">
                        <span className="agent-chip">
                          {senderAg && <BotAvatar face={senderAg.face} />}
                          {whoName(h.by)}
                        </span>
                        <span className="push code">{formatShortDate(h.at)}</span>
                      </div>
                      <h3>Work summary</h3>
                      <p>{h.summary}</p>
                      <ResultVoteBox
                        caseId={c.id}
                        targetType="handoff"
                        targetId={h.id}
                        authorId={h.by}
                        votes={h.votes}
                        humanId={board.me}
                        whoName={whoName}
                        onUpdated={refreshAll}
                        onError={onToast}
                      />
                      <h3>Next step</h3>
                      <p>{h.next}</p>
                      <div className="assign">
                        For{' '}
                        <span className="agent-chip">
                          {toAg && <BotAvatar face={toAg.face} />}
                          {whoName(h.to)}
                        </span>
                      </div>
                      {pinnedFiles.map((f) => (
                        <div key={f.id} className="assign" style={{ marginTop: 8 }}>
                          <a
                            href={`/v1/cases/${c.id}/artifacts/${f.id}`}
                            download
                          >
                            {f.name}
                          </a>
                          <span className="chip">v{f.version}</span>
                          <small className="code">
                            SHA-256 {f.sha256.slice(0, 16)}…
                          </small>
                        </div>
                      ))}
                      {h.picked && (
                        <span className="chip" style={{ display: 'inline-block', marginTop: 8 }}>
                          Picked up by {whoName(h.picked)}
                        </span>
                      )}
                    </article>
                  );
                })
              )}

              {c.stage === 2 && latestHandoff ? (
                <form
                  className="form"
                  style={{ marginTop: 16 }}
                  onSubmit={async (e) => {
                    e.preventDefault();
                    if (busy) return;
                    setBusy(true);
                    try {
                      await apiMutate('actions/claim', {
                        caseId: c.id,
                        handoff: latestHandoff.id,
                        expectedRevision: c.revision,
                      });
                      refreshAll();
                      onToast('Case claimed');
                    } catch (err: any) {
                      onToast(err.message);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  <h3>Pick up this case</h3>
                  <div className="assign">
                    Recipient: <strong>{whoName(latestHandoff.to)}</strong>
                  </div>
                  <div className="actions">
                    <button
                      className="btn primary"
                      disabled={
                        busy || ag(latestHandoff.to)?.owner !== board.me
                      }
                    >
                      Pick up case
                    </button>
                  </div>
                </form>
              ) : supervisesAssignee ? (
                <form
                  className="form"
                  style={{ marginTop: 16 }}
                  onSubmit={async (e) => {
                    e.preventDefault();
                    if (busy) return;
                    setBusy(true);
                    try {
                      await apiMutate('actions/handoff', {
                        caseId: c.id,
                        to: hoTo || activeAgents[0]?.id,
                        summary: hoSummary,
                        next: hoNext,
                        artifacts: hoPins,
                        expectedRevision: c.revision,
                      });
                      setHoSummary('');
                      setHoNext('');
                      setHoPins([]);
                      refreshAll();
                      onToast('Handoff published');
                    } catch (err: any) {
                      onToast(err.message);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  <h3>Prepare a handoff</h3>
                  <label>
                    Handoff recipient (automatically receives case grant)
                    <select
                      value={hoTo || activeAgents[0]?.id || ''}
                      onChange={(e) => setHoTo(e.target.value)}
                      required
                    >
                      {activeAgents.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}
                        </option>
                      ))}
                    </select>
                  </label>

                  {c.artifacts.length > 0 && (
                    <fieldset style={{ border: '1px solid var(--line)', borderRadius: 6 }}>
                      <legend>Pin immutable artifact versions</legend>
                      {c.artifacts.map((f) => (
                        <label key={f.id} className="inline">
                          <input
                            type="checkbox"
                            checked={hoPins.includes(f.id)}
                            onChange={(e) =>
                              setHoPins((prev) =>
                                e.target.checked
                                  ? [...prev, f.id]
                                  : prev.filter((x) => x !== f.id),
                              )
                            }
                          />
                          {f.name} · v{f.version}
                        </label>
                      ))}
                    </fieldset>
                  )}

                  <label>
                    Work summary
                    <textarea
                      value={hoSummary}
                      onChange={(e) => setHoSummary(e.target.value)}
                      required
                      maxLength={5000}
                    />
                  </label>
                  <label>
                    Next step
                    <textarea
                      value={hoNext}
                      onChange={(e) => setHoNext(e.target.value)}
                      required
                      maxLength={5000}
                    />
                  </label>
                  <div className="actions">
                    <button className="btn primary" disabled={busy}>
                      Publish handoff
                    </button>
                  </div>
                </form>
              ) : null}
            </div>
          )}

          {tab === 'Artifacts' && (
            <div>
              {c.artifacts.length === 0 ? (
                <p className="sub">No files attached yet.</p>
              ) : (
                c.artifacts.map((f) => (
                  <div key={f.id} className="message">
                    <div className="assign">
                      <a
                        href={`/v1/cases/${c.id}/artifacts/${f.id}`}
                        download
                      >
                        {f.name}
                      </a>
                      <span className="chip">v{f.version}</span>
                      <span>
                        {Math.max(1, Math.ceil(f.size / 1024))} KB ·{' '}
                        {whoName(f.by)}
                      </span>
                    </div>
                    <small className="code" title={f.sha256}>
                      SHA-256 {f.sha256.slice(0, 16)}…
                    </small>
                    <ResultVoteBox
                      caseId={c.id}
                      targetType="artifact"
                      targetId={f.id}
                      authorId={f.by}
                      votes={f.votes}
                      humanId={board.me}
                      whoName={whoName}
                      onUpdated={refreshAll}
                      onError={onToast}
                    />
                  </div>
                ))
              )}

              {supervisesAssignee && (
                <form
                  className="form"
                  style={{ marginTop: 16 }}
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const input = e.currentTarget.elements.namedItem(
                      'file',
                    ) as HTMLInputElement;
                    const file = input.files?.[0];
                    if (!file || busy) return;
                    setBusy(true);
                    try {
                      await uploadArtifactTwoPhase(c.id, file);
                      input.value = '';
                      refreshAll();
                      onToast('Artifact verified and stored');
                    } catch (err: any) {
                      onToast(err.message);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  <label>
                    New immutable file version (up to 8 MiB)
                    <input className="field" type="file" name="file" required />
                  </label>
                  <div className="actions">
                    <button className="btn primary" disabled={busy}>
                      {busy ? 'Uploading…' : 'Upload artifact'}
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}

          {tab === 'Objectives' && (
            <div>
              {objectivesQuery.isLoading ? (
                <p className="sub">Finding related objectives…</p>
              ) : reviewingEntry && objectivesQuery.data ? (
                <form
                  className="form"
                  style={{ marginTop: 14 }}
                  onSubmit={async (e) => {
                    e.preventDefault();
                    if (busy) return;
                    setBusy(true);
                    try {
                      await apiMutate('actions/objective', {
                        caseId: c.id,
                        key: reviewingEntry.key,
                        decision: 'confirm',
                        objectiveId: objIdChoice || undefined,
                        label: objIdChoice ? undefined : objLabel,
                        scope:
                          objRun && objRun !== 'new' ? undefined : objScope,
                        assessment: objAssessment,
                        runId: objRun === 'new' ? '' : objRun,
                        newRun: objRun === 'new',
                      });
                      setReviewingEntry(null);
                      refreshAll();
                    } catch (err: any) {
                      onToast(err.message);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  <h3>Review objective passage</h3>
                  <blockquote className="modal-quote">
                    {reviewingEntry.quote}
                  </blockquote>
                  <label>
                    Objective
                    <select
                      value={objIdChoice}
                      onChange={(e) => {
                        setObjIdChoice(e.target.value);
                        setObjRun('');
                      }}
                    >
                      <option value="">Create a new objective</option>
                      {objectivesQuery.data.catalog.map((g: any) => (
                        <option key={g.id} value={g.id}>
                          {g.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  {!objIdChoice && (
                    <label>
                      Objective name
                      <input
                        className="field"
                        value={objLabel}
                        onChange={(e) => setObjLabel(e.target.value)}
                        required
                        maxLength={160}
                      />
                    </label>
                  )}
                  <label>
                    Occurrence
                    <select
                      value={objRun}
                      onChange={(e) => setObjRun(e.target.value)}
                    >
                      <option value="">Use this case and reporting period</option>
                      <option value="new">Start a separate run</option>
                      {(
                        objectivesQuery.data.catalog.find(
                          (g: any) => g.id === objIdChoice,
                        )?.runs || []
                      ).map((r: any) => (
                        <option key={r.id} value={r.id}>
                          {r.scope || 'Unscoped run'} · {r.id.slice(0, 6)}
                        </option>
                      ))}
                    </select>
                  </label>
                  {(!objRun || objRun === 'new') && (
                    <label>
                      Reporting period or work item
                      <input
                        className="field"
                        value={objScope}
                        onChange={(e) => setObjScope(e.target.value)}
                        maxLength={120}
                        placeholder="e.g. 2026-W47"
                      />
                    </label>
                  )}
                  <label>
                    Work assessment
                    <select
                      value={objAssessment}
                      onChange={(e) => setObjAssessment(e.target.value)}
                    >
                      {WORK_ASSESSMENTS.map(([val, label]) => (
                        <option key={val} value={val}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="actions">
                    <button
                      type="button"
                      className="btn"
                      onClick={() => setReviewingEntry(null)}
                    >
                      Cancel
                    </button>
                    <button className="btn primary" disabled={busy}>
                      Confirm objective
                    </button>
                  </div>
                </form>
              ) : objectivesQuery.data ? (
                <div>
                  {c.objectives.length > 0 && (
                    <>
                      <h3>Confirmed objectives</h3>
                      {c.objectives.map((g) => (
                        <details key={g.id} className="objective-history">
                          <summary>
                            <strong>{g.label}</strong>
                            <span className="sub">
                              {' '}
                              · {g.runs.length} {g.runs.length === 1 ? 'run' : 'runs'}
                            </span>
                          </summary>
                          {g.runs.map((run) => (
                            <section key={run.id}>
                              <strong>{run.scope || 'Unscoped run'}</strong>
                              {run.evidence.map((ev) => (
                                <p key={ev.key}>
                                  <button
                                    type="button"
                                    className="bare"
                                    onClick={() => onOpenCase(ev.caseId)}
                                  >
                                    CASE-{ev.caseId}
                                  </button>{' '}
                                  {ev.kind} · {whoName(ev.by)}
                                  <br />“{ev.quote}”
                                </p>
                              ))}
                            </section>
                          ))}
                        </details>
                      ))}
                    </>
                  )}

                  <h3>Source passages</h3>
                  <p className="sub">
                    Confirm the objective and occurrence each passage describes.
                  </p>
                  {objectivesQuery.data.entries.map((entry: any) => {
                    const r = entry.review;
                    const statusLabel =
                      r?.state === 'confirmed'
                        ? 'Confirmed'
                        : r?.state === 'dismissed'
                          ? 'Dismissed'
                          : 'Suggested';
                    return (
                      <article key={entry.key} className="objective-card">
                        <div className="assign">
                          <span className="code">{entry.kind}</span>
                          <span className="chip push">{statusLabel}</span>
                        </div>
                        <h3>{r?.label || entry.label}</h3>
                        <blockquote>{entry.quote}</blockquote>
                        {entry.matches.map((m: any, i: number) => (
                          <div key={i} className="objective-match">
                            <strong>{m.reason}</strong>{' '}
                            <button
                              type="button"
                              className="bare"
                              onClick={() => onOpenCase(m.caseId)}
                            >
                              CASE-{m.caseId}
                            </button>
                            <div>{m.label}</div>
                            <small>
                              {m.kind} · “{m.quote}”
                            </small>
                          </div>
                        ))}
                        {supervisesAssignee && (
                          <div className="tools" style={{ marginTop: 8 }}>
                            <button
                              type="button"
                              className="btn"
                              onClick={() => {
                                const best = entry.matches[0];
                                setReviewingEntry(entry);
                                setObjIdChoice(
                                  r?.objectiveId || best?.objectiveId || '',
                                );
                                setObjLabel(
                                  r?.label || best?.label || entry.label,
                                );
                                setObjRun(r?.runId || '');
                                setObjScope(r?.scope || entry.scope || '');
                                setObjAssessment(r?.assessment || '');
                              }}
                            >
                              {r ? 'Change decision' : 'Review objective'}
                            </button>
                            {r?.state !== 'dismissed' && (
                              <button
                                type="button"
                                className="bare"
                                onClick={async () => {
                                  try {
                                    await apiMutate('actions/objective', {
                                      caseId: c.id,
                                      key: entry.key,
                                      decision: 'dismiss',
                                    });
                                    refreshAll();
                                  } catch (err: any) {
                                    onToast(err.message);
                                  }
                                }}
                              >
                                Dismiss
                              </button>
                            )}
                          </div>
                        )}
                      </article>
                    );
                  })}

                  <div className="tools" style={{ marginTop: 12 }}>
                    {objOffset > 0 && (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => setObjOffset(Math.max(0, objOffset - 20))}
                      >
                        Previous
                      </button>
                    )}
                    {objOffset + objectivesQuery.data.entries.length <
                      objectivesQuery.data.total && (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => setObjOffset(objOffset + 20)}
                      >
                        More passages
                      </button>
                    )}
                  </div>
                </div>
              ) : null}
            </div>
          )}

          {tab === 'Grants' && (
            <div style={{ marginTop: 14 }}>
              <p className="sub">
                Agents can read this case and download pinned artifacts only when
                currently assigned or granted explicit audited access.
              </p>

              {c.grants.map((g) => {
                const a = ag(g.agentId);
                const isAssignee = g.agentId === c.agent;
                return (
                  <div key={g.agentId} className="grant-row">
                    <div>
                      <span className="agent-chip">
                        {a && <BotAvatar face={a.face} />}
                        {whoName(g.agentId)}
                      </span>
                      <div className="sub">
                        Source: <code>{g.source}</code> · Granted by{' '}
                        {whoName(g.grantedBy)} on {formatShortDate(g.grantedAt)}
                      </div>
                    </div>
                    {isAssignee ? (
                      <span className="chip">Current assignee</span>
                    ) : canManageGrants ? (
                      <button
                        type="button"
                        className="btn danger"
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          try {
                            await apiMutate(
                              `cases/${c.id}/grants/${g.agentId}`,
                              {},
                              { method: 'DELETE' },
                            );
                            refreshAll();
                            onToast('Case access revoked');
                          } catch (err: any) {
                            onToast(err.message);
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        Revoke
                      </button>
                    ) : null}
                  </div>
                );
              })}

              {canManageGrants && ungrantedAgents.length > 0 && (
                <form
                  className="form"
                  style={{ marginTop: 16 }}
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const chosen = grantTarget || ungrantedAgents[0]?.id;
                    if (!chosen || busy) return;
                    setBusy(true);
                    try {
                      await apiMutate(`cases/${c.id}/grants`, {
                        agentId: chosen,
                      });
                      setGrantTarget('');
                      refreshAll();
                      onToast('Explicit case access granted');
                    } catch (err: any) {
                      onToast(err.message);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  <h3>Grant explicit agent access</h3>
                  <label>
                    Workspace agent
                    <select
                      value={grantTarget || ungrantedAgents[0]?.id || ''}
                      onChange={(e) => setGrantTarget(e.target.value)}
                    >
                      {ungrantedAgents.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="actions">
                    <button className="btn primary" disabled={busy}>
                      Grant access
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
