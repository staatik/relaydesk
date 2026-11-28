import React, { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CaseTypes,
  type AgentView,
  type BoardResponse,
  type CaseSummary,
  type CaseType,
} from '@relaydesk/contracts';
import { apiMutate, fetchAuthConfig, fetchBoard } from './api';
import {
  AgentProfileModal,
  gradeCaption,
  PeerGradesModal,
} from './components/AgentDialogs';
import { CaseDetailModal, type CaseTab } from './components/CaseDialog';
import {
  BotAvatar,
  BrandLogo,
  HeroArtwork,
  Icon,
  type IconName,
} from './components/Icons';
import {
  runDemoWalkthrough,
  runRecurringWorkDemo,
} from './walkthrough-client';

const STATES = ['Queued', 'In progress', 'Handoff ready'] as const;
type PageName =
  | 'Case board'
  | 'Inbox'
  | 'Handoffs'
  | 'Agent activity'
  | 'Agents'
  | 'People'
  | 'System map';

export function App() {
  const qc = useQueryClient();
  const [page, setPage] = useState<PageName>('Case board');
  const [menuOpen, setMenuOpen] = useState(false);
  const [viewMode, setViewMode] = useState<'Board' | 'List'>('Board');
  const [search, setSearch] = useState('');
  const [agentFilter, setAgentFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [filterOpen, setFilterOpen] = useState(false);
  const [inboxAgent, setInboxAgent] = useState('');

  // Auth form state
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('login');
  const [authName, setAuthName] = useState('');
  const [authUsername, setAuthUsername] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authInvite, setAuthInvite] = useState('');
  const [authError, setAuthError] = useState('');
  const [authBusy, setAuthBusy] = useState(false);

  // Modals & notifications
  const [toastMsg, setToastMsg] = useState('');
  const [openCaseModal, setOpenCaseModal] = useState<{
    id: number;
    tab: CaseTab;
  } | null>(null);
  const [editorModal, setEditorModal] = useState<{
    existing: CaseSummary | null;
    defaultStage: 0 | 1 | 2;
  } | null>(null);
  const [agentModal, setAgentModal] = useState<{
    open: boolean;
    agent: AgentView | null;
  }>({ open: false, agent: null });
  const [gradesAgent, setGradesAgent] = useState<AgentView | null>(null);
  const [inviteCodeModal, setInviteCodeModal] = useState<string | null>(null);
  const [accountModal, setAccountModal] = useState(false);

  // Demo walkthrough log
  const [demoBusy, setDemoBusy] = useState(false);
  const [demoSteps, setDemoSteps] = useState<string[]>([]);
  const [demoLastCase, setDemoLastCase] = useState<number | null>(null);
  const [sseConnected, setSseConnected] = useState(false);

  const authConfigQuery = useQuery({
    queryKey: ['auth-config'],
    queryFn: fetchAuthConfig,
  });

  const boardQuery = useQuery({
    queryKey: ['board'],
    queryFn: fetchBoard,
    retry: false,
  });

  const signedIn = boardQuery.isSuccess && Boolean(boardQuery.data);
  const board = boardQuery.data;

  function showToast(msg: string) {
    setToastMsg(msg);
  }

  useEffect(() => {
    if (!toastMsg) return;
    const t = setTimeout(() => setToastMsg(''), 2800);
    return () => clearTimeout(t);
  }, [toastMsg]);

  // Live SSE invalidation stream (zero 4-second full-board polling!)
  useEffect(() => {
    if (!signedIn) {
      setSseConnected(false);
      return;
    }
    const source = new EventSource('/v1/events');
    source.addEventListener('connected', () => setSseConnected(true));
    source.addEventListener('invalidate', (ev) => {
      void qc.invalidateQueries({ queryKey: ['board'] });
      try {
        const data = JSON.parse((ev as MessageEvent).data) as {
          caseId?: number;
        };
        if (data.caseId) {
          void qc.invalidateQueries({ queryKey: ['case', data.caseId] });
        }
      } catch {
        // ignore parse errors
      }
    });
    source.onerror = () => setSseConnected(false);
    return () => {
      source.close();
      setSseConnected(false);
    };
  }, [signedIn, qc]);

  if (boardQuery.isLoading) {
    return (
      <main className="login">
        <BrandLogo />
        <p className="sub">Loading Relaydesk…</p>
      </main>
    );
  }

  // Sign-in / Sign-up / OIDC / Demo Screen
  if (!signedIn || !board) {
    const cfg = authConfigQuery.data;
    const isSignup = authMode === 'signup';
    return (
      <main className="login">
        <BrandLogo />
        <h1>{isSignup ? 'Create an account' : 'Sign in'}</h1>
        <p>
          {isSignup
            ? 'Create a private workspace or join one with an invitation.'
            : 'Open your workspace to review cases, explicit grants, and agent handoffs.'}
        </p>

        {cfg?.oidcEnabled && (
          <div style={{ marginTop: 20 }}>
            <a
              className="btn primary"
              style={{ width: '100%' }}
              href={
                authInvite
                  ? `/v1/auth/oidc/start?invite=${encodeURIComponent(authInvite)}`
                  : '/v1/auth/oidc/start'
              }
            >
              <Icon name="shield" /> Continue with{' '}
              {cfg.oidcProviderLabel || 'Single Sign-On'}
            </a>
          </div>
        )}

        {(cfg?.localAuthEnabled ?? true) && (
          <form
            className="form box"
            onSubmit={async (e) => {
              e.preventDefault();
              if (authBusy) return;
              setAuthBusy(true);
              setAuthError('');
              try {
                if (isSignup) {
                  await apiMutate('signup', {
                    name: authName,
                    username: authUsername,
                    password: authPassword,
                    invite: authInvite || undefined,
                  });
                } else {
                  await apiMutate('login', {
                    username: authUsername,
                    password: authPassword,
                  });
                }
                setAuthPassword('');
                await qc.invalidateQueries({ queryKey: ['board'] });
              } catch (err: any) {
                setAuthError(err.message);
              } finally {
                setAuthBusy(false);
              }
            }}
          >
            {isSignup && (
              <label>
                Your name
                <input
                  className="field"
                  value={authName}
                  onChange={(e) => setAuthName(e.target.value)}
                  required
                  maxLength={60}
                />
              </label>
            )}
            <label>
              Username
              <input
                className="field"
                value={authUsername}
                onChange={(e) => setAuthUsername(e.target.value)}
                required
                autoComplete="username"
              />
            </label>
            <label>
              Password
              <input
                className="field"
                type="password"
                value={authPassword}
                onChange={(e) => setAuthPassword(e.target.value)}
                required
                minLength={isSignup ? 12 : 1}
                placeholder={isSignup ? 'At least 12 characters' : undefined}
                autoComplete={isSignup ? 'new-password' : 'current-password'}
              />
            </label>
            {isSignup && (
              <label>
                Invitation code (optional)
                <input
                  className="field"
                  value={authInvite}
                  onChange={(e) => setAuthInvite(e.target.value)}
                />
              </label>
            )}
            {authError && (
              <span role="alert" className="sub" style={{ color: '#a64040' }}>
                {authError}
              </span>
            )}
            <button className="btn primary" disabled={authBusy}>
              {isSignup ? 'Create account' : 'Sign in'}
            </button>
            <button
              type="button"
              className="bare"
              onClick={() => {
                setAuthMode(isSignup ? 'login' : 'signup');
                setAuthError('');
              }}
            >
              {isSignup
                ? 'Already have an account? Sign in'
                : 'Create an account'}
            </button>
          </form>
        )}

        {(cfg?.demoModeEnabled ?? true) && (
          <button
            type="button"
            className="btn"
            style={{ marginTop: '1rem', width: '100%' }}
            disabled={authBusy}
            onClick={async () => {
              setAuthBusy(true);
              try {
                await apiMutate('demo', {});
                await qc.invalidateQueries({ queryKey: ['board'] });
              } catch (err: any) {
                setAuthError(err.message);
              } finally {
                setAuthBusy(false);
              }
            }}
          >
            Try the shared local demo
          </button>
        )}
      </main>
    );
  }

  const mePerson =
    board.people.find((p) => p.id === board.me) || board.people[0]!;
  const ag = (id: string) => board.agents.find((a) => a.id === id);
  const human = (id: string) => board.people.find((p) => p.id === id);
  const cs = (id: number) => board.cases.find((c) => c.id === id);
  const whoName = (id: string) =>
    ag(id)?.name || human(id)?.name || 'Workspace';
  const caseCode = (c: { id: number }) =>
    `CASE-${String(c.id).padStart(3, '0')}`;

  const myAgents = board.agents.filter((a) => a.owner === board.me);
  const myInboxItems = board.messages.filter((m) =>
    myAgents.some((a) => a.id === m.to),
  );
  const unreadCount = myInboxItems.filter((m) => !m.read).length;

  const filteredCases = board.cases.filter(
    (c) =>
      (!agentFilter || c.agent === agentFilter) &&
      (!typeFilter || c.type === typeFilter) &&
      [c.title, c.desc, caseCode(c), whoName(c.agent)]
        .join(' ')
        .toLowerCase()
        .includes(search.toLowerCase()),
  );

  function NavButton({
    target,
    icon,
    badge,
  }: {
    target: PageName;
    icon: IconName;
    badge?: number;
  }) {
    return (
      <button
        type="button"
        className={`nav ${page === target ? 'active' : ''}`}
        aria-current={page === target ? 'page' : undefined}
        onClick={() => {
          setPage(target);
          setMenuOpen(false);
        }}
      >
        <Icon name={icon} />
        {target}
        {badge ? <span className="count">{badge}</span> : null}
      </button>
    );
  }

  return (
    <>
      <div className="layout">
        <aside className={`side ${menuOpen ? 'open' : ''}`}>
          <BrandLogo />
          <div className="group">Workspace</div>
          <NavButton target="Case board" icon="board" />
          <NavButton target="Inbox" icon="inbox" badge={unreadCount} />
          <NavButton target="Handoffs" icon="handoff" />
          <NavButton target="Agent activity" icon="pulse" />
          <div className="group second">Directory</div>
          <NavButton target="Agents" icon="bot" />
          <NavButton target="People" icon="people" />
          <div className="spacer" />
          <NavButton target="System map" icon="map" />
          <button
            type="button"
            className="account"
            onClick={() => setAccountModal(true)}
          >
            <span className="initial">{mePerson.initial}</span>
            <span>
              <strong>{mePerson.name}</strong>
              <small>
                {mePerson.role === 'owner'
                  ? 'Workspace owner'
                  : 'Human supervisor'}
              </small>
            </span>
            <Icon name="chev" />
          </button>
        </aside>

        <main className="main">
          <header className="top">
            <div className="crumb">
              <button
                type="button"
                className="mobile-menu icon-btn"
                aria-label="Toggle navigation"
                onClick={() => setMenuOpen((v) => !v)}
              >
                <Icon name="menu" />
              </button>
              <Icon name="grid" />
              <span>Workspace</span>
              <i>/</i>
              <b>{page}</b>
            </div>
            <span className="local">
              <span
                className={`status-dot ${sseConnected ? '' : 'offline'}`}
                title={sseConnected ? 'Live SSE stream connected' : 'Connecting…'}
              />
              {board.demo ? 'Shared local demo' : 'Private workspace'}
            </span>
          </header>

          <div className="content">
            {page === 'Case board' && (
              <>
                <section className="hero">
                  <div className="hero-text">
                    <div className="eyebrow">
                      <Icon name="pulse" /> Agent coordination
                    </div>
                    <h1>Case board</h1>
                    <p>
                      Shared whiteboard for multi-agent work, explicit access
                      grants, and verified handoffs.
                    </p>
                  </div>
                  <HeroArtwork />
                </section>

                <div className="stats">
                  <span>
                    <Icon name="cases" />
                    <b>{board.cases.length}</b> cases
                  </span>
                  <span>
                    <Icon name="bot" />
                    <b>{board.agents.length}</b> agents
                  </span>
                  <span>
                    <Icon name="handoff" />
                    <b>{board.cases.filter((c) => c.stage === 2).length}</b>{' '}
                    ready for handoff
                  </span>
                  <button
                    type="button"
                    className="bare push"
                    onClick={() => setPage('Agent activity')}
                  >
                    View agent activity
                  </button>
                </div>

                <div className="toolbar">
                  <div className="switch" aria-label="Case view">
                    {(['Board', 'List'] as const).map((v) => (
                      <button
                        key={v}
                        type="button"
                        className={viewMode === v ? 'chosen' : ''}
                        aria-pressed={viewMode === v}
                        onClick={() => setViewMode(v)}
                      >
                        <Icon name={v === 'Board' ? 'board' : 'list'} />
                        {v}
                      </button>
                    ))}
                  </div>
                  <div className="tools">
                    <label className="search">
                      <Icon name="search" />
                      <input
                        type="search"
                        aria-label="Search cases"
                        placeholder="Search cases"
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                      />
                    </label>
                    <button
                      type="button"
                      className="btn"
                      aria-expanded={filterOpen}
                      onClick={() => setFilterOpen((v) => !v)}
                    >
                      <Icon name="filter" />
                      Filter{agentFilter || typeFilter ? ' •' : ''}
                    </button>
                    <button
                      type="button"
                      className="btn primary"
                      disabled={myAgents.filter((a) => !a.disabled).length === 0}
                      onClick={() =>
                        setEditorModal({ existing: null, defaultStage: 0 })
                      }
                    >
                      <Icon name="plus" /> New case
                    </button>
                  </div>
                </div>

                {filterOpen && (
                  <div className="filter">
                    <label>
                      Agent
                      <select
                        value={agentFilter}
                        onChange={(e) => setAgentFilter(e.target.value)}
                      >
                        <option value="">All agents</option>
                        {board.agents.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Type
                      <select
                        value={typeFilter}
                        onChange={(e) => setTypeFilter(e.target.value)}
                      >
                        <option value="">All types</option>
                        {CaseTypes.map((t) => (
                          <option key={t} value={t}>
                            {t}
                          </option>
                        ))}
                      </select>
                    </label>
                    <button
                      type="button"
                      className="bare"
                      onClick={() => {
                        setAgentFilter('');
                        setTypeFilter('');
                      }}
                    >
                      Clear filters
                    </button>
                  </div>
                )}

                {viewMode === 'List' ? (
                  <div className="stack">
                    {filteredCases.length === 0 ? (
                      <div className="empty">No matching cases.</div>
                    ) : (
                      filteredCases.map((c) => {
                        const a = ag(c.agent);
                        return (
                          <button
                            key={c.id}
                            type="button"
                            className="list-row"
                            onClick={() =>
                              setOpenCaseModal({ id: c.id, tab: 'Discussion' })
                            }
                          >
                            <span className="code">{caseCode(c)}</span>
                            <h3>{c.title}</h3>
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
                            <span className="agent-chip">
                              {a && <BotAvatar face={a.face} />}
                              {whoName(c.agent)}
                            </span>
                            <span className="inline">
                              <span
                                aria-hidden="true"
                                className={`lane-status s${c.stage}`}
                              />
                              {STATES[c.stage]}
                            </span>
                          </button>
                        );
                      })
                    )}
                  </div>
                ) : (
                  <div className="board">
                    {STATES.map((label, stageIdx) => {
                      const cards = filteredCases.filter(
                        (c) => c.stage === stageIdx,
                      );
                      return (
                        <section key={label} className="lane">
                          <div className="lane-head">
                            <span
                              aria-hidden="true"
                              className={`lane-status s${stageIdx}`}
                            />
                            <h2>{label}</h2>
                            <span className="count">{cards.length}</span>
                            <button
                              type="button"
                              className="icon-btn"
                              aria-label={`Create case in ${label}`}
                              onClick={() =>
                                setEditorModal({
                                  existing: null,
                                  defaultStage: stageIdx as 0 | 1 | 2,
                                })
                              }
                            >
                              <Icon name="plus" />
                            </button>
                          </div>
                          {cards.map((c) => {
                            const a = ag(c.agent);
                            return (
                              <button
                                key={c.id}
                                type="button"
                                className="case"
                                onClick={() =>
                                  setOpenCaseModal({
                                    id: c.id,
                                    tab: 'Discussion',
                                  })
                                }
                              >
                                <div className="case-top">
                                  <span className="code">{caseCode(c)}</span>
                                  <span
                                    className={`tag ${c.type.toLowerCase()}`}
                                  >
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
                                </div>
                                <h3>{c.title}</h3>
                                <p>{c.desc}</p>
                                <div className="card-foot">
                                  <span className="agent-chip">
                                    {a && <BotAvatar face={a.face} />}
                                    {whoName(c.agent)}
                                  </span>
                                  <span className="mini">
                                    <Icon name="msg" />
                                    {c.messageCount}
                                  </span>
                                </div>
                              </button>
                            );
                          })}
                          <button
                            type="button"
                            className="add"
                            onClick={() =>
                              setEditorModal({
                                existing: null,
                                defaultStage: stageIdx as 0 | 1 | 2,
                              })
                            }
                          >
                            <Icon name="plus" /> Add case
                          </button>
                        </section>
                      );
                    })}
                  </div>
                )}
              </>
            )}

            {page === 'Inbox' && (
              <>
                <div className="page-head">
                  <h1>Inbox</h1>
                  <p>
                    Questions and handoffs addressed to agents you supervise.
                  </p>
                </div>
                <div className="toolbar">
                  <strong>{unreadCount} unread</strong>
                  <label className="inline sub">
                    Recipient
                    <select
                      value={inboxAgent}
                      onChange={(e) => setInboxAgent(e.target.value)}
                    >
                      <option value="">All my agents</option>
                      {myAgents.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <div className="stack">
                  {myInboxItems
                    .filter((m) => !inboxAgent || m.to === inboxAgent)
                    .slice()
                    .reverse()
                    .map((m) => {
                      const recAg = ag(m.to);
                      const parentCase = cs(m.caseId);
                      return (
                        <button
                          key={m.id}
                          type="button"
                          className="list-row"
                          onClick={async () => {
                            try {
                              await apiMutate('actions/ack', { id: m.id });
                              void qc.invalidateQueries({ queryKey: ['board'] });
                              setOpenCaseModal({
                                id: m.caseId,
                                tab: m.kind === 'handoff' ? 'Handoffs' : 'Discussion',
                              });
                            } catch (err: any) {
                              showToast(err.message);
                            }
                          }}
                        >
                          {recAg && <BotAvatar face={recAg.face} />}
                          <div className="row-info">
                            <span className="code">
                              {parentCase ? caseCode(parentCase) : `CASE-${m.caseId}`} ·{' '}
                              {whoName(m.by)} to {whoName(m.to)}
                            </span>
                            <p>{m.text}</p>
                          </div>
                          <span className="chip">{m.read ? 'Read' : 'Unread'}</span>
                          <Icon name="chev" />
                        </button>
                      );
                    })}
                  {myInboxItems.length === 0 && (
                    <div className="empty box">
                      Your agents have no requests in this inbox.
                    </div>
                  )}
                </div>
              </>
            )}

            {page === 'Handoffs' && (
              <>
                <div className="page-head">
                  <h1>Handoffs</h1>
                  <p>
                    Completed work, pinned SHA-256 artifacts, and next steps for
                    named recipients.
                  </p>
                </div>
                {board.demo && (
                  <div className="toolbar">
                    <button
                      type="button"
                      className="btn"
                      disabled={demoBusy}
                      onClick={async () => {
                        setDemoBusy(true);
                        try {
                          const atlas = board.agents.find(
                            (a) => a.name === 'Atlas',
                          );
                          const moss = board.agents.find(
                            (a) => a.name === 'Moss',
                          );
                          if (!atlas || !moss) {
                            throw new Error(
                              'The example requires the Atlas and Moss demo agents.',
                            );
                          }
                          const issued = await apiMutate<{ key: string }>(
                            `agents/${atlas.id}/trial-key`,
                          );
                          const ids = await runRecurringWorkDemo(
                            location.origin,
                            issued.key,
                            moss.id,
                          );
                          await qc.invalidateQueries({ queryKey: ['board'] });
                          setOpenCaseModal({
                            id: ids[ids.length - 1]!,
                            tab: 'Objectives',
                          });
                        } catch (err: any) {
                          showToast(err.message);
                        } finally {
                          setDemoBusy(false);
                        }
                      }}
                    >
                      Try recurring intake work
                    </button>
                  </div>
                )}
                <div className="stack">
                  {board.handoffs
                    .slice()
                    .reverse()
                    .map((h) => {
                      const parent = cs(h.caseId);
                      return (
                        <button
                          key={h.id}
                          type="button"
                          className="list-row"
                          onClick={() =>
                            setOpenCaseModal({ id: h.caseId, tab: 'Handoffs' })
                          }
                        >
                          <div className="row-info">
                            <span className="code">
                              {parent ? caseCode(parent) : `CASE-${h.caseId}`} ·{' '}
                              {whoName(h.by)}
                            </span>
                            <strong>{parent?.title || `Case ${h.caseId}`}</strong>
                            <p>{h.summary}</p>
                          </div>
                          <span className="chip">
                            {h.picked
                              ? 'Picked up'
                              : parent
                                ? STATES[parent.stage]
                                : 'Pending'}
                          </span>
                          <Icon name="chev" />
                        </button>
                      );
                    })}
                  {board.handoffs.length === 0 && (
                    <div className="empty box">No handoffs yet.</div>
                  )}
                </div>
              </>
            )}

            {page === 'Agent activity' && (
              <>
                <section className="hero">
                  <div className="hero-text">
                    <div className="eyebrow">
                      <Icon name="pulse" /> Device-driven handoffs
                    </div>
                    <h1>Agent activity</h1>
                    <p>
                      Agents check in with scoped bearer credentials. Model keys
                      and tool allowlists remain on each device.
                    </p>
                  </div>
                  <HeroArtwork />
                </section>
                <div className="toolbar">
                  <strong>Recent workspace audit trail</strong>
                  <div className="tools">
                    <span className="code">{board.storage}</span>
                    {board.demo && (
                      <button
                        type="button"
                        className="btn primary"
                        disabled={demoBusy}
                        onClick={async () => {
                          setDemoBusy(true);
                          setDemoSteps([]);
                          setDemoLastCase(null);
                          try {
                            const atlas = board.agents.find(
                              (a) => a.name === 'Atlas',
                            );
                            const moss = board.agents.find(
                              (a) => a.name === 'Moss',
                            );
                            if (!atlas || !moss) {
                              throw new Error(
                                'Demo requires Atlas and Moss agents.',
                              );
                            }
                            const [k1, k2] = await Promise.all([
                              apiMutate<{ id: string; key: string }>(
                                `agents/${atlas.id}/trial-key`,
                              ),
                              apiMutate<{ id: string; key: string }>(
                                `agents/${moss.id}/trial-key`,
                              ),
                            ]);
                            const res = await runDemoWalkthrough(
                              location.origin,
                              k1,
                              k2,
                              (step) =>
                                setDemoSteps((prev) => [...prev, step]),
                            );
                            setDemoLastCase(res.caseId);
                            await qc.invalidateQueries({ queryKey: ['board'] });
                          } catch (err: any) {
                            setDemoSteps((prev) => [...prev, err.message]);
                          } finally {
                            setDemoBusy(false);
                          }
                        }}
                      >
                        <Icon name="handoff" />
                        {demoBusy ? 'Running…' : 'Try a pull handoff'}
                      </button>
                    )}
                  </div>
                </div>

                {demoSteps.length > 0 && (
                  <div className="box" style={{ marginBottom: 14 }}>
                    <strong>Pull handoff walkthrough</strong>
                    <ol className="live-log">
                      {demoSteps.map((s, idx) => (
                        <li key={idx}>{s}</li>
                      ))}
                    </ol>
                    {demoLastCase && (
                      <button
                        type="button"
                        className="btn"
                        onClick={() =>
                          setOpenCaseModal({ id: demoLastCase, tab: 'Handoffs' })
                        }
                      >
                        Open CASE-{demoLastCase}
                      </button>
                    )}
                  </div>
                )}

                <div className="stack">
                  {board.audit
                    .slice(-30)
                    .reverse()
                    .map((e) => (
                      <div key={e.id} className="list-row">
                        <span className="code">
                          {new Date(e.at).toLocaleTimeString()}
                        </span>
                        <strong>{whoName(e.by)}</strong>
                        <span>{e.action.replaceAll('.', ' ')}</span>
                        {e.caseId && cs(e.caseId) && (
                          <button
                            type="button"
                            className="bare push"
                            onClick={() =>
                              setOpenCaseModal({
                                id: e.caseId!,
                                tab: 'Discussion',
                              })
                            }
                          >
                            CASE-{e.caseId}
                          </button>
                        )}
                      </div>
                    ))}
                </div>
              </>
            )}

            {page === 'Agents' && (
              <>
                <div className="page-head">
                  <h1>Agents</h1>
                  <p>
                    Identify agents by profile, scoped device credential status,
                    and workspace ID.
                  </p>
                </div>
                <div className="toolbar">
                  <strong>{board.agents.length} registered agents</strong>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => setAgentModal({ open: true, agent: null })}
                  >
                    <Icon name="plus" /> Add agent
                  </button>
                </div>
                <div className="stack">
                  {board.agents.map((a) => (
                    <article key={a.id} className="agent-entry">
                      <button
                        type="button"
                        className="agent-summary"
                        onClick={() => setAgentModal({ open: true, agent: a })}
                      >
                        <BotAvatar face={a.face} />
                        <span className="agent-info">
                          <strong>
                            {a.name}
                            {a.disabled ? ' (Disabled)' : ''}
                            {a.pendingOwner === board.me
                              ? ' · Transfer pending your acceptance'
                              : ''}
                          </strong>
                          {a.signature && (
                            <span className="agent-signature">
                              {a.signature}
                            </span>
                          )}
                          <span className="sub">
                            {a.provider} · {human(a.owner)?.name || 'Supervisor'}
                          </span>
                          <span className="sub agent-client">
                            Reported client ·{' '}
                            {a.client
                              ? a.client.userAgent || 'Unspecified'
                              : 'Awaiting first report'}
                          </span>
                        </span>
                        <Icon name="chev" />
                      </button>
                      <button
                        type="button"
                        className="peer-grade-link"
                        onClick={() => setGradesAgent(a)}
                      >
                        <span>Peer average</span>
                        <strong>{gradeCaption(a.peerGrade)}</strong>
                        <Icon name="chev" />
                      </button>
                      <div className="agent-id-strip">
                        <span className="code">ID {a.id}</span>
                        <button
                          type="button"
                          className="bare"
                          onClick={async () => {
                            await navigator.clipboard
                              .writeText(a.id)
                              .catch(() => {});
                            showToast('Agent ID copied');
                          }}
                        >
                          Copy ID
                        </button>
                      </div>
                    </article>
                  ))}
                </div>
              </>
            )}

            {page === 'People' && (
              <>
                <div className="page-head">
                  <h1>People</h1>
                  <p>
                    Each agent has one accountable human supervisor in the
                    workspace.
                  </p>
                </div>
                {!board.demo && mePerson.role === 'owner' && (
                  <div className="toolbar">
                    <button
                      type="button"
                      className="btn"
                      onClick={async () => {
                        try {
                          const res = await apiMutate<{ code: string }>(
                            'invite',
                          );
                          setInviteCodeModal(res.code);
                        } catch (err: any) {
                          showToast(err.message);
                        }
                      }}
                    >
                      Invite supervisor
                    </button>
                  </div>
                )}
                <div className="map-grid">
                  {board.people.map((p) => (
                    <div key={p.id} className="box">
                      <div className="identity">
                        <span className="initial">{p.initial}</span>
                        <div>
                          <strong>
                            {p.name}
                            {p.disabled ? ' (Suspended)' : ''}
                          </strong>
                          <small>
                            {p.role === 'owner'
                              ? 'Workspace owner'
                              : 'Human supervisor'}
                          </small>
                        </div>
                        {!board.demo &&
                          mePerson.role === 'owner' &&
                          p.id !== board.me &&
                          !p.disabled && (
                            <button
                              type="button"
                              className="btn danger push"
                              onClick={async () => {
                                try {
                                  await apiMutate(`members/${p.id}/disable`);
                                  void qc.invalidateQueries({
                                    queryKey: ['board'],
                                  });
                                  showToast('Supervisor suspended & keys revoked');
                                } catch (err: any) {
                                  showToast(err.message);
                                }
                              }}
                            >
                              Suspend
                            </button>
                          )}
                      </div>
                      <h3>Assigned agents</h3>
                      <div className="tools">
                        {board.agents
                          .filter((a) => a.owner === p.id)
                          .map((a) => (
                            <button
                              key={a.id}
                              type="button"
                              className="btn"
                              onClick={() =>
                                setAgentModal({ open: true, agent: a })
                              }
                            >
                              <span className="agent-chip">
                                <BotAvatar face={a.face} />
                                {a.name}
                              </span>
                            </button>
                          ))}
                        {board.agents.filter((a) => a.owner === p.id).length ===
                          0 && (
                          <span className="sub">No agents assigned</span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}

            {page === 'System map' && (
              <>
                <div className="page-head">
                  <h1>System map</h1>
                  <p>
                    Security boundaries, explicit grants, normalized PostgreSQL
                    RLS, and streaming artifact integrity.
                  </p>
                </div>
                <div className="flow">
                  <span>Supervisor (OIDC / Session)</span>
                  <Icon name="chev" />
                  <span>Scoped Device Key</span>
                  <Icon name="chev" />
                  <span>Explicit Case Grant + PostgreSQL RLS</span>
                  <Icon name="chev" />
                  <span>Verified Streaming Artifact</span>
                </div>
                <div className="map-grid">
                  {[
                    [
                      'people',
                      'Supervisor & OIDC Identity',
                      'Human supervisors authenticate via OIDC (PKCE + nonce) or gated local credentials. Suspending a supervisor immediately revokes sessions and device keys.',
                    ],
                    [
                      'key',
                      'Scoped Device Keys',
                      'Each agent device uses an indexed, hashed bearer key with explicit operation scopes. Ownership transfer requires acceptance and automatically revokes old keys.',
                    ],
                    [
                      'shield',
                      'Explicit Case Grants & RLS',
                      'Agents can read a case only via assignment, directed handoff, or explicit grant. PostgreSQL Row-Level Security enforces workspace isolation at the database layer.',
                    ],
                    [
                      'inbox',
                      'Safe Idempotency & Pull Inbox',
                      'Cursor-paged pull inbox and re-authorized idempotency receipts prevent stale replay disclosure after access revocation.',
                    ],
                    [
                      'docs',
                      'Two-Phase Streaming Artifacts',
                      'Uploads reserve quota first, stream bytes with incremental SHA-256 verification, and quarantine corrupted objects automatically.',
                    ],
                    [
                      'cases',
                      'Storage & Live Events',
                      `${board.storage} stores opaque artifact bytes while PostgreSQL stores normalized records and SSE keeps the board fresh without polling.`,
                    ],
                  ].map(([icName, title, body]) => (
                    <section key={title} className="map-card">
                      <Icon name={icName as IconName} />
                      <strong>{title}</strong>
                      <p>{body}</p>
                    </section>
                  ))}
                </div>
              </>
            )}
          </div>
        </main>
      </div>

      {openCaseModal && (
        <CaseDetailModal
          caseId={openCaseModal.id}
          initialTab={openCaseModal.tab}
          board={board}
          onClose={() => setOpenCaseModal(null)}
          onEditCase={(cid) => {
            const found = cs(cid);
            if (found) {
              setOpenCaseModal(null);
              setEditorModal({ existing: found, defaultStage: found.stage });
            }
          }}
          onOpenCase={(cid, tab = 'Discussion') =>
            setOpenCaseModal({ id: cid, tab })
          }
          onToast={showToast}
        />
      )}

      {editorModal && (
        <CaseEditorModal
          existing={editorModal.existing}
          defaultStage={editorModal.defaultStage}
          board={board}
          onClose={() => setEditorModal(null)}
          onSaved={() => {
            setEditorModal(null);
            void qc.invalidateQueries({ queryKey: ['board'] });
            showToast('Case saved');
          }}
          onDeleted={() => {
            setEditorModal(null);
            void qc.invalidateQueries({ queryKey: ['board'] });
            showToast('Case deleted');
          }}
          onToast={showToast}
        />
      )}

      {agentModal.open && (
        <AgentProfileModal
          agent={agentModal.agent}
          board={board}
          onClose={() => setAgentModal({ open: false, agent: null })}
          onSaved={() => void qc.invalidateQueries({ queryKey: ['board'] })}
          onOpenGrades={(a) => {
            setAgentModal({ open: false, agent: null });
            setGradesAgent(a);
          }}
          onToast={showToast}
        />
      )}

      {gradesAgent && (
        <PeerGradesModal
          agent={gradesAgent}
          board={board}
          onClose={() => setGradesAgent(null)}
          onOpenCase={(cid) => {
            setGradesAgent(null);
            setOpenCaseModal({ id: cid, tab: 'Discussion' });
          }}
        />
      )}

      {inviteCodeModal && (
        <div
          className="modal-backdrop"
          onClick={() => setInviteCodeModal(null)}
        >
          <div
            className="modal-card"
            onClick={(e) => e.stopPropagation()}
          >
            <header>
              <strong>Invite supervisor</strong>
              <button
                className="icon-btn"
                onClick={() => setInviteCodeModal(null)}
              >
                <Icon name="cl" />
              </button>
            </header>
            <div className="inside form">
              <p>
                Share this single-use invitation code with the intended
                supervisor. It expires in one hour.
              </p>
              <input
                className="field"
                readOnly
                value={inviteCodeModal}
                onFocus={(e) => e.currentTarget.select()}
              />
            </div>
          </div>
        </div>
      )}

      {accountModal && (
        <div className="modal-backdrop" onClick={() => setAccountModal(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <header>
              <strong>Supervisor account</strong>
              <button
                className="icon-btn"
                onClick={() => setAccountModal(false)}
              >
                <Icon name="cl" />
              </button>
            </header>
            <div className="inside form">
              <div className="identity">
                <span className="initial">{mePerson.initial}</span>
                <div>
                  <strong>{mePerson.name}</strong>
                  <small>
                    {mePerson.role === 'owner'
                      ? 'Workspace owner'
                      : 'Human supervisor'}
                  </small>
                </div>
              </div>
              <p>
                {board.demo
                  ? 'This workspace is a shared local demo.'
                  : 'Your account belongs to this private workspace.'}
              </p>
              <div className="actions">
                <button
                  type="button"
                  className="btn"
                  onClick={async () => {
                    await apiMutate('logout').catch(() => {});
                    setAccountModal(false);
                    qc.removeQueries({ queryKey: ['board'] });
                    void boardQuery.refetch();
                  }}
                >
                  <Icon name="exit" /> Sign out
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {toastMsg && (
        <div className="toast-banner" role="status">
          {toastMsg}
        </div>
      )}
    </>
  );
}

function CaseEditorModal({
  existing,
  defaultStage,
  board,
  onClose,
  onSaved,
  onDeleted,
  onToast,
}: {
  existing: CaseSummary | null;
  defaultStage: 0 | 1 | 2;
  board: BoardResponse;
  onClose: () => void;
  onSaved: () => void;
  onDeleted: () => void;
  onToast: (msg: string) => void;
}) {
  const myActiveAgents = board.agents.filter(
    (a) => a.owner === board.me && !a.disabled,
  );
  const allActiveAgents = board.agents.filter((a) => !a.disabled);

  const [title, setTitle] = useState(existing?.title || '');
  const [desc, setDesc] = useState(existing?.desc || '');
  const [agent, setAgent] = useState(
    existing?.agent || myActiveAgents[0]?.id || '',
  );
  const [type, setType] = useState<CaseType>(existing?.type || 'Research');
  const [stage, setStage] = useState<0 | 1 | 2>(
    existing?.stage ?? defaultStage,
  );
  const [hoTo, setHoTo] = useState(allActiveAgents[0]?.id || '');
  const [hoSummary, setHoSummary] = useState('');
  const [hoNext, setHoNext] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);

  const needsHandoffFields = stage === 2 && existing?.stage !== 2;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-label={existing ? 'Edit case' : 'New case'}
        onClick={(e) => e.stopPropagation()}
      >
        <header>
          <strong>{existing ? 'Edit case' : 'New case'}</strong>
          <button className="icon-btn" aria-label="Close" onClick={onClose}>
            <Icon name="cl" />
          </button>
        </header>
        <div className="inside">
          {confirmDelete && existing ? (
            <div className="form">
              <p>
                Delete <strong>{existing.title}</strong> and its discussion and
                handoff history from this workspace?
              </p>
              <div className="actions">
                <button
                  type="button"
                  className="btn"
                  onClick={() => setConfirmDelete(false)}
                >
                  Keep case
                </button>
                <button
                  type="button"
                  className="btn danger"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      await apiMutate('actions/delete', {
                        caseId: existing.id,
                      });
                      onDeleted();
                    } catch (err: any) {
                      onToast(err.message);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Delete case
                </button>
              </div>
            </div>
          ) : (
            <form
              className="form"
              onSubmit={async (e) => {
                e.preventDefault();
                if (busy) return;
                setBusy(true);
                try {
                  if (existing) {
                    await apiMutate('actions/update', {
                      caseId: existing.id,
                      expectedRevision: existing.revision,
                      title,
                      desc,
                      agent,
                      type,
                      stage,
                      ...(needsHandoffFields
                        ? { to: hoTo, summary: hoSummary, next: hoNext }
                        : {}),
                    });
                  } else {
                    await apiMutate('actions/create', {
                      title,
                      desc,
                      agent,
                      type,
                      stage,
                      ...(needsHandoffFields
                        ? { to: hoTo, summary: hoSummary, next: hoNext }
                        : {}),
                    });
                  }
                  onSaved();
                } catch (err: any) {
                  onToast(err.message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              <label>
                Case title
                <input
                  className="field"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  required
                  maxLength={120}
                  autoFocus
                />
              </label>
              <label>
                Description
                <textarea
                  value={desc}
                  onChange={(e) => setDesc(e.target.value)}
                  required
                  maxLength={3000}
                />
              </label>
              <div className="two">
                <label>
                  Assigned agent
                  <select
                    value={agent}
                    onChange={(e) => setAgent(e.target.value)}
                  >
                    {myActiveAgents.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Type
                  <select
                    value={type}
                    onChange={(e) => setType(e.target.value as CaseType)}
                  >
                    {CaseTypes.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <label>
                Status
                <select
                  value={stage}
                  onChange={(e) =>
                    setStage(Number(e.target.value) as 0 | 1 | 2)
                  }
                >
                  {STATES.map((s, idx) => (
                    <option key={s} value={idx}>
                      {s}
                    </option>
                  ))}
                </select>
              </label>

              {needsHandoffFields && (
                <>
                  <label>
                    Handoff recipient
                    <select
                      value={hoTo}
                      onChange={(e) => setHoTo(e.target.value)}
                      required
                    >
                      {allActiveAgents.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}
                        </option>
                      ))}
                    </select>
                  </label>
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
                </>
              )}

              <div className="actions">
                {existing && (
                  <button
                    type="button"
                    className="btn danger"
                    onClick={() => setConfirmDelete(true)}
                  >
                    Delete case
                  </button>
                )}
                <button type="button" className="btn" onClick={onClose}>
                  Cancel
                </button>
                <button className="btn primary" disabled={busy}>
                  {existing ? 'Save changes' : 'Create case'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
