import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import fastifyStatic from '@fastify/static';
import swagger from '@fastify/swagger';
import {
  TypeBoxTypeProvider,
  TypeBoxValidatorCompiler,
} from '@fastify/type-provider-typebox';
import {
  AckInboxBodySchema,
  AuthConfigResponseSchema,
  ClaimHandoffBodySchema,
  CreateCaseBodySchema,
  DeleteCaseBodySchema,
  GrantCaseAccessBodySchema,
  IssueDeviceKeyBodySchema,
  LoginRequestSchema,
  PostMessageBodySchema,
  PublishHandoffBodySchema,
  ReserveUploadBodySchema,
  ReviewObjectiveBodySchema,
  SaveAgentBodySchema,
  SaveGradeBodySchema,
  SignupRequestSchema,
  TransferAgentBodySchema,
  UpdateCaseBodySchema,
  VoteResultBodySchema,
  type ActorIdentity,
} from '@relaydesk/contracts';
import { Type } from '@sinclair/typebox';
import { sha256 } from './auth/crypto.js';
import { assertAgent, assertHuman, readAuthorizedCase } from './auth/policy.js';
import { RateLimiter } from './auth/rate-limit.js';
import { AuthService } from './auth/service.js';
import type { AppConfig } from './config.js';
import type { DbClient } from './db/client.js';
import { AppError, fail } from './errors.js';
import { WorkspaceEventHub } from './events/hub.js';
import { MaintenanceWorker } from './jobs/worker.js';
import {
  downloadVerifiedArtifact,
  finalizeReservedUpload,
  reserveArtifactUpload,
  uploadArtifactDirect,
} from './modules/artifacts.js';
import {
  acceptAgentTransferInTx,
  ackInboxInTx,
  claimHandoffInTx,
  createCaseInTx,
  deleteCaseInTx,
  getAgentViewByIdInTx,
  getBoardSnapshot,
  getCaseDetailInTx,
  getCaseSummaryInTx,
  getHandoffByIdInTx,
  getMessageByIdInTx,
  grantCaseAccessInTx,
  pollAgentInbox,
  postMessageInTx,
  projectHandoffClaimInTx,
  publishHandoffInTx,
  requestAgentTransferInTx,
  revokeCaseAccessInTx,
  saveAgentInTx,
  updateCaseInTx,
} from './modules/cases.js';
import { executeIdempotent } from './modules/idempotency.js';
import {
  getObjectiveDecisionByKeyInTx,
  getObjectiveViewInTx,
  reviewObjectiveInTx,
} from './modules/objectives.js';
import {
  computeGradeSummary,
  getAgentGradeProfileInTx,
  getPeerGradeByIdInTx,
  projectVoteStateInTx,
  savePeerGradeInTx,
  voteOnResultInTx,
} from './modules/reviews.js';
import type { ObjectStore } from './storage/object-store.js';

export interface ServerDependencies {
  config: AppConfig;
  db: DbClient;
  objects: ObjectStore;
  worker?: MaintenanceWorker;
}

export async function buildServer(
  deps: ServerDependencies,
): Promise<FastifyInstance> {
  const { config, db, objects } = deps;
  const auth = new AuthService(db, config);
  const limiter = new RateLimiter();
  const events = new WorkspaceEventHub();

  const app = Fastify({
    logger: config.nodeEnv !== 'test',
    bodyLimit: 64 * 1024, // JSON routes bounded at 64 KiB; binary upload streams handle their own cap
    requestTimeout: 30_000,
    connectionTimeout: 10_000,
    keepAliveTimeout: 5_000,
  })
    .setValidatorCompiler(TypeBoxValidatorCompiler)
    .withTypeProvider<TypeBoxTypeProvider>();

  // Accept raw binary streams for artifact upload endpoints without buffering in Fastify's JSON parser
  app.addContentTypeParser(
    'application/octet-stream',
    (_req, payload, done) => {
      done(null, payload);
    },
  );
  app.addContentTypeParser('*', (req, payload, done) => {
    const ct = req.headers['content-type'] || '';
    if (ct.startsWith('application/json')) {
      let raw = '';
      payload.setEncoding('utf8');
      payload.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 65_536) {
          done(new AppError(413, 'PAYLOAD_TOO_LARGE', 'Payload too large.'));
        }
      });
      payload.on('end', () => {
        try {
          const parsed = JSON.parse(raw || '{}');
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            done(new AppError(400, 'BAD_REQUEST', 'Expected a JSON object.'));
            return;
          }
          done(null, parsed);
        } catch {
          done(new AppError(400, 'BAD_REQUEST', 'Expected a JSON object.'));
        }
      });
      return;
    }
    done(null, payload);
  });

  await app.register(cookie);
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        fontSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
      },
    },
    crossOriginEmbedderPolicy: false,
    frameguard: { action: 'deny' },
    referrerPolicy: { policy: 'no-referrer' },
    hsts: config.cookieSecure
      ? { maxAge: 63_072_000, includeSubDomains: true }
      : false,
  });

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Relaydesk API',
        version: '1.0.0',
        description:
          'Authenticated multi-agent case collaboration, explicit access grants, versioned artifacts, and peer reviews.',
      },
    },
  });

  // Origin & CSRF guard hook for /v1 routes
  const allowedOriginSet = new Set(config.trustedOrigins);
  app.addHook('onRequest', async (req, reply) => {
    reply.header('X-Request-Id', req.id);
    if (req.url.startsWith('/v1/')) {
      reply.header('Cache-Control', 'no-store');
    }

    const originHeader = req.headers.origin;
    if (originHeader && config.nodeEnv === 'production') {
      if (!allowedOriginSet.has(originHeader)) {
        fail(403, 'Invalid request origin.', 'INVALID_ORIGIN');
      }
    } else if (originHeader && req.headers.host) {
      const expectedHttp = `http://${req.headers.host}`;
      const expectedHttps = `https://${req.headers.host}`;
      if (
        originHeader !== expectedHttp &&
        originHeader !== expectedHttps &&
        !allowedOriginSet.has(originHeader)
      ) {
        fail(403, 'Invalid request origin.', 'INVALID_ORIGIN');
      }
    }

    // Require explicit same-origin UI header on cookie-authenticated state-changing requests
    const isMutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
    const hasBearer = /^Bearer \S+/.test(req.headers.authorization || '');
    if (
      req.url.startsWith('/v1/') &&
      isMutating &&
      !hasBearer &&
      req.headers['x-relaydesk'] !== 'ui'
    ) {
      fail(403, 'Missing same-origin request header.', 'CSRF_HEADER_REQUIRED');
    }
  });

  // Structured, redacted error handler
  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof AppError) {
      reply.status(err.status).send({
        error: err.message,
        code: err.code,
        requestId: req.id,
      });
      return;
    }
    if (err?.validation) {
      reply.status(400).send({
        error: 'Request validation failed: check field types and lengths.',
        code: 'VALIDATION_ERROR',
        requestId: req.id,
      });
      return;
    }
    if (err?.status && err.status >= 400 && err.status < 500) {
      reply.status(err.status).send({
        error: err.message || 'Invalid request.',
        code: err.code || 'BAD_REQUEST',
        requestId: req.id,
      });
      return;
    }
    req.log.error({ errName: err?.name, reqId: req.id }, 'Unhandled server error');
    reply.status(500).send({
      error: 'Storage or service unavailable.',
      code: 'INTERNAL_ERROR',
      requestId: req.id,
    });
  });

  function setSessionCookies(
    reply: FastifyReply,
    sessionToken: string,
    csrfToken: string,
  ): void {
    reply.setCookie('rd_session', sessionToken, {
      path: '/',
      httpOnly: true,
      sameSite: 'strict',
      secure: config.cookieSecure,
      maxAge: 86_400,
    });
    reply.setCookie('rd_csrf', csrfToken, {
      path: '/',
      httpOnly: false,
      sameSite: 'strict',
      secure: config.cookieSecure,
      maxAge: 86_400,
    });
  }

  async function resolveActor(req: FastifyRequest): Promise<{
    actor: ActorIdentity;
    reverify: () => Promise<void>;
  }> {
    const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization || '')?.[1];
    if (bearer) {
      const actor = await auth.authenticateDevice(
        bearer,
        req.headers['user-agent'],
      );
      limiter.consume(`actor:${actor.id}`, 300);
      return {
        actor,
        reverify: async () => {
          await auth.authenticateDevice(bearer);
        },
      };
    }

    const sessionCookie = req.cookies.rd_session || '';
    const session = await auth.authenticateSession(sessionCookie);
    limiter.consume(`actor:${session.actor.id}`, 300);

    // Optional secondary CSRF token check when client supplies X-CSRF-Token
    const csrfHeader = req.headers['x-csrf-token'];
    if (csrfHeader && csrfHeader !== session.csrfToken) {
      fail(403, 'Invalid CSRF token.', 'CSRF_MISMATCH');
    }

    return {
      actor: session.actor,
      reverify: async () => {
        await auth.authenticateSession(sessionCookie);
      },
    };
  }

  // Health & OpenAPI Probes
  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/readyz', async (_req, reply) => {
    const dbOk = await db.ping().catch(() => false);
    if (!dbOk) {
      return reply.status(503).send({ status: 'degraded', db: false });
    }
    return { status: 'ready', db: db.kind, storage: objects.name };
  });
  app.get('/v1/openapi.json', async () => app.swagger());

  // Auth Configuration & Authentication Endpoints
  app.get(
    '/v1/auth/config',
    { schema: { response: { 200: AuthConfigResponseSchema } } },
    async () => ({
      localAuthEnabled: config.enableLocalAuth,
      demoModeEnabled: config.enableDemoMode,
      oidcEnabled: Boolean(config.oidc),
      oidcProviderLabel: config.oidc?.providerLabel,
    }),
  );

  app.get('/v1/auth/oidc/start', async (req, reply) => {
    limiter.consume(`oidc-ip:${req.ip}`, 20);
    const query = req.query as { invite?: string };
    const redirectUrl = await auth.startOidcAuthorization(query?.invite);
    return reply.redirect(redirectUrl);
  });

  app.get('/v1/auth/oidc/callback', async (req, reply) => {
    limiter.consume(`oidc-ip:${req.ip}`, 20);
    const query = req.query as { code?: string; state?: string };
    if (!query?.code || !query?.state) {
      fail(400, 'Missing OIDC code or state.', 'OIDC_BAD_CALLBACK');
    }
    const { sessionToken, csrfToken } = await auth.completeOidcCallback(
      query.code,
      query.state,
    );
    setSessionCookies(reply, sessionToken, csrfToken);
    return reply.redirect('/');
  });

  app.post('/v1/demo', async (req, reply) => {
    limiter.consume(`demo-ip:${req.ip}`, 30);
    const { sessionToken, csrfToken } = await auth.startDemoSession();
    setSessionCookies(reply, sessionToken, csrfToken);
    return { ok: true };
  });

  app.post(
    '/v1/login',
    { schema: { body: LoginRequestSchema } },
    async (req, reply) => {
      const normUser = req.body.username.trim().toLowerCase();
      // Multi-dimensional rate limiting: per-IP AND per-(IP, account) — never a single global bucket!
      limiter.consume(`login-ip:${req.ip}`, 30);
      limiter.consume(`login-acct:${req.ip}:${sha256(normUser)}`, 10);
      const { sessionToken, csrfToken } = await auth.loginLocal(req.body);
      setSessionCookies(reply, sessionToken, csrfToken);
      return { ok: true };
    },
  );

  app.post(
    '/v1/signup',
    { schema: { body: SignupRequestSchema } },
    async (req, reply) => {
      limiter.consume(`signup-ip:${req.ip}`, 15);
      const { sessionToken, csrfToken } = await auth.signupLocal(req.body);
      setSessionCookies(reply, sessionToken, csrfToken);
      return { ok: true };
    },
  );

  app.post('/v1/logout', async (req, reply) => {
    const { actor } = await resolveActor(req);
    assertHuman(actor);
    await auth.logoutSession(req.cookies.rd_session || '');
    reply.clearCookie('rd_session', { path: '/' });
    reply.clearCookie('rd_csrf', { path: '/' });
    return { ok: true };
  });

  app.get('/v1/me', async (req) => {
    const { actor } = await resolveActor(req);
    return actor;
  });

  // Real-time lightweight SSE workspace invalidation stream (eliminates 4s full-board polling!)
  app.get('/v1/events', async (req, reply) => {
    const { actor } = await resolveActor(req);
    assertHuman(actor);

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    reply.raw.write(`event: connected\ndata: ${JSON.stringify({ space: actor.space })}\n\n`);

    const unsubscribe = events.subscribe(actor.space, (evt) => {
      reply.raw.write(`event: invalidate\ndata: ${JSON.stringify(evt)}\n\n`);
    });
    const heartbeat = setInterval(() => {
      reply.raw.write(': ping\n\n');
    }, 20_000);
    heartbeat.unref();

    req.raw.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });

    return reply;
  });

  // Workspace Board, Invites & Member Offboarding
  app.get('/v1/board', async (req) => {
    const { actor } = await resolveActor(req);
    return getBoardSnapshot(db, actor, objects.name);
  });

  app.post('/v1/invite', async (req, reply) => {
    const { actor } = await resolveActor(req);
    const invite = await auth.createInvite(actor);
    events.publish(actor.space, 'board');
    return reply.status(201).send(invite);
  });

  app.post(
    '/v1/members/:principalId/disable',
    {
      schema: {
        params: Type.Object({ principalId: Type.String({ maxLength: 64 }) }),
      },
    },
    async (req) => {
      const { actor } = await resolveActor(req);
      const out = await auth.disableMember(actor, req.params.principalId);
      events.publish(actor.space, 'board');
      return out;
    },
  );

  // Agents, Credentials, Transfers & Peer Grades
  app.post(
    '/v1/agents/:agentId/key',
    {
      schema: {
        params: Type.Object({ agentId: Type.String({ maxLength: 64 }) }),
        body: Type.Optional(IssueDeviceKeyBodySchema),
      },
    },
    async (req) => {
      const { actor } = await resolveActor(req);
      const issued = await auth.issueDeviceKey(actor, req.params.agentId, {
        label: req.body?.label,
        scopes: req.body?.scopes,
      });
      events.publish(actor.space, 'agents');
      return issued;
    },
  );

  app.post(
    '/v1/agents/:agentId/trial-key',
    {
      schema: {
        params: Type.Object({ agentId: Type.String({ maxLength: 64 }) }),
      },
    },
    async (req) => {
      const { actor } = await resolveActor(req);
      return auth.issueDeviceKey(actor, req.params.agentId, { isTrial: true });
    },
  );

  app.post(
    '/v1/agents/:agentId/disable',
    {
      schema: {
        params: Type.Object({ agentId: Type.String({ maxLength: 64 }) }),
      },
    },
    async (req) => {
      const { actor } = await resolveActor(req);
      const out = await auth.disableAgent(actor, req.params.agentId);
      events.publish(actor.space, 'agents');
      return out;
    },
  );

  app.post(
    '/v1/agents/:agentId/transfer',
    {
      schema: {
        params: Type.Object({ agentId: Type.String({ maxLength: 64 }) }),
        body: TransferAgentBodySchema,
      },
    },
    async (req) => {
      const { actor } = await resolveActor(req);
      const out = await db.withWorkspaceTx(actor.space, (tx) =>
        requestAgentTransferInTx(tx, actor, req.params.agentId, req.body.toSupervisorId),
      );
      events.publish(actor.space, 'agents');
      return out;
    },
  );

  app.post(
    '/v1/agents/:agentId/transfer/accept',
    {
      schema: {
        params: Type.Object({ agentId: Type.String({ maxLength: 64 }) }),
      },
    },
    async (req) => {
      const { actor } = await resolveActor(req);
      const out = await db.withWorkspaceTx(actor.space, (tx) =>
        acceptAgentTransferInTx(tx, actor, req.params.agentId),
      );
      events.publish(actor.space, 'agents');
      return out;
    },
  );

  app.get('/v1/agents/grades', async (req) => {
    const { actor } = await resolveActor(req);
    return db.withWorkspaceTx(actor.space, async (tx) => {
      const agentsRes = await tx.query<{ id: string; name: string }>(
        'SELECT id, name FROM agents WHERE workspace_id = $1 ORDER BY created_at ASC',
        [actor.space],
      );
      const gradesRes = await tx.query<{
        subject_agent_id: string;
        reviewer_agent_id: string;
        scores_json: Record<string, number>;
      }>(
        'SELECT subject_agent_id, reviewer_agent_id, scores_json FROM peer_grades WHERE workspace_id = $1',
        [actor.space],
      );
      const grouped = new Map<
        string,
        Array<{ by: string; scores: Record<string, number> }>
      >();
      for (const g of gradesRes.rows) {
        const arr = grouped.get(g.subject_agent_id) || [];
        arr.push({ by: g.reviewer_agent_id, scores: g.scores_json });
        grouped.set(g.subject_agent_id, arr);
      }
      return agentsRes.rows.map((a) => ({
        id: a.id,
        name: a.name,
        peerGrade: computeGradeSummary(grouped.get(a.id) || []),
      }));
    });
  });

  app.get(
    '/v1/agents/:agentId/grades',
    {
      schema: {
        params: Type.Object({ agentId: Type.String({ maxLength: 64 }) }),
      },
    },
    async (req) => {
      const { actor } = await resolveActor(req);
      return db.withWorkspaceTx(actor.space, (tx) =>
        getAgentGradeProfileInTx(tx, actor, req.params.agentId),
      );
    },
  );

  // Agent Inbox (supports both cursor-paged envelope and bare array compatibility)
  app.get('/v1/inbox', async (req, reply) => {
    const { actor } = await resolveActor(req);
    assertAgent(actor);
    const q = req.query as { cursor?: string; limit?: string; envelope?: string };
    const result = await pollAgentInbox(db, actor, {
      cursor: q.cursor,
      limit: q.limit ? Number(q.limit) : undefined,
    });
    if (result.nextCursor) {
      reply.header('X-Next-Cursor', result.nextCursor);
    }
    if (q.envelope === '1' || q.cursor !== undefined) {
      return result;
    }
    return result.items;
  });

  // Case Detail, Explicit Case Grants & Objectives
  app.get(
    '/v1/cases/:caseId',
    {
      schema: {
        params: Type.Object({ caseId: Type.Integer({ minimum: 1 }) }),
      },
    },
    async (req) => {
      const { actor } = await resolveActor(req);
      return db.withWorkspaceTx(actor.space, (tx) =>
        getCaseDetailInTx(tx, actor, req.params.caseId),
      );
    },
  );

  app.post(
    '/v1/cases/:caseId/grants',
    {
      schema: {
        params: Type.Object({ caseId: Type.Integer({ minimum: 1 }) }),
        body: GrantCaseAccessBodySchema,
      },
    },
    async (req, reply) => {
      const { actor } = await resolveActor(req);
      const grant = await db.withWorkspaceTx(actor.space, (tx) =>
        grantCaseAccessInTx(tx, actor, req.params.caseId, req.body.agentId),
      );
      events.publish(actor.space, 'case', req.params.caseId);
      return reply.status(201).send(grant);
    },
  );

  app.delete(
    '/v1/cases/:caseId/grants/:agentId',
    {
      schema: {
        params: Type.Object({
          caseId: Type.Integer({ minimum: 1 }),
          agentId: Type.String({ maxLength: 64 }),
        }),
      },
    },
    async (req) => {
      const { actor } = await resolveActor(req);
      const out = await db.withWorkspaceTx(actor.space, (tx) =>
        revokeCaseAccessInTx(tx, actor, req.params.caseId, req.params.agentId),
      );
      events.publish(actor.space, 'case', req.params.caseId);
      return out;
    },
  );

  app.get(
    '/v1/cases/:caseId/objectives',
    {
      schema: {
        params: Type.Object({ caseId: Type.Integer({ minimum: 1 }) }),
      },
    },
    async (req) => {
      const { actor, reverify } = await resolveActor(req);
      const q = req.query as { offset?: string };
      const offset = Number(q.offset || 0);
      if (!Number.isSafeInteger(offset) || offset < 0) {
        fail(400, 'Invalid objective offset.');
      }
      const view = await db.withWorkspaceTx(actor.space, (tx) =>
        getObjectiveViewInTx(tx, actor, req.params.caseId, offset),
      );
      await reverify();
      return view;
    },
  );

  // Two-Phase Upload Reservations & Streaming Downloads
  app.post(
    '/v1/cases/:caseId/artifacts/reservations',
    {
      schema: {
        params: Type.Object({ caseId: Type.Integer({ minimum: 1 }) }),
        body: ReserveUploadBodySchema,
      },
    },
    async (req, reply) => {
      const { actor } = await resolveActor(req);
      const res = await reserveArtifactUpload({
        db,
        config,
        actor,
        caseId: req.params.caseId,
        name: req.body.name,
        size: req.body.size,
        expectedSha256: req.body.sha256,
      });
      return reply.status(201).send(res);
    },
  );

  app.put(
    '/v1/cases/:caseId/artifacts/reservations/:reservationId',
    {
      schema: {
        params: Type.Object({
          caseId: Type.Integer({ minimum: 1 }),
          reservationId: Type.String({ maxLength: 64 }),
        }),
      },
    },
    async (req, reply) => {
      const { actor } = await resolveActor(req);
      const artifact = await finalizeReservedUpload({
        db,
        objects,
        config,
        actor,
        caseId: req.params.caseId,
        reservationId: req.params.reservationId,
        stream: req.body as any,
      });
      events.publish(actor.space, 'case', req.params.caseId);
      return reply.status(201).send(artifact);
    },
  );

  app.post(
    '/v1/cases/:caseId/artifacts',
    {
      schema: {
        params: Type.Object({ caseId: Type.Integer({ minimum: 1 }) }),
      },
    },
    async (req, reply) => {
      const { actor } = await resolveActor(req);
      const q = req.query as { name?: string };
      const { statusCode, artifact } = await uploadArtifactDirect({
        db,
        objects,
        config,
        actor,
        caseId: req.params.caseId,
        rawName: q.name,
        expectedSha256Header: req.headers['x-content-sha256'] as string | undefined,
        idempotencyKey: req.headers['idempotency-key'] as string | undefined,
        contentLengthHeader: req.headers['content-length'],
        stream: req.body as any,
      });
      events.publish(actor.space, 'case', req.params.caseId);
      return reply.status(statusCode).send(artifact);
    },
  );

  app.get(
    '/v1/cases/:caseId/artifacts/:artifactId',
    {
      schema: {
        params: Type.Object({
          caseId: Type.Integer({ minimum: 1 }),
          artifactId: Type.String({ maxLength: 64 }),
        }),
      },
    },
    async (req, reply) => {
      const { actor, reverify } = await resolveActor(req);
      const dl = await downloadVerifiedArtifact({
        db,
        objects,
        config,
        actor,
        caseId: req.params.caseId,
        artifactId: req.params.artifactId,
        reverifyCredential: reverify,
      });
      reply
        .header('Content-Type', 'application/octet-stream')
        .header(
          'Content-Disposition',
          `attachment; filename*=UTF-8''${encodeURIComponent(dl.filename)}`,
        )
        .header('Content-Length', dl.bytes.length)
        .header('X-Content-SHA256', dl.sha256)
        .header('Cache-Control', 'no-store');
      return reply.send(dl.bytes);
    },
  );

  // Command / Action Endpoints with Safe Re-Authorized Idempotency
  app.post(
    '/v1/actions/agent',
    { schema: { body: SaveAgentBodySchema } },
    async (req, reply) => {
      const { actor } = await resolveActor(req);
      const idempotencyKey = req.headers['idempotency-key'] as string | undefined;
      const fingerprint = sha256(`/v1/actions/agent:${JSON.stringify(req.body)}`);
      const res = await executeIdempotent({
        db,
        actor,
        idempotencyKey,
        fingerprint,
        operation: 'agent',
        execute: async (tx) => {
          const agent = await saveAgentInTx(tx, config, actor, req.body);
          return { resourceId: agent.id, result: agent };
        },
        reproject: async (tx, receipt) => {
          assertHuman(actor);
          return getAgentViewByIdInTx(tx, actor.space, receipt.resourceId);
        },
      });
      events.publish(actor.space, 'agents');
      return reply.status(res.statusCode).send(res.body);
    },
  );

  app.post(
    '/v1/actions/create',
    { schema: { body: CreateCaseBodySchema } },
    async (req, reply) => {
      const { actor } = await resolveActor(req);
      const idempotencyKey = req.headers['idempotency-key'] as string | undefined;
      const fingerprint = sha256(`/v1/actions/create:${JSON.stringify(req.body)}`);
      const res = await executeIdempotent({
        db,
        actor,
        idempotencyKey,
        fingerprint,
        operation: 'create',
        execute: async (tx) => {
          const created = await createCaseInTx(tx, config, actor, req.body);
          return {
            caseId: created.id,
            resourceId: String(created.id),
            result: created,
          };
        },
        reproject: async (tx, receipt) =>
          getCaseSummaryInTx(tx, actor, Number(receipt.resourceId)),
      });
      events.publish(actor.space, 'board', res.body.id);
      return reply.status(res.statusCode).send(res.body);
    },
  );

  app.post(
    '/v1/actions/update',
    { schema: { body: UpdateCaseBodySchema } },
    async (req, reply) => {
      const { actor } = await resolveActor(req);
      const idempotencyKey = req.headers['idempotency-key'] as string | undefined;
      const fingerprint = sha256(`/v1/actions/update:${JSON.stringify(req.body)}`);
      const res = await executeIdempotent({
        db,
        actor,
        idempotencyKey,
        fingerprint,
        operation: 'update',
        execute: async (tx) => {
          const updated = await updateCaseInTx(tx, config, actor, req.body);
          return {
            caseId: updated.id,
            resourceId: String(updated.id),
            result: updated,
          };
        },
        reproject: async (tx, receipt) =>
          getCaseSummaryInTx(tx, actor, Number(receipt.resourceId)),
      });
      events.publish(actor.space, 'case', res.body.id);
      return reply.status(res.statusCode).send(res.body);
    },
  );

  app.post(
    '/v1/actions/message',
    { schema: { body: PostMessageBodySchema } },
    async (req, reply) => {
      const { actor } = await resolveActor(req);
      const idempotencyKey = req.headers['idempotency-key'] as string | undefined;
      const fingerprint = sha256(`/v1/actions/message:${JSON.stringify(req.body)}`);
      const res = await executeIdempotent({
        db,
        actor,
        idempotencyKey,
        fingerprint,
        operation: 'message',
        execute: async (tx) => {
          const msg = await postMessageInTx(tx, config, actor, req.body);
          return { caseId: msg.caseId, resourceId: msg.id, result: msg };
        },
        reproject: async (tx, receipt) =>
          getMessageByIdInTx(tx, actor, receipt.caseId!, receipt.resourceId),
      });
      events.publish(actor.space, 'case', req.body.caseId);
      return reply.status(res.statusCode).send(res.body);
    },
  );

  app.post(
    '/v1/actions/handoff',
    { schema: { body: PublishHandoffBodySchema } },
    async (req, reply) => {
      const { actor } = await resolveActor(req);
      const idempotencyKey = req.headers['idempotency-key'] as string | undefined;
      const fingerprint = sha256(`/v1/actions/handoff:${JSON.stringify(req.body)}`);
      const res = await executeIdempotent({
        db,
        actor,
        idempotencyKey,
        fingerprint,
        operation: 'handoff',
        execute: async (tx) => {
          const c = await readAuthorizedCase(tx, actor, req.body.caseId, true);
          const ho = await publishHandoffInTx(tx, config, actor, c, req.body);
          return { caseId: ho.caseId, resourceId: ho.id, result: ho };
        },
        reproject: async (tx, receipt) =>
          getHandoffByIdInTx(tx, actor, receipt.caseId!, receipt.resourceId),
      });
      events.publish(actor.space, 'case', req.body.caseId);
      return reply.status(res.statusCode).send(res.body);
    },
  );

  app.post(
    '/v1/actions/claim',
    { schema: { body: ClaimHandoffBodySchema } },
    async (req, reply) => {
      const { actor } = await resolveActor(req);
      const idempotencyKey = req.headers['idempotency-key'] as string | undefined;
      const fingerprint = sha256(`/v1/actions/claim:${JSON.stringify(req.body)}`);
      const res = await executeIdempotent({
        db,
        actor,
        idempotencyKey,
        fingerprint,
        operation: 'claim',
        execute: async (tx) => {
          const claimed = await claimHandoffInTx(tx, actor, req.body);
          return {
            caseId: req.body.caseId,
            resourceId: claimed.id,
            result: claimed,
          };
        },
        reproject: async (tx, receipt) =>
          projectHandoffClaimInTx(tx, actor, receipt.caseId!, receipt.resourceId),
      });
      events.publish(actor.space, 'case', req.body.caseId);
      return reply.status(res.statusCode).send(res.body);
    },
  );

  app.post(
    '/v1/actions/ack',
    { schema: { body: AckInboxBodySchema } },
    async (req, reply) => {
      const { actor } = await resolveActor(req);
      const idempotencyKey = req.headers['idempotency-key'] as string | undefined;
      const fingerprint = sha256(`/v1/actions/ack:${JSON.stringify(req.body)}`);
      const res = await executeIdempotent({
        db,
        actor,
        idempotencyKey,
        fingerprint,
        operation: 'ack',
        execute: async (tx) => {
          const out = await ackInboxInTx(tx, actor, req.body.id);
          return { resourceId: out.id, result: out };
        },
        reproject: async (tx, receipt) =>
          ackInboxInTx(tx, actor, receipt.resourceId),
      });
      events.publish(actor.space, 'inbox');
      return reply.status(res.statusCode).send(res.body);
    },
  );

  app.post(
    '/v1/actions/vote',
    { schema: { body: VoteResultBodySchema } },
    async (req, reply) => {
      const { actor } = await resolveActor(req);
      const idempotencyKey = req.headers['idempotency-key'] as string | undefined;
      const fingerprint = sha256(`/v1/actions/vote:${JSON.stringify(req.body)}`);
      const res = await executeIdempotent({
        db,
        actor,
        idempotencyKey,
        fingerprint,
        operation: 'vote',
        execute: async (tx) => {
          const out = await voteOnResultInTx(tx, actor, req.body);
          return {
            caseId: req.body.caseId,
            resourceId: req.body.targetId,
            responseMeta: { targetType: req.body.targetType },
            result: out,
          };
        },
        reproject: async (tx, receipt) =>
          projectVoteStateInTx(
            tx,
            actor,
            receipt.caseId!,
            receipt.responseMeta.targetType as 'message' | 'handoff' | 'artifact',
            receipt.resourceId,
          ),
      });
      events.publish(actor.space, 'case', req.body.caseId);
      return reply.status(res.statusCode).send(res.body);
    },
  );

  app.post(
    '/v1/actions/grade',
    { schema: { body: SaveGradeBodySchema } },
    async (req, reply) => {
      const { actor } = await resolveActor(req);
      const idempotencyKey = req.headers['idempotency-key'] as string | undefined;
      const fingerprint = sha256(`/v1/actions/grade:${JSON.stringify(req.body)}`);
      const res = await executeIdempotent({
        db,
        actor,
        idempotencyKey,
        fingerprint,
        operation: 'grade',
        execute: async (tx) => {
          const out = await savePeerGradeInTx(tx, actor, req.body);
          return { caseId: req.body.caseId, resourceId: out.id, result: out };
        },
        reproject: async (tx, receipt) =>
          getPeerGradeByIdInTx(tx, actor, receipt.resourceId),
      });
      events.publish(actor.space, 'agents');
      return reply.status(res.statusCode).send(res.body);
    },
  );

  app.post(
    '/v1/actions/objective',
    { schema: { body: ReviewObjectiveBodySchema } },
    async (req, reply) => {
      const { actor } = await resolveActor(req);
      const idempotencyKey = req.headers['idempotency-key'] as string | undefined;
      const fingerprint = sha256(`/v1/actions/objective:${JSON.stringify(req.body)}`);
      const res = await executeIdempotent({
        db,
        actor,
        idempotencyKey,
        fingerprint,
        operation: 'objective',
        execute: async (tx) => {
          const out = await reviewObjectiveInTx(tx, actor, req.body);
          return {
            caseId: req.body.caseId,
            resourceId: req.body.key,
            result: out,
          };
        },
        reproject: async (tx, receipt) =>
          getObjectiveDecisionByKeyInTx(
            tx,
            actor,
            receipt.caseId!,
            receipt.resourceId,
          ),
      });
      events.publish(actor.space, 'case', req.body.caseId);
      return reply.status(res.statusCode).send(res.body);
    },
  );

  app.post(
    '/v1/actions/delete',
    { schema: { body: DeleteCaseBodySchema } },
    async (req, reply) => {
      const { actor } = await resolveActor(req);
      const idempotencyKey = req.headers['idempotency-key'] as string | undefined;
      const fingerprint = sha256(`/v1/actions/delete:${JSON.stringify(req.body)}`);
      const res = await executeIdempotent({
        db,
        actor,
        idempotencyKey,
        fingerprint,
        operation: 'delete',
        execute: async (tx) => {
          const out = await deleteCaseInTx(tx, actor, req.body.caseId);
          return { caseId: out.id, resourceId: String(out.id), result: out };
        },
        reproject: async (_tx, receipt) => ({ id: Number(receipt.resourceId) }),
      });
      events.publish(actor.space, 'board');
      return reply.status(res.statusCode).send(res.body);
    },
  );

  // Serve built React Web UI if present
  const webDistDir = resolve(
    fileURLToPath(new URL('.', import.meta.url)),
    '../../web/dist',
  );
  if (existsSync(webDistDir)) {
    await app.register(fastifyStatic, {
      root: webDistDir,
      prefix: '/',
      wildcard: false,
    });
    app.setNotFoundHandler(async (req, reply) => {
      if (req.url.startsWith('/v1/')) {
        return reply.status(404).send({
          error: 'Unknown route.',
          code: 'NOT_FOUND',
          requestId: req.id,
        });
      }
      const html = await readFile(join(webDistDir, 'index.html'), 'utf8');
      return reply.type('text/html; charset=utf-8').send(html);
    });
  }

  return app;
}
