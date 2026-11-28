import { resolve } from 'node:path';

export interface AppConfig {
  nodeEnv: 'development' | 'production' | 'test';
  host: string;
  port: number;
  trustedOrigins: string[];
  cookieSecure: boolean;
  databaseUrl?: string;
  dataDir: string;
  enableLocalAuth: boolean;
  enableDemoMode: boolean;
  maxArtifactBytes: number;
  workspaceArtifactBytesQuota: number;
  workspaceArtifactCountQuota: number;
  workspaceCaseQuota: number;
  workspaceAgentQuota: number;
  workspaceMessageQuota: number;
  s3?: {
    endpoint?: string;
    bucket: string;
    region: string;
    accessKeyId: string;
    secretAccessKey: string;
  };
  oidc?: {
    issuerUrl: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
    providerLabel: string;
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const nodeEnv =
    env.NODE_ENV === 'production'
      ? 'production'
      : env.NODE_ENV === 'test'
        ? 'test'
        : 'development';
  const port = Number(env.PORT || 8742);
  const host = env.HOST || '127.0.0.1';
  const defaultOrigin = `http://127.0.0.1:${port}`;
  const rawOrigins = env.TRUSTED_ORIGIN
    ? env.TRUSTED_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean)
    : [defaultOrigin, `http://localhost:${port}`];

  const isHttpsOrigin = rawOrigins.some((o) => o.startsWith('https://'));
  const cookieSecure =
    env.COOKIE_SECURE !== undefined
      ? env.COOKIE_SECURE === 'true'
      : nodeEnv === 'production' || isHttpsOrigin;

  const enableLocalAuth =
    env.ENABLE_LOCAL_AUTH !== undefined
      ? env.ENABLE_LOCAL_AUTH === 'true'
      : nodeEnv !== 'production';
  const enableDemoMode =
    env.ENABLE_DEMO_MODE !== undefined
      ? env.ENABLE_DEMO_MODE === 'true'
      : nodeEnv !== 'production';

  const s3 = env.RELAY_S3_BUCKET
    ? {
        endpoint: env.RELAY_S3_ENDPOINT || undefined,
        bucket: env.RELAY_S3_BUCKET,
        region: env.RELAY_S3_REGION || 'us-east-1',
        accessKeyId: env.RELAY_S3_ACCESS_KEY || '',
        secretAccessKey: env.RELAY_S3_SECRET_KEY || '',
      }
    : undefined;

  const oidc =
    env.OIDC_ISSUER_URL && env.OIDC_CLIENT_ID && env.OIDC_CLIENT_SECRET
      ? {
          issuerUrl: env.OIDC_ISSUER_URL,
          clientId: env.OIDC_CLIENT_ID,
          clientSecret: env.OIDC_CLIENT_SECRET,
          redirectUri:
            env.OIDC_REDIRECT_URI || `${rawOrigins[0]}/v1/auth/oidc/callback`,
          providerLabel: env.OIDC_PROVIDER_LABEL || 'Single Sign-On (OIDC)',
        }
      : undefined;

  return {
    nodeEnv,
    host,
    port,
    trustedOrigins: rawOrigins,
    cookieSecure,
    databaseUrl: env.DATABASE_URL || undefined,
    dataDir: resolve(env.DATA_DIR || '.data'),
    enableLocalAuth,
    enableDemoMode,
    maxArtifactBytes: Number(env.MAX_ARTIFACT_BYTES || 8 * 1024 * 1024),
    workspaceArtifactBytesQuota: Number(
      env.WORKSPACE_ARTIFACT_BYTES_QUOTA || 64 * 1024 * 1024,
    ),
    workspaceArtifactCountQuota: Number(
      env.WORKSPACE_ARTIFACT_COUNT_QUOTA || 512,
    ),
    workspaceCaseQuota: Number(env.WORKSPACE_CASE_QUOTA || 512),
    workspaceAgentQuota: Number(env.WORKSPACE_AGENT_QUOTA || 64),
    workspaceMessageQuota: Number(env.WORKSPACE_MESSAGE_QUOTA || 10000),
    s3,
    oidc,
  };
}
