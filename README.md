# AI Workforce

Modular multi-agent AI company system where the human acts as **Human Orchestrator (CEO)** and specialized AI agents operate under strict least-privilege permissions, independent QA verification, and append-only audit logging.

## Documentation
- [ARCHITECTURE.md](./ARCHITECTURE.md)
- [SYSTEM_DESIGN.md](./SYSTEM_DESIGN.md)
- [AGENT_SPECIFICATION.md](./AGENT_SPECIFICATION.md)
- [ROADMAP.md](./ROADMAP.md)

## Quick Start (Zero-Infra / Temporary Device Mode)
Runs out of the box with Node.js + pnpm using SQLite (`node:sqlite`) and `MockProvider` (or `GEMINI_API_KEY`):

```bash
pnpm install
pnpm build
pnpm test

# CLI
pnpm dev:cli agents
pnpm dev:cli submit --agent ai-researcher "Summarize modular AI architecture"
pnpm dev:cli submit "Research and implement module X"

# API Server + Web Dashboard
pnpm dev:api
pnpm dev:web
```

## Full-Stack Deployment (Target Machine with Ollama, Docker & PostgreSQL)
1. Copy `.env.example` to `.env` and configure `AI_DEFAULT_PROVIDER=ollama`, `GEMINI_API_KEY`, and `HMAC_WEBHOOK_SECRET`.
2. Start core stack + optional profiles (`local-ai`, `automation`):
   ```bash
   docker compose -f infra/docker/docker-compose.yml --profile local-ai --profile automation up -d --build
   ```
3. Import `infra/n8n/ai-workforce-webhook-workflow.json` into n8n for scheduled signed triggers.
