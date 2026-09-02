# LaunchForge + AgentLatch

LaunchForge is an autonomous AI startup-launching platform. A user provides a startup idea, and LaunchForge coordinates specialized AI agents to research the market, create a brand, find and register domains, generate a product website, provision backend functionality, deploy the product, prepare founder documents, and track the entire launch through an audit trail.

AgentLatch is the enforceable authorization layer between AI agents and sensitive tools. It classifies requested actions as auto-allowed, approval-required, high-risk approval, human-only, or denied. Privileged operations are designed to flow through a secure execution boundary so agents never receive protected credentials directly.

## Current Status

Phases 0 through 19 delivered the product. Phases 20 through 27 hardened it for production:
the API was decomposed out of a single 1800-line file, persistence moved to transactional
SQLite, authentication and project ownership were added, the approval page and email
delivery were built, the agents were given real reasoning through Google Gemini, name.com
DNS operations were implemented, and CI now gates every push.

150 tests pass. Typecheck, lint, build, and `npm audit` are clean. The repository contains a production-ready full-stack TypeScript application with a polished React command-center shell, Express API, shared launch contracts, transactional SQLite persistence, SSE event plumbing, LangGraph orchestration, Gemini-powered agent reasoning, live-verified SerpApi market research, live-verified name.com domain availability and protected registration, deterministic AgentLatch policy engine, signed human approval flows, verified Google Confidential Space secure execution boundary, generated product website artifacts with dashboard preview, verified protected Xano backend provisioning, local static deployment with health checks, live-verified SecureExecutor-gated Foxit PDF document generation, live-verified Foxit Fusion eSign draft/status workflow with human-only send/sign protection, a live-verified resumable full-launch orchestration route, a redacted Audit + Security Center, interactive active navigation tabs, and complete end-to-end integration testing.

## Sponsor Integrations

- SerpApi: market intelligence, competitor research, naming conflict research.
- name.com: domain search, availability, registration, DNS operations.
- Xano: generated product backend, APIs, data models, auth where appropriate.
- Foxit: business document generation, PDF workflows, and Fusion eSign draft/status workflows live verified; send/sign remains blocked as human-only.
- Full orchestration: `POST /api/projects/:projectId/orchestrate/full` connects completed agents, pauses at protected approval gates, and resumes after approval through deployment, documents, and eSign preparation.
- Audit & Security: `GET /api/audit-events` captures redacted audit logs, policy decisions, approvals, TEE receipts, eSign events, and agent events with Security Center metrics and Audit Timeline rendering.

## Architecture Summary

LaunchForge is a full-stack application with:

- A command-center frontend for launch creation, live agent status, approvals, artifacts, audit, and final summary.
- A backend API for projects, workflows, events, approvals, policies, secure execution requests, and sponsor integration adapters.
- LangGraph-orchestrated agents whose reasoning runs through Google Gemini behind an
  `LlmProvider` interface, with a deterministic fallback so the product works offline.
- Session authentication with project ownership on every consequential route.
- AgentLatch as deterministic policy and authorization infrastructure, not as an LLM agent.
- A Google Confidential Space TEE executor for privileged sponsor operations, which reports `evidenceVerified: true` only for a verified Google-signed attestation.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full design.

See [CLAUDE.md](./CLAUDE.md) for the Claude agent handoff guide and command reference.

See [docs/SECURE_EXECUTION.md](./docs/SECURE_EXECUTION.md) for the selected TEE path and local-vs-hardware-backed boundary.

## Development Flow

This project is developed phase by phase:

1. Complete one phase.
2. Test it.
3. Review it independently.
4. Update documentation and status.
5. Commit and push.
6. Move to the next phase only after approval.

See [DEVELOPMENT_PLAN.md](./DEVELOPMENT_PLAN.md), [STATUS.md](./STATUS.md), and [RULES.md](./RULES.md).

## Setup

Prepare local environment variables from:

```bash
cp .env.example .env
```

Never commit `.env` or real credentials.

For Phase 3 live market research, set:

```bash
SERPAPI_API_KEY=your_serpapi_key_here
```

For Phase 4 live domain availability, set:

```bash
NAMECOM_USERNAME=your_namecom_username
NAMECOM_API_TOKEN=your_namecom_api_token
NAMECOM_API_BASE_URL=https://api.dev.name.com
```

For agent reasoning, set a Gemini key. Without one the agents fall back to deterministic
generation and the product still runs end to end:

```bash
GEMINI_API_KEY=your_gemini_api_key
AGENT_MODEL=gemini-2.5-flash
```

For approval emails, set SMTP details. Without them the approval link is logged to the
server console instead, and the transport reports which of the two happened:

```bash
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_USER=your_smtp_user
SMTP_PASSWORD=your_smtp_password
APPROVAL_NOTIFICATION_EMAIL=founder@example.com
```

Set a private approval-signing secret. If it is blank, approval tokens are signed with a
default that is committed to this repository and can therefore be forged; the server warns
in development and refuses to start in production:

```bash
APPROVAL_TOKEN_SECRET=$(node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))")
```

For Phase 10 live Xano backend provisioning, set:

```bash
XANO_API_KEY=your_xano_metadata_api_token
XANO_WORKSPACE_ID=your_xano_workspace_id
XANO_INSTANCE_BASE_URL=https://your-instance.xano.io
```

For Phase 12 live Foxit document generation, set:

```bash
FOXIT_CLIENT_ID=your_foxit_client_id
FOXIT_CLIENT_SECRET=your_foxit_client_secret
```

Optional Foxit endpoint overrides:

```bash
FOXIT_API_BASE_URL=https://na1.fusion.foxit.com
FOXIT_DOCUMENT_GENERATION_PATH=/document-generation/api/GenerateDocumentBase64
```

For Phase 13 Foxit eSign, current Fusion eSign uses the same Foxit application credentials after eSign is activated in the Foxit Developer Portal:

```bash
FOXIT_CLIENT_ID=your_foxit_client_id
FOXIT_CLIENT_SECRET=your_foxit_client_secret
FOXIT_ESIGN_BASE_URL=https://na1.fusion.foxit.com
```

Use `FOXIT_ESIGN_CLIENT_ID` and `FOXIT_ESIGN_CLIENT_SECRET` only when intentionally integrating Foxit's legacy eSign API credential model.

Install dependencies:

```bash
npm install
```

Run the full local application:

```bash
npm run dev
```

Default URLs:

- Web: `http://localhost:5173`
- API: `http://localhost:4000`

Useful checks:

```bash
npm run typecheck
npm run test
npm run lint
npm run build
npm audit --audit-level=moderate
```
