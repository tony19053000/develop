import path from "node:path";
import { createAgentLatchPolicyEngine } from "@launchforge/agentlatch";
import {
  createBackendAgent,
  createDocumentAgent,
  createDomainAgent,
  createMarketBrandAgent,
  createOrchestratorRuntime,
  createWebsiteProductAgent,
  loadAgentModelConfig,
  createLlmProvider
} from "@launchforge/agents";
import {
  HttpFoxitClient,
  HttpFoxitESignClient,
  HttpNameComClient,
  HttpSerpApiClient,
  HttpXanoClient
} from "@launchforge/integrations";
import { createSecureExecutor, EnvironmentSecretProvider, type SecureExecutionEvidence } from "@launchforge/secure-executor";
import { loadConfig } from "./config.js";
import { createApp } from "./app.js";
import { SqliteApprovalRepository } from "./approvals.js";
import { SqliteAuditRepository } from "./audit.js";
import { openDatabase } from "./db.js";
import { LocalStaticDeploymentService } from "./deployments.js";
import { EventBus } from "./events.js";
import { SqliteProjectRepository } from "./storage.js";
import { SqliteUserRepository } from "./users.js";
import { EmailNotificationService } from "./notifications.js";

const config = loadConfig();
const db = openDatabase(path.join(config.DATA_DIR, "launchforge.db"));
const agentModelConfig = loadAgentModelConfig();
// One reasoning provider is shared by every agent. Without a Gemini key it is the
// deterministic provider, so the app still runs end to end offline.
const llm = createLlmProvider({ apiKey: agentModelConfig.apiKey, model: agentModelConfig.model });

console.info(`[agents] reasoning provider: ${llm.kind} (${llm.model})`);
const orchestrator = createOrchestratorRuntime(agentModelConfig, llm);
const agentLatch = createAgentLatchPolicyEngine();
const secureExecutionEvidence =
  config.SECURE_EXECUTOR_MODE === "google_confidential_space" &&
  config.TEE_ATTESTATION_TOKEN &&
  config.TEE_WORKLOAD_IDENTITY &&
  config.TEE_IMAGE_DIGEST
    ? ({
        provider: config.TEE_PROVIDER,
        attestationToken: config.TEE_ATTESTATION_TOKEN,
        workloadIdentity: config.TEE_WORKLOAD_IDENTITY,
        imageDigest: config.TEE_IMAGE_DIGEST,
        ...(config.TEE_IMAGE_REFERENCE ? { imageReference: config.TEE_IMAGE_REFERENCE } : {}),
        verifiedAt: new Date().toISOString()
      } satisfies SecureExecutionEvidence)
    : undefined;
const secureExecutor = createSecureExecutor(
  {
    mode: config.SECURE_EXECUTOR_MODE,
    allowedSecretNames: [
      "NAMECOM_USERNAME",
      "NAMECOM_API_TOKEN",
      "FOXIT_API_KEY",
      "FOXIT_CLIENT_SECRET",
      "FOXIT_ESIGN_CLIENT_SECRET",
      "XANO_API_KEY"
    ],
    ...(secureExecutionEvidence ? { evidence: secureExecutionEvidence } : {}),
    attestationPolicy: {
      audience: config.TEE_ATTESTATION_AUDIENCE,
      ...(config.TEE_WORKLOAD_IDENTITY ? { expectedWorkloadIdentity: config.TEE_WORKLOAD_IDENTITY } : {}),
      ...(config.TEE_IMAGE_DIGEST ? { expectedImageDigest: config.TEE_IMAGE_DIGEST } : {}),
      ...(config.TEE_IMAGE_REFERENCE ? { expectedImageReference: config.TEE_IMAGE_REFERENCE } : {}),
      ...(config.TEE_GCP_PROJECT_ID ? { expectedProjectId: config.TEE_GCP_PROJECT_ID } : {}),
      ...(config.TEE_GCP_ZONE ? { expectedZone: config.TEE_GCP_ZONE } : {})
    }
  },
  agentLatch,
  new EnvironmentSecretProvider()
);
const marketBrand = createMarketBrandAgent(
  new HttpSerpApiClient(config.SERPAPI_API_KEY ? { apiKey: config.SERPAPI_API_KEY } : {}),
  llm
);
const domain = createDomainAgent(
  new HttpNameComClient(
    config.NAMECOM_USERNAME && config.NAMECOM_API_TOKEN
      ? {
          username: config.NAMECOM_USERNAME,
          apiToken: config.NAMECOM_API_TOKEN,
          baseUrl: config.NAMECOM_API_BASE_URL
        }
      : { baseUrl: config.NAMECOM_API_BASE_URL }
  ),
  llm
);
const websiteProduct = createWebsiteProductAgent(llm);
const backend = createBackendAgent(llm);
const document = createDocumentAgent(llm);
const app = createApp({
  config,
  projects: new SqliteProjectRepository(db),
  events: new EventBus(),
  audits: new SqliteAuditRepository(db),
  users: new SqliteUserRepository(db),
  notifications: new EmailNotificationService(
    config.SMTP_HOST
      ? {
          host: config.SMTP_HOST,
          port: config.SMTP_PORT,
          user: config.SMTP_USER,
          password: config.SMTP_PASSWORD,
          from: config.SMTP_FROM
        }
      : undefined
  ),
  orchestrator,
  marketBrand,
  domain,
  websiteProduct,
  backend,
  document,
  createXanoClient: (apiKey) =>
    new HttpXanoClient({
      apiKey,
      ...(config.XANO_WORKSPACE_ID ? { workspaceId: config.XANO_WORKSPACE_ID } : {}),
      ...(config.XANO_INSTANCE_BASE_URL ? { instanceBaseUrl: config.XANO_INSTANCE_BASE_URL } : {})
    }),
  createFoxitClient: ({ apiKey, clientSecret }) =>
    new HttpFoxitClient({
      ...(apiKey ? { apiKey } : {}),
      ...(config.FOXIT_CLIENT_ID ? { clientId: config.FOXIT_CLIENT_ID } : {}),
      ...(clientSecret ? { clientSecret } : {}),
      baseUrl: config.FOXIT_API_BASE_URL,
      documentGenerationPath: config.FOXIT_DOCUMENT_GENERATION_PATH
    }),
  createFoxitESignClient: (clientSecret) => {
    const clientId = config.FOXIT_ESIGN_CLIENT_SECRET ? config.FOXIT_ESIGN_CLIENT_ID : config.FOXIT_CLIENT_ID;
    return new HttpFoxitESignClient({
      ...(clientId ? { clientId } : {}),
      clientSecret,
      baseUrl: config.FOXIT_ESIGN_BASE_URL
    });
  },
  agentLatch,
  approvals: new SqliteApprovalRepository(db),
  secureExecutor,
  deployments: new LocalStaticDeploymentService(config.DATA_DIR)
});

app.listen(config.API_PORT, () => {
  console.log(`LaunchForge API listening on http://localhost:${config.API_PORT}`);
});
