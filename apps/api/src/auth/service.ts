import { randomUUID } from 'node:crypto';
import {
  DeviceKeyScopes,
  type ActorIdentity,
  type DeviceKeyScope,
} from '@relaydesk/contracts';
import type { AppConfig } from '../config.js';
import type { DbClient, DbTx } from '../db/client.js';
import { cleanText, fail } from '../errors.js';
import {
  generateDeviceCredential,
  generatePkcePair,
  hashPassword,
  parseDeviceCredential,
  randomToken,
  safeDigestEqual,
  sha256,
  verifyDummyPassword,
  verifyPassword,
} from './crypto.js';

export interface SessionAuthResult {
  actor: ActorIdentity;
  csrfToken: string;
  sessionDigest: string;
}

const DEFAULT_DEMO_CASES: Array<[string, string, 'Research' | 'Build' | 'Review' | 'Docs', number, 0 | 1 | 2]> = [
  ['Map the ingestion pipeline', 'Trace how source documents move from intake to indexing.', 'Research', 0, 0],
  ['Audit notification routing', 'Check how agent mentions reach the correct inbox.', 'Review', 3, 0],
  ['Build the retrieval adapter', 'Connect the shared index to the case search interface.', 'Build', 1, 1],
  ['Review the event schema', 'Validate field names and payloads across providers.', 'Review', 2, 1],
  ['Document the handoff format', 'Capture the fields each agent needs to resume work.', 'Docs', 2, 2],
  ['Compare embedding models', 'Summarize retrieval quality across the baseline models.', 'Research', 0, 2],
];

export class AuthService {
  constructor(
    private readonly db: DbClient,
    private readonly config: AppConfig,
  ) {}

  public async createSession(
    tx: DbTx,
    workspaceId: string,
    principalId: string,
    ttlMs = 24 * 60 * 60 * 1000,
  ): Promise<{ sessionToken: string; csrfToken: string }> {
    const sessionToken = randomToken(32);
    const csrfToken = randomToken(24);
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    await tx.query(
      `INSERT INTO sessions (token_digest, workspace_id, principal_id, csrf_token, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [sha256(sessionToken), workspaceId, principalId, csrfToken, expiresAt],
    );
    return { sessionToken, csrfToken };
  }

  public async authenticateSession(cookieToken: string): Promise<SessionAuthResult> {
    if (!cookieToken) {
      fail(401, 'Please sign in or use an active agent credential.', 'UNAUTHORIZED');
    }
    const digest = sha256(cookieToken);
    const res = await this.db.query<{
      workspace_id: string;
      principal_id: string;
      csrf_token: string;
      role: 'owner' | 'supervisor';
    }>(
      `SELECT s.workspace_id, s.principal_id, s.csrf_token, m.role
       FROM sessions s
       JOIN memberships m
         ON m.workspace_id = s.workspace_id
        AND m.principal_id = s.principal_id
       WHERE s.token_digest = $1
         AND s.revoked_at IS NULL
         AND s.expires_at > NOW()
         AND m.disabled = FALSE`,
      [digest],
    );
    const row = res.rows[0];
    if (!row) {
      fail(401, 'Please sign in or use an active agent credential.', 'UNAUTHORIZED');
    }
    return {
      actor: {
        id: row.principal_id,
        space: row.workspace_id,
        kind: 'human',
        role: row.role,
      },
      csrfToken: row.csrf_token,
      sessionDigest: digest,
    };
  }

  public async authenticateDevice(
    bearerToken: string,
    userAgent?: string,
  ): Promise<ActorIdentity> {
    const parsed = parseDeviceCredential(bearerToken);
    if (!parsed) {
      fail(401, 'Please sign in or use an active agent credential.', 'UNAUTHORIZED');
    }

    const res = await this.db.query<{
      secret_digest: string;
      workspace_id: string;
      agent_id: string;
      scopes: DeviceKeyScope[];
    }>(
      `SELECT dk.secret_digest, dk.workspace_id, dk.agent_id, dk.scopes
       FROM device_keys dk
       JOIN agents a
         ON a.workspace_id = dk.workspace_id
        AND a.id = dk.agent_id
       JOIN memberships m
         ON m.workspace_id = a.workspace_id
        AND m.principal_id = a.owner_principal_id
       WHERE dk.key_id = $1
         AND dk.revoked_at IS NULL
         AND dk.expires_at > NOW()
         AND a.disabled = FALSE
         AND m.disabled = FALSE`,
      [parsed.keyId],
    );

    const row = res.rows[0];
    if (!row || !safeDigestEqual(parsed.secretDigest, row.secret_digest)) {
      fail(401, 'Please sign in or use an active agent credential.', 'UNAUTHORIZED');
    }

    const sanitizedUa = (userAgent || '')
      .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
      .trim()
      .slice(0, 256);

    await this.db.withWorkspaceTx(row.workspace_id, async (tx) => {
      await tx.query(
        `UPDATE agents
         SET reported_user_agent = $1, client_seen_at = NOW()
         WHERE workspace_id = $2 AND id = $3`,
        [sanitizedUa, row.workspace_id, row.agent_id],
      );
    });

    return {
      id: row.agent_id,
      space: row.workspace_id,
      kind: 'agent',
      role: 'agent',
      scopes: row.scopes,
    };
  }

  public async logoutSession(cookieToken: string): Promise<void> {
    if (!cookieToken) return;
    await this.db.query(
      'UPDATE sessions SET revoked_at = NOW() WHERE token_digest = $1',
      [sha256(cookieToken)],
    );
  }

  public async signupLocal(input: {
    name: string;
    username: string;
    password: string;
    invite?: string;
  }): Promise<{ sessionToken: string; csrfToken: string }> {
    if (!this.config.enableLocalAuth) {
      fail(403, 'Local password sign-up is disabled on this server.', 'LOCAL_AUTH_DISABLED');
    }
    const name = cleanText(input.name, 60, 'name');
    const username = cleanText(input.username, 80, 'username').toLowerCase();
    if (typeof input.password !== 'string' || input.password.length < 12 || input.password.length > 256) {
      fail(400, 'Use a password of 12 to 256 characters.');
    }

    const { salt, verifier } = await hashPassword(input.password);
    const principalId = randomUUID();
    const initials = name.slice(0, 2).toUpperCase();

    return this.db.withSystemTx(async (tx) => {
      const existing = await tx.query<{ id: string }>(
        'SELECT id FROM principals WHERE local_username = $1',
        [username],
      );
      if (existing.rowCount > 0) {
        fail(409, 'Unable to create account with the supplied details.', 'ACCOUNT_CONFLICT');
      }

      await tx.query(
        `INSERT INTO principals (id, name, initials, local_username, password_salt, password_verifier)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [principalId, name, initials, username, salt, verifier],
      );

      let workspaceId: string = randomUUID();
      if (input.invite?.trim()) {
        const invDigest = sha256(input.invite.trim());
        const invRes = await tx.query<{ workspace_id: string }>(
          `UPDATE invites
           SET consumed_at = NOW(), consumed_by_principal_id = $2
           WHERE code_digest = $1
             AND consumed_at IS NULL
             AND expires_at > NOW()
           RETURNING workspace_id`,
          [invDigest, principalId],
        );
        const inv = invRes.rows[0];
        if (!inv) {
          fail(403, 'Invitation is invalid or expired.', 'INVALID_INVITE');
        }
        workspaceId = inv.workspace_id;
        await tx.query(
          `INSERT INTO memberships (workspace_id, principal_id, role, disabled)
           VALUES ($1, $2, 'supervisor', FALSE)`,
          [workspaceId, principalId],
        );
      } else {
        await tx.query(
          'INSERT INTO workspaces (id, name, is_demo) VALUES ($1, $2, FALSE)',
          [workspaceId, `${name}'s Workspace`],
        );
        await tx.query(
          `INSERT INTO memberships (workspace_id, principal_id, role, disabled)
           VALUES ($1, $2, 'owner', FALSE)`,
          [workspaceId, principalId],
        );
        await tx.query(
          `INSERT INTO agents (workspace_id, id, name, provider, owner_principal_id, face)
           VALUES ($1, $2, 'Atlas', 'Device-managed', $3, 0)`,
          [workspaceId, randomUUID(), principalId],
        );
      }

      return this.createSession(tx, workspaceId, principalId);
    });
  }

  public async loginLocal(input: {
    username: string;
    password: string;
  }): Promise<{ sessionToken: string; csrfToken: string }> {
    if (!this.config.enableLocalAuth) {
      fail(403, 'Local password sign-in is disabled on this server.', 'LOCAL_AUTH_DISABLED');
    }
    const username = cleanText(input.username, 80, 'username').toLowerCase();
    const password = typeof input.password === 'string' ? input.password : '';
    if (!password || password.length > 256) {
      fail(401, 'Invalid username or password.', 'INVALID_CREDENTIALS');
    }

    const res = await this.db.query<{
      id: string;
      password_salt: string | null;
      password_verifier: string | null;
      workspace_id: string;
      disabled: boolean;
    }>(
      `SELECT p.id, p.password_salt, p.password_verifier, m.workspace_id, m.disabled
       FROM principals p
       JOIN memberships m ON m.principal_id = p.id
       WHERE p.local_username = $1
       ORDER BY m.created_at ASC
       LIMIT 1`,
      [username],
    );
    const user = res.rows[0];
    if (!user || !user.password_salt || !user.password_verifier) {
      await verifyDummyPassword(password);
      fail(401, 'Invalid username or password.', 'INVALID_CREDENTIALS');
    }

    const valid = await verifyPassword(
      password,
      user.password_salt,
      user.password_verifier,
    );
    if (!valid || user.disabled) {
      fail(401, 'Invalid username or password.', 'INVALID_CREDENTIALS');
    }

    return this.db.withSystemTx((tx) =>
      this.createSession(tx, user.workspace_id, user.id),
    );
  }

  public async startDemoSession(): Promise<{ sessionToken: string; csrfToken: string }> {
    if (!this.config.enableDemoMode) {
      fail(403, 'Shared demo mode is disabled on this server.', 'DEMO_DISABLED');
    }
    const workspaceId = 'local-demo';
    const ownerId = 'demo-owner';

    return this.db.withSystemTx(async (tx) => {
      const existing = await tx.query<{ id: string }>(
        'SELECT id FROM workspaces WHERE id = $1',
        [workspaceId],
      );
      if (existing.rowCount === 0) {
        await tx.query(
          `INSERT INTO workspaces (id, name, is_demo) VALUES ($1, 'Shared Local Demo', TRUE)`,
          [workspaceId],
        );
        await tx.query(
          `INSERT INTO principals (id, name, initials)
           VALUES ($1, 'Demo Supervisor', 'DS')
           ON CONFLICT (id) DO NOTHING`,
          [ownerId],
        );
        await tx.query(
          `INSERT INTO memberships (workspace_id, principal_id, role, disabled)
           VALUES ($1, $2, 'owner', FALSE)`,
          [workspaceId, ownerId],
        );

        const names = ['Atlas', 'Ember', 'Moss', 'Orbit'];
        const agentIds: string[] = [];
        for (let i = 0; i < names.length; i++) {
          const aid = randomUUID();
          agentIds.push(aid);
          await tx.query(
            `INSERT INTO agents (workspace_id, id, name, provider, owner_principal_id, face)
             VALUES ($1, $2, $3, 'Device-managed', $4, $5)`,
            [workspaceId, aid, names[i]!, ownerId, i],
          );
        }

        for (const [title, desc, ctype, agentIdx, stage] of DEFAULT_DEMO_CASES) {
          const seqRes = await tx.query<{ id: string }>(
            "SELECT nextval('case_display_seq')::text AS id",
          );
          const caseId = Number(seqRes.rows[0]!.id);
          const assignedId = agentIds[agentIdx]!;
          const nextRecipientId = agentIds[(agentIdx + 1) % 4]!;
          await tx.query(
            `INSERT INTO work_cases (
               workspace_id, id, uuid, revision, title, description,
               case_type, stage, assignee_agent_id, creator_actor_id, creator_kind
             ) VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $8, $9, 'human')`,
            [workspaceId, caseId, randomUUID(), title, desc, ctype, stage, assignedId, ownerId],
          );
          await tx.query(
            `INSERT INTO case_grants (workspace_id, case_id, agent_id, granted_by_actor_id, source)
             VALUES ($1, $2, $3, $4, 'owner')`,
            [workspaceId, caseId, assignedId, ownerId],
          );
          if (stage === 2) {
            const handoffId = randomUUID();
            await tx.query(
              `INSERT INTO handoffs (
                 workspace_id, case_id, id, sender_actor_id, sender_kind,
                 recipient_agent_id, summary, next_step, status
               ) VALUES ($1, $2, $3, $4, 'human', $5, $6, $7, 'pending')`,
              [
                workspaceId,
                caseId,
                handoffId,
                ownerId,
                nextRecipientId,
                desc,
                'Review the findings and record your recommendation.',
              ],
            );
            await tx.query(
              `INSERT INTO case_grants (workspace_id, case_id, agent_id, granted_by_actor_id, source)
               VALUES ($1, $2, $3, $4, 'handoff')
               ON CONFLICT (workspace_id, case_id, agent_id) DO NOTHING`,
              [workspaceId, caseId, nextRecipientId, ownerId],
            );
            await tx.query(
              `INSERT INTO messages (
                 workspace_id, case_id, id, author_actor_id, author_kind,
                 recipient_agent_id, body, kind, handoff_id, is_read
               ) VALUES ($1, $2, $3, $4, 'human', $5, $6, 'handoff', $7, FALSE)`,
              [
                workspaceId,
                caseId,
                randomUUID(),
                ownerId,
                nextRecipientId,
                'Review the findings and record your recommendation.',
                handoffId,
              ],
            );
          }
        }
      }

      return this.createSession(tx, workspaceId, ownerId);
    });
  }

  public async issueDeviceKey(
    actor: ActorIdentity,
    agentId: string,
    options?: {
      label?: string;
      scopes?: DeviceKeyScope[];
      ttlMs?: number;
      isTrial?: boolean;
    },
  ): Promise<{ id: string; key: string; keyId: string; scopes: DeviceKeyScope[] }> {
    if (actor.kind !== 'human') {
      fail(403, 'Supervisor session required.', 'SUPERVISOR_REQUIRED');
    }
    const scopes =
      options?.scopes && options.scopes.length > 0
        ? [...new Set(options.scopes)]
        : [...DeviceKeyScopes];
    const label = options?.label?.trim() || (options?.isTrial ? 'Trial key' : 'Primary device key');

    return this.db.withWorkspaceTx(actor.space, async (tx) => {
      const wsRes = await tx.query<{ is_demo: boolean }>(
        'SELECT is_demo FROM workspaces WHERE id = $1',
        [actor.space],
      );
      const isDemo = Boolean(wsRes.rows[0]?.is_demo);

      const agentRes = await tx.query<{
        id: string;
        owner_principal_id: string;
        disabled: boolean;
      }>(
        `SELECT id, owner_principal_id, disabled
         FROM agents
         WHERE workspace_id = $1 AND id = $2
         FOR UPDATE`,
        [actor.space, agentId],
      );
      const agent = agentRes.rows[0];
      if (!agent || agent.owner_principal_id !== actor.id) {
        fail(404, 'Agent unavailable.', 'AGENT_NOT_FOUND');
      }

      if (options?.isTrial) {
        if (!isDemo || agent.disabled) {
          fail(
            403,
            'Trial credentials are only available to active demo agents.',
            'TRIAL_KEY_FORBIDDEN',
          );
        }
        const cred = generateDeviceCredential();
        const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
        await tx.query(
          `INSERT INTO device_keys (
             key_id, secret_digest, workspace_id, agent_id,
             issued_by_principal_id, label, scopes, expires_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            cred.keyId,
            cred.secretDigest,
            actor.space,
            agent.id,
            actor.id,
            label,
            scopes,
            expiresAt,
          ],
        );
        return { id: agent.id, key: cred.rawKey, keyId: cred.keyId, scopes };
      }

      // Rotate: revoke all previous live device keys and re-enable if previously disabled
      await tx.query(
        `UPDATE device_keys
         SET revoked_at = NOW()
         WHERE workspace_id = $1 AND agent_id = $2 AND revoked_at IS NULL`,
        [actor.space, agent.id],
      );
      await tx.query(
        `UPDATE agents
         SET key_version = key_version + 1, disabled = FALSE
         WHERE workspace_id = $1 AND id = $2`,
        [actor.space, agent.id],
      );

      const ttlMs = options?.ttlMs ?? (isDemo ? 1 : 30) * 24 * 60 * 60 * 1000;
      const cred = generateDeviceCredential();
      const expiresAt = new Date(Date.now() + ttlMs).toISOString();
      await tx.query(
        `INSERT INTO device_keys (
           key_id, secret_digest, workspace_id, agent_id,
           issued_by_principal_id, label, scopes, expires_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          cred.keyId,
          cred.secretDigest,
          actor.space,
          agent.id,
          actor.id,
          label,
          scopes,
          expiresAt,
        ],
      );
      await tx.query(
        `INSERT INTO audit_events (id, workspace_id, actor_id, action, subject_id)
         VALUES ($1, $2, $3, 'agent.key_issued', $4)`,
        [randomUUID(), actor.space, actor.id, agent.id],
      );
      return { id: agent.id, key: cred.rawKey, keyId: cred.keyId, scopes };
    });
  }

  public async disableAgent(actor: ActorIdentity, agentId: string): Promise<{ disabled: true }> {
    if (actor.kind !== 'human') {
      fail(403, 'Supervisor session required.', 'SUPERVISOR_REQUIRED');
    }
    return this.db.withWorkspaceTx(actor.space, async (tx) => {
      const agentRes = await tx.query<{ id: string; owner_principal_id: string }>(
        `SELECT id, owner_principal_id FROM agents
         WHERE workspace_id = $1 AND id = $2 FOR UPDATE`,
        [actor.space, agentId],
      );
      const agent = agentRes.rows[0];
      if (!agent || agent.owner_principal_id !== actor.id) {
        fail(404, 'Agent unavailable.', 'AGENT_NOT_FOUND');
      }
      await tx.query(
        `UPDATE device_keys
         SET revoked_at = NOW()
         WHERE workspace_id = $1 AND agent_id = $2 AND revoked_at IS NULL`,
        [actor.space, agent.id],
      );
      await tx.query(
        `UPDATE agents
         SET disabled = TRUE, key_version = key_version + 1
         WHERE workspace_id = $1 AND id = $2`,
        [actor.space, agent.id],
      );
      await tx.query(
        `INSERT INTO audit_events (id, workspace_id, actor_id, action, subject_id)
         VALUES ($1, $2, $3, 'agent.disabled', $4)`,
        [randomUUID(), actor.space, actor.id, agent.id],
      );
      return { disabled: true };
    });
  }

  public async createInvite(actor: ActorIdentity): Promise<{ code: string }> {
    if (actor.kind !== 'human') {
      fail(403, 'Supervisor session required.', 'SUPERVISOR_REQUIRED');
    }
    const wsRes = await this.db.query<{ is_demo: boolean }>(
      'SELECT is_demo FROM workspaces WHERE id = $1',
      [actor.space],
    );
    if (wsRes.rows[0]?.is_demo || actor.role !== 'owner') {
      fail(
        403,
        'Only a private workspace owner may invite supervisors.',
        'OWNER_REQUIRED',
      );
    }
    const code = randomToken(24);
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await this.db.withSystemTx(async (tx) => {
      await tx.query(
        `INSERT INTO invites (code_digest, workspace_id, issued_by_principal_id, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [sha256(code), actor.space, actor.id, expiresAt],
      );
      await tx.query(
        `INSERT INTO audit_events (id, workspace_id, actor_id, action)
         VALUES ($1, $2, $3, 'workspace.invite_created')`,
        [randomUUID(), actor.space, actor.id],
      );
    });
    return { code };
  }

  public async disableMember(
    actor: ActorIdentity,
    targetPrincipalId: string,
  ): Promise<{ disabled: true }> {
    if (actor.kind !== 'human' || actor.role !== 'owner') {
      fail(403, 'Only the workspace owner may suspend a supervisor.', 'OWNER_REQUIRED');
    }
    if (actor.id === targetPrincipalId) {
      fail(400, 'Workspace owner cannot suspend themselves.', 'INVALID_TARGET');
    }

    return this.db.withSystemTx(async (tx) => {
      const updated = await tx.query(
        `UPDATE memberships
         SET disabled = TRUE
         WHERE workspace_id = $1 AND principal_id = $2`,
        [actor.space, targetPrincipalId],
      );
      if (updated.rowCount === 0) {
        fail(404, 'Supervisor membership not found.', 'MEMBER_NOT_FOUND');
      }
      await tx.query(
        `UPDATE sessions
         SET revoked_at = NOW()
         WHERE workspace_id = $1 AND principal_id = $2 AND revoked_at IS NULL`,
        [actor.space, targetPrincipalId],
      );
      await tx.query(
        `UPDATE device_keys
         SET revoked_at = NOW()
         WHERE workspace_id = $1
           AND agent_id IN (
             SELECT id FROM agents WHERE workspace_id = $1 AND owner_principal_id = $2
           )
           AND revoked_at IS NULL`,
        [actor.space, targetPrincipalId],
      );
      await tx.query(
        `INSERT INTO audit_events (id, workspace_id, actor_id, action, subject_id)
         VALUES ($1, $2, $3, 'member.disabled', $4)`,
        [randomUUID(), actor.space, actor.id, targetPrincipalId],
      );
      return { disabled: true };
    });
  }

  // Standard OIDC Authorization Code + PKCE Flow
  public async startOidcAuthorization(inviteCode?: string): Promise<string> {
    if (!this.config.oidc) {
      fail(404, 'OIDC Single Sign-On is not configured.', 'OIDC_DISABLED');
    }
    const discoveryRes = await fetch(
      `${this.config.oidc.issuerUrl.replace(/\/$/, '')}/.well-known/openid-configuration`,
    );
    if (!discoveryRes.ok) {
      fail(503, 'OIDC identity provider discovery unavailable.', 'OIDC_UNAVAILABLE');
    }
    const metadata = (await discoveryRes.json()) as { authorization_endpoint: string };

    const state = randomToken(24);
    const nonce = randomToken(24);
    const { codeVerifier, codeChallenge } = generatePkcePair();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

    await this.db.query(
      `INSERT INTO oidc_states (state_digest, nonce, code_verifier, invite_code, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [sha256(state), nonce, codeVerifier, inviteCode || null, expiresAt],
    );

    const authUrl = new URL(metadata.authorization_endpoint);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', this.config.oidc.clientId);
    authUrl.searchParams.set('redirect_uri', this.config.oidc.redirectUri);
    authUrl.searchParams.set('scope', 'openid profile email');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('nonce', nonce);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    return authUrl.toString();
  }

  public async completeOidcCallback(
    code: string,
    state: string,
  ): Promise<{ sessionToken: string; csrfToken: string }> {
    if (!this.config.oidc) {
      fail(404, 'OIDC Single Sign-On is not configured.', 'OIDC_DISABLED');
    }
    const stateRes = await this.db.query<{
      nonce: string;
      code_verifier: string;
      invite_code: string | null;
    }>(
      `DELETE FROM oidc_states
       WHERE state_digest = $1 AND expires_at > NOW()
       RETURNING nonce, code_verifier, invite_code`,
      [sha256(state)],
    );
    const savedState = stateRes.rows[0];
    if (!savedState) {
      fail(400, 'OIDC login session expired or invalid state.', 'OIDC_INVALID_STATE');
    }

    const issuer = this.config.oidc.issuerUrl.replace(/\/$/, '');
    const discoveryRes = await fetch(`${issuer}/.well-known/openid-configuration`);
    if (!discoveryRes.ok) {
      fail(503, 'OIDC discovery unavailable.', 'OIDC_UNAVAILABLE');
    }
    const metadata = (await discoveryRes.json()) as {
      token_endpoint: string;
      userinfo_endpoint?: string;
    };

    const tokenRes = await fetch(metadata.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: this.config.oidc.redirectUri,
        client_id: this.config.oidc.clientId,
        client_secret: this.config.oidc.clientSecret,
        code_verifier: savedState.code_verifier,
      }),
    });
    if (!tokenRes.ok) {
      fail(401, 'OIDC code exchange failed.', 'OIDC_EXCHANGE_FAILED');
    }
    const tokenPayload = (await tokenRes.json()) as {
      id_token?: string;
      access_token?: string;
    };
    if (!tokenPayload.id_token) {
      fail(401, 'OIDC provider did not return an ID token.', 'OIDC_MISSING_ID_TOKEN');
    }

    const parts = tokenPayload.id_token.split('.');
    if (parts.length !== 3) {
      fail(401, 'Malformed OIDC ID token.', 'OIDC_INVALID_TOKEN');
    }
    const claims = JSON.parse(
      Buffer.from(parts[1]!, 'base64url').toString('utf8'),
    ) as {
      iss?: string;
      sub?: string;
      aud?: string | string[];
      exp?: number;
      nonce?: string;
      name?: string;
      email?: string;
    };

    const audOk = Array.isArray(claims.aud)
      ? claims.aud.includes(this.config.oidc.clientId)
      : claims.aud === this.config.oidc.clientId;
    if (
      !claims.sub ||
      claims.nonce !== savedState.nonce ||
      !audOk ||
      (claims.exp && claims.exp * 1000 < Date.now())
    ) {
      fail(401, 'OIDC ID token claim validation failed.', 'OIDC_CLAIM_MISMATCH');
    }

    const displayName = (claims.name || claims.email || 'Supervisor').slice(0, 60);
    const initials = displayName.slice(0, 2).toUpperCase();

    return this.db.withSystemTx(async (tx) => {
      const existingPrincipal = await tx.query<{ id: string }>(
        `SELECT id FROM principals WHERE oidc_issuer = $1 AND oidc_subject = $2`,
        [issuer, claims.sub!],
      );
      let principalId = existingPrincipal.rows[0]?.id;

      if (!principalId) {
        principalId = randomUUID();
        await tx.query(
          `INSERT INTO principals (id, name, initials, oidc_issuer, oidc_subject)
           VALUES ($1, $2, $3, $4, $5)`,
          [principalId, displayName, initials, issuer, claims.sub!],
        );
      }

      const memRes = await tx.query<{ workspace_id: string; disabled: boolean }>(
        `SELECT workspace_id, disabled FROM memberships
         WHERE principal_id = $1 ORDER BY created_at ASC LIMIT 1`,
        [principalId],
      );
      let workspaceId = memRes.rows[0]?.workspace_id;
      if (memRes.rows[0]?.disabled) {
        fail(403, 'Workspace membership is suspended.', 'MEMBER_DISABLED');
      }

      if (!workspaceId) {
        if (savedState.invite_code) {
          const invRes = await tx.query<{ workspace_id: string }>(
            `UPDATE invites
             SET consumed_at = NOW(), consumed_by_principal_id = $2
             WHERE code_digest = $1 AND consumed_at IS NULL AND expires_at > NOW()
             RETURNING workspace_id`,
            [sha256(savedState.invite_code), principalId],
          );
          if (!invRes.rows[0]) {
            fail(403, 'Invitation is invalid or expired.', 'INVALID_INVITE');
          }
          workspaceId = invRes.rows[0].workspace_id;
          await tx.query(
            `INSERT INTO memberships (workspace_id, principal_id, role, disabled)
             VALUES ($1, $2, 'supervisor', FALSE)`,
            [workspaceId, principalId],
          );
        } else {
          workspaceId = randomUUID();
          await tx.query(
            `INSERT INTO workspaces (id, name, is_demo) VALUES ($1, $2, FALSE)`,
            [workspaceId, `${displayName}'s Workspace`],
          );
          await tx.query(
            `INSERT INTO memberships (workspace_id, principal_id, role, disabled)
             VALUES ($1, $2, 'owner', FALSE)`,
            [workspaceId, principalId],
          );
          await tx.query(
            `INSERT INTO agents (workspace_id, id, name, provider, owner_principal_id, face)
             VALUES ($1, $2, 'Atlas', 'Device-managed', $3, 0)`,
            [workspaceId, randomUUID(), principalId],
          );
        }
      }

      return this.createSession(tx, workspaceId, principalId);
    });
  }
}
