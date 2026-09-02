import { existsSync } from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { z } from "zod";

const envFilePath = findEnvFile(process.cwd());
dotenv.config({ path: envFilePath });

const blankAsUndefined = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((value) => (value === "" ? undefined : value), schema);

/**
 * The fallback used when APPROVAL_TOKEN_SECRET is unset. It is committed, therefore public,
 * therefore only ever acceptable on a developer machine: anyone who can read this repository
 * could otherwise forge an approval token for a paid action. `loadConfig` refuses to start
 * a production server with it.
 */
export const DEVELOPMENT_APPROVAL_SECRET = "development-approval-secret";

const configSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  API_PORT: z.coerce.number().int().positive().default(4000),
  WEB_ORIGIN: z.string().url().default("http://localhost:5173"),
  DATA_DIR: z.string().min(1).default(path.resolve(process.cwd(), "data")),
  SERPAPI_API_KEY: blankAsUndefined(z.string().optional()),
  NAMECOM_USERNAME: blankAsUndefined(z.string().optional()),
  NAMECOM_API_TOKEN: blankAsUndefined(z.string().optional()),
  NAMECOM_API_BASE_URL: blankAsUndefined(z.string().url().default("https://api.dev.name.com")),
  APPROVAL_TOKEN_SECRET: blankAsUndefined(z.string().min(16).default(DEVELOPMENT_APPROVAL_SECRET)),
  XANO_API_KEY: blankAsUndefined(z.string().optional()),
  XANO_WORKSPACE_ID: blankAsUndefined(z.string().optional()),
  XANO_INSTANCE_BASE_URL: blankAsUndefined(z.string().url().optional()),
  FOXIT_API_KEY: blankAsUndefined(z.string().optional()),
  FOXIT_CLIENT_ID: blankAsUndefined(z.string().optional()),
  FOXIT_CLIENT_SECRET: blankAsUndefined(z.string().optional()),
  FOXIT_API_BASE_URL: blankAsUndefined(z.string().url().default("https://na1.fusion.foxit.com")),
  FOXIT_DOCUMENT_GENERATION_PATH: blankAsUndefined(
    z.string().min(1).default("/document-generation/api/GenerateDocumentBase64")
  ),
  FOXIT_ESIGN_CLIENT_ID: blankAsUndefined(z.string().optional()),
  FOXIT_ESIGN_CLIENT_SECRET: blankAsUndefined(z.string().optional()),
  FOXIT_ESIGN_BASE_URL: blankAsUndefined(z.string().url().default("https://na1.fusion.foxit.com")),
  // Fallback signer for eSign envelopes when a project has not named one. Never a
  // hardcoded personal address.
  DEFAULT_SIGNER_EMAIL: blankAsUndefined(z.string().email().optional()),
  // Approval email delivery. When SMTP_HOST is unset, approval links are logged to the
  // server console instead of emailed, and the transport reports itself as "log".
  SMTP_HOST: blankAsUndefined(z.string().min(1).optional()),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_USER: blankAsUndefined(z.string().min(1).optional()),
  SMTP_PASSWORD: blankAsUndefined(z.string().min(1).optional()),
  SMTP_FROM: blankAsUndefined(z.string().min(1).default("LaunchForge <no-reply@launchforge.local>")),
  APPROVAL_NOTIFICATION_EMAIL: blankAsUndefined(z.string().email().optional()),
  SECURE_EXECUTOR_MODE: blankAsUndefined(z.enum(["development", "google_confidential_space"]).default("development")),
  TEE_PROVIDER: blankAsUndefined(z.enum(["google_confidential_space"]).default("google_confidential_space")),
  TEE_ATTESTATION_TOKEN: blankAsUndefined(z.string().optional()),
  TEE_WORKLOAD_IDENTITY: blankAsUndefined(z.string().optional()),
  TEE_IMAGE_DIGEST: blankAsUndefined(z.string().optional()),
  TEE_IMAGE_REFERENCE: blankAsUndefined(z.string().optional()),
  TEE_ATTESTATION_AUDIENCE: blankAsUndefined(z.string().min(1).default("launchforge-secure-executor")),
  TEE_GCP_PROJECT_ID: blankAsUndefined(z.string().optional()),
  TEE_GCP_ZONE: blankAsUndefined(z.string().optional())
});

export type ApiConfig = z.infer<typeof configSchema>;

export class InsecureConfigurationError extends Error {}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const config = configSchema.parse(env);

  if (config.NODE_ENV === "production" && config.APPROVAL_TOKEN_SECRET === DEVELOPMENT_APPROVAL_SECRET) {
    throw new InsecureConfigurationError(
      "APPROVAL_TOKEN_SECRET is unset, so approval tokens would be signed with the public development default. " +
        "Set it to a long random value before running in production."
    );
  }

  if (config.APPROVAL_TOKEN_SECRET === DEVELOPMENT_APPROVAL_SECRET) {
    console.warn(
      "[config] APPROVAL_TOKEN_SECRET is unset. Approval tokens are signed with the public " +
        "development default and can be forged. Set it before exposing this server."
    );
  }

  return {
    ...config,
    DATA_DIR: path.isAbsolute(config.DATA_DIR) ? config.DATA_DIR : path.resolve(path.dirname(envFilePath), config.DATA_DIR)
  };
}

function findEnvFile(startDir: string): string {
  let currentDir = startDir;

  while (true) {
    const candidate = path.join(currentDir, ".env");

    if (existsSync(candidate)) {
      return candidate;
    }

    const parentDir = path.dirname(currentDir);

    if (parentDir === currentDir) {
      return path.join(startDir, ".env");
    }

    currentDir = parentDir;
  }
}
