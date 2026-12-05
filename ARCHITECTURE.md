# AI Workforce — System Architecture

> **Status:** Architecture & Planning Phase (Pre-Implementation)  
> **Repository:** `D:\AUTOMATION WORKFORCE`  
> **Target Pattern:** Local-First, Modular Multi-Agent System with Least-Privilege Governance

---

## 1. Project Vision & Architectural Principles

**AI Workforce** adalah sistem multi-agent modular di mana manusia berperan sebagai **Human Orchestrator (CEO)** yang menetapkan tujuan, kebijakan, dan persetujuan akhir, sementara sekumpulan **AI Agent** berperan sebagai anggota organisasi dengan spesialisasi, tool, memori, dan batas kewenangan yang eksplisit.

### Prinsip Desain Utama
1. **Modular & Decoupled (Ports & Adapters / Hexagonal):** Core domain tidak bergantung langsung pada SDK provider AI tertentu, database tertentu, atau framework UI tertentu.
2. **Local-First & Cost-Conscious:** Prioritas eksekusi menggunakan runtime lokal (Ollama) untuk task rutin/drafting, dengan eskalasi terkontrol ke cloud provider (Google Gemini API) hanya bila kompleksitas atau kapabilitas menuntutnya.
3. **Zero-Trust & Least-Privilege Permissions:** Tidak ada agent yang memiliki akses bebas ke filesystem, terminal, database, atau jaringan. Semua akses tool divalidasi oleh `PermissionSystem` pada setiap pemanggilan.
4. **Human-in-the-Loop (HITL) Governance:** Aksi berisiko tinggi (destructive file ops, eksekusi command sensitif, perubahan schema, atau pengeluaran biaya API di atas ambang batas) wajib melewati gerbang persetujuan Human Orchestrator.
5. **Independent Quality Control:** Agent pembuat hasil (mis. Developer/Researcher) dipisahkan dari agent penilai (`AI QA Engineer`) untuk menghindari bias *self-approval*.
6. **Plugin-Style Extensibility:** Penambahan atau pengurangan agent dan tool dilakukan melalui deklarasi manifest + registrasi registry tanpa mengubah alur inti `Orchestrator`.

---

## 2. Core Architecture (9 Komponen Utama)

Sistem dibagi menjadi 9 komponen dengan batas tanggung jawab (*separation of concerns*) yang tegas:

```mermaid
flowchart TB
    CEO["Human Orchestrator (CEO)"] -->|Directive / Approval| API["API / CLI / Web UI Gateway"]
    API --> TM["2. Task Manager"]
    API --> AR["1. Agent Registry"]
    API --> PS["6. Permission System"]

    TM --> ORC["3. Orchestrator"]
    AR --> ORC
    ORC --> EE["7. Execution Engine"]

    EE --> PS
    EE --> TR["4. Tool Registry"]
    EE --> MS["5. Memory System"]
    EE --> AI["AI Provider Abstraction Layer"]

    AI --> OLL["Ollama (Local)"]
    AI --> GEM["Gemini API (Cloud)"]

    EE --> RS["8. Review System"]
    RS -->|Pass / Reject| ORC
    RS -->|Escalation| CEO

    TM -.-> AL["9. Audit Log"]
    ORC -.-> AL
    EE -.-> AL
    PS -.-> AL
    TR -.-> AL
    RS -.-> AL
```

### Ringkasan Tanggung Jawab Komponen

| # | Komponen | Tanggung Jawab Utama | Dilarang Mengambil Alih |
|---|---|---|---|
| 1 | **Agent Registry** | Menyimpan, memvalidasi, mengaktifkan/menonaktifkan definisi agent (role, objective, prompt template, model policy, allowed tools). | Tidak mengeksekusi task atau memanggil LLM secara langsung. |
| 2 | **Task Manager** | Mengelola siklus hidup task, parent-child subtasks, dependency DAG, prioritas, deadline, dan status. | Tidak memutuskan strategi agent atau menjalankan tool. |
| 3 | **Orchestrator** | Menerjemahkan instruksi CEO menjadi rencana kerja (via AI Manager), mendelegasikan subtask, menangani retry/re-routing, dan mengelola state workflow. | Tidak mengeksekusi tool tingkat rendah secara langsung. |
| 4 | **Tool Registry** | Mendefinisikan kontrak tool (input/output schema berbasis Zod), metadata risiko, dan adapter eksekusi terisolasi. | Tidak menyimpan kebijakan otorisasi per-agent (tugas Permission System). |
| 5 | **Memory System** | Mengelola working memory (per sesi), episodic memory (riwayat task), dan semantic/procedural memory dengan isolasi scope per agent. | Tidak menyimpan log audit keamanan yang bersifat immutable. |
| 6 | **Permission System** | Mengevaluasi kebijakan RBAC + ABAC sebelum eksekusi tool, memvalidasi path/domain scope, rate/cost limit, dan memicu approval HITL. | Tidak memodifikasi payload task atau hasil kerja agent. |
| 7 | **Execution Engine** | Menjalankan loop eksekusi agent (`context -> LLM -> tool call -> observation`), menangani timeout, token budget, dan error recovery. | Tidak mengubah aturan routing global antar-agent. |
| 8 | **Review System** | Memvalidasi output terhadap acceptance criteria (automated checks + AI QA Engineer + Human sign-off). | Tidak menulis ulang artefak produksi (hanya memberi verdict & feedback). |
| 9 | **Audit Log** | Mencatat seluruh aktivitas (task state change, prompt/response metadata, token usage, tool invocation, permission denial, human approval) secara append-only. | Tidak boleh dihapus atau diubah oleh agent mana pun. |

---

## 3. Proposed Monorepo Folder Structure

Menggunakan **pnpm workspaces** dengan pemisahan antara `apps/` (entry points), `packages/` (domain & infrastructure modules), dan `config/` (deklarasi agent & policy):

```text
AUTOMATION WORKFORCE/
├── ARCHITECTURE.md
├── SYSTEM_DESIGN.md
├── AGENT_SPECIFICATION.md
├── ROADMAP.md
├── package.json                  # Root workspace scripts & devDependencies
├── pnpm-workspace.yaml           # Definisi workspace apps/* & packages/*
├── tsconfig.base.json            # Shared strict TypeScript compiler options
├── .env.example                  # Template environment variables (no secrets)
├── .gitignore
│
├── config/
│   ├── agents/                   # Deklarasi YAML/JSON per agent (manager, developer, qa, dll.)
│   ├── policies/                 # Aturan permission default, path allowlists, budget limits
│   └── models/                   # Routing policy (local Ollama vs Gemini API)
│
├── packages/
│   ├── shared/                   # Types, Zod schemas, custom errors, logger, result types
│   ├── ai-provider/              # LLMProvider interface, ModelRouter, Ollama & Gemini adapters
│   ├── agent-registry/           # Loader, validator, dan registry agent berbasis manifest
│   ├── permission-system/        # Policy evaluator, path/command guard, HITL approval gate
│   ├── tool-registry/            # Tool interface, Zod validation, sandboxed built-in tools
│   ├── memory-system/            # Working, episodic, dan semantic memory stores
│   ├── task-manager/             # Task repository, dependency DAG, queue abstraction
│   ├── execution-engine/         # Agent runtime loop, budget guard, retry/circuit breaker
│   ├── review-system/            # Rubric evaluator, QA gate, feedback loop
│   ├── orchestrator/             # Workflow state machine, delegation & escalation coordinator
│   └── audit-log/                # Append-only event & token/cost telemetry writer
│
├── apps/
│   ├── cli/                      # Phase 1: CLI interaktif untuk CEO menguji agent & task
│   ├── api-server/               # Phase 2+: REST/WebSocket gateway + auth + webhook endpoints
│   └── web-dashboard/            # Phase 2+: React + TypeScript + Vite CEO Control Room
│
├── infra/
│   ├── docker/                   # Phase 3+: Dockerfile & docker-compose (Postgres, Ollama, n8n, Langfuse)
│   └── migrations/               # Database schema migrations (Drizzle)
│
└── tests/
    ├── unit/
    ├── integration/
    └── security/                 # Pengujian boundary permission & sandbox escape prevention
```

---

## 4. Technology Stack Evaluation & Selection Rationale

Evaluasi terhadap seluruh stack yang diusulkan dilakukan dengan prinsip **"gunakan hanya saat fase membutuhkannya"** dan **portabilitas lintas device**. Pada device development sementara saat ini, baru tersedia Node.js v26.4.0, pnpm 12.25.1, dan Git; sedangkan pada device utama developer nantinya seluruh stack (Ollama, Docker, PostgreSQL, dll.) sudah terpasang. Karena itu, arsitektur dibuat *environment-driven* sehingga tetap bisa dikembangkan & diuji di device sementara maupun langsung terhubung ke stack penuh di device utama.

| Kategori | Usulan Awal | Keputusan & Fase Adopsi | Rasional & Alternatif Lebih Efisien |
|---|---|---|---|
| **Runtime & Bahasa** | Node.js + TypeScript | **Gunakan sejak Phase 1** (Strict TS + ESM + Zod) | Node.js v26.4.0 & pnpm 12.25.1 sudah terpasang. Type safety dan runtime schema validation (Zod) krusial untuk tool calling & manifest agent. |
| **Frontend** | React + TypeScript + Vite | **Phase 2 akhir / Phase 3** | Phase 1 fokus pada core engine & CLI/API agar kontrak domain stabil terlebih dahulu. UI React/Vite ditambahkan setelah Task & Agent flow terbukti berjalan. |
| **Agent Orchestration** | LangGraph JS | **Evaluasi di Phase 2** di belakang interface `OrchestratorEngine` | **Alternatif Phase 1–2:** State machine & DAG runner ringan berbasis TypeScript murni (~300–500 LoC). Alasan: lebih transparan, mudah di-debug, nol vendor lock-in, dan tidak terikat perubahan API cepat dari ekosistem LangChain/LangGraph. LangGraph JS dapat dipasang sebagai adapter di Phase 2/3 jika butuh graph checkpointing kompleks. |
| **AI Runtime (Lokal)** | Ollama | **Gunakan sejak Phase 1** (opsional `MockProvider` untuk CI/test) | Gratis, menjaga privasi data, cocok untuk klasifikasi, ringkasan, dan iterasi cepat. Memerlukan instalasi Ollama + model ringan (mis. `qwen2.5-coder:7b` / `llama3.1:8b`) sesuai kapasitas RAM/VRAM host. |
| **Cloud AI Provider** | Google Gemini API | **Gunakan sejak Phase 1–2** via `@google/genai` (opsional/terkontrol) | Dipakai untuk reasoning kompleks, planning AI Manager, atau fallback saat model lokal gagal menghasilkan JSON/tool-call valid. Dibatasi oleh `BudgetGuard`. |
| **Database** | PostgreSQL | **SQLite (Phase 1–2) -> PostgreSQL (Phase 3)** via **Drizzle ORM** | **Alternatif Phase 1–2:** SQLite (`better-sqlite3` atau `node:sqlite`) berjalan tanpa daemon/Docker, zero-config, cepat, dan mudah di-backup. Memakai **Drizzle ORM** mempermudah migrasi schema ke PostgreSQL (+ `pgvector`) di Phase 3 saat multi-worker concurrency dibutuhkan. |
| **Workflow Automation** | n8n | **Phase 4 (Opsional / Eksternal Trigger)** | n8n sangat baik untuk integrasi webhook eksternal (email, Slack, GitHub, jadwal cron), **bukan** sebagai pengganti Orchestrator internal. Phase 1–3 cukup memakai scheduler internal ringan (`cron` / queue). |
| **Observability** | Langfuse | **Structured Pino Logs + Audit DB (Phase 1–2) -> Langfuse (Phase 3–4)** | Langfuse membutuhkan PostgreSQL + ClickHouse/Redis (cukup berat untuk mesin lokal di Phase 1). Mulai dengan structured logging + tabel `audit_logs` + OpenTelemetry trace ID agar ringan; integrasikan Langfuse self-hosted di Phase 3/4 saat evaluasi prompt/trace skala besar diperlukan. |
| **Deployment** | Docker | **Local Process (Phase 1–2) -> Docker Compose (Phase 3–5)** | Pada Phase 1–2, proses Node lokal menjaga iterasi tetap ringan dan portabel bahkan di device sementara tanpa Docker. Docker Compose diperkenalkan di Phase 3 untuk menyatukan PostgreSQL, Redis, API, dan layanan opsional (n8n/Langfuse) di device utama. |

---

## 5. Risks & Technical Considerations

1. **Kualitas Tool Calling pada Model Lokal (Ollama):** Model lokal ukuran kecil (7B–8B) sering gagal mengikuti skema JSON ketat untuk tool calling.
   - *Mitigasi:* Gunakan schema validation (Zod) + automatic repair retry (maks 2x), structured output mode Ollama (`format: json`), dan escalation rule ke Gemini API untuk planning/tool-calling kompleks.
2. **Resource Contention Lokal:** Menjalankan Ollama + Docker + PostgreSQL + Langfuse bersamaan dapat membebani RAM/CPU mesin Windows lokal.
   - *Mitigasi:* Terapkan SQLite di Phase 1–2, aktifkan layanan berat secara modular per Docker profile di Phase 3+, dan batasi konkurensi worker agent (`maxConcurrentExecutions`).
3. **Infinite Delegation / Agent Loop:** AI Manager dan Worker bisa saling melempar revisi tanpa henti.
   - *Mitigasi:* Wajibkan `maxIterations` per eksekusi, `maxReviewCycles` (mis. maks 3 revisi sebelum eskalasi ke CEO), dan hard timeout per task.
4. **Prompt Injection & Privilege Escalation:** Data eksternal (hasil riset web / file repo) dapat menyisipkan instruksi berbahaya untuk memicu tool sensitif.
   - *Mitigasi:* Pisahkan system prompt dari untrusted context, lakukan validasi argumen tool secara deterministik di `PermissionSystem` (bukan mengandalkan kepatuhan prompt LLM), dan terapkan sandbox path/command allowlist.
5. **Biaya API Cloud Tidak Terkendali:** Retry loop yang memanggil Gemini API terus-menerus dapat menghabiskan kuota.
   - *Mitigasi:* Terapkan daily/per-task token & cost cap di `BudgetGuard` dan default routing ke model lokal.
