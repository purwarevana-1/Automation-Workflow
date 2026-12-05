# AI Workforce — Development Roadmap & Strategy

Roadmap implementasi disusun secara inkremental dalam 5 fase. Setiap fase menghasilkan sistem yang fungsional, teruji, dan tidak memaksa instalasi komponen infrastruktur yang belum dibutuhkan.

---

## Phase 1: Single Agent + Tools (Core Foundation)

### Objective
Membangun fondasi arsitektur inti (`shared`, `ai-provider`, `agent-registry`, `tool-registry`, `permission-system`, `execution-engine`, `audit-log`) yang dapat menjalankan **1 AI Agent** dengan tool terbatas secara aman dan terobservasi melalui CLI.

### Features
- Monorepo setup (`pnpm` workspaces + TypeScript strict + Zod + Pino logger).
- `LLMProvider` abstraction dengan implementasi `OllamaProvider`, `GeminiProvider` (opsional), dan `MockProvider`.
- `AgentRegistry` membaca manifest YAML/JSON (dimulai dengan `AI Researcher` atau `AI Developer` tunggal).
- `ToolRegistry` dengan 3–4 tool dasar (`fs.read`, `fs.write` scoped, `shell.run_allowlisted`).
- `PermissionSystem` deterministik (role check + canonical path sandbox + command allowlist + HITL prompt di CLI untuk aksi medium/high risk).
- `ExecutionEngine` dengan loop step terbatas (`maxSteps`), timeout, dan validasi output.
- `AuditLog` berbasis SQLite (via Drizzle ORM) + structured JSON logs.
- `apps/cli` sederhana bagi Human CEO untuk mengirim 1 task dan melihat hasil + log audit.

### Dependencies
- **Sudah tersedia di device sementara saat ini:** Node.js v26.4.0, pnpm 12.25.1, Git.
- **Target device utama / opsional saat dev awal:** Ollama + 1 model lokal (mis. `qwen2.5-coder:7b`), Gemini API key untuk pengujian cloud, atau `MockProvider` agar pengembangan & testing tetap berjalan penuh di device tanpa Ollama/Docker.
- **Packages:** `typescript`, `zod`, `pino`, `yaml`, `drizzle-orm`, `better-sqlite3` (atau `node:sqlite`), `@google/genai`, `vitest`.

### Acceptance Criteria
1. Menjalankan task via CLI berhasil memanggil agent, menjalankan tool yang diizinkan, dan menulis artefak hanya di direktori target yang diizinkan.
2. Percobaan akses file di luar sandbox (mis. `../../.env` atau `C:\Windows\...`) ditolak oleh `PermissionSystem` dan tercatat di `AuditLog` sebelum tool dieksekusi.
3. Pergantian provider dari Ollama ke Gemini (atau Mock) dilakukan hanya lewat konfigurasi tanpa mengubah kode `ExecutionEngine`.
4. Seluruh log eksekusi dan estimasi pemakaian token tersimpan di `AuditLog`.

### Testing Strategy
- **Unit tests (Vitest):** Validasi Zod manifest, canonical path guard, command allowlist parser, `ModelRouter` fallback logic.
- **Integration tests:** `ExecutionEngine` + `MockProvider` menjalankan multi-step tool loop end-to-end.
- **Security tests:** Uji path traversal, command injection (`;`, `&&`, backticks), dan privilege denial.

### Potential Edge Cases
- Model lokal mengembalikan JSON tool-call rusak atau hallucinated tool name -> tangani dengan schema validator + retry prompt korektif (maks 2x).
- Ollama service mati/tidak merespons -> health check gagal dengan pesan error jelas dan opsi fallback terkontrol.
- Tool menghasilkan output sangat besar (mis. membaca file log ribuan baris) -> terapkan truncation + ukuran maksimum output tool agar context window tidak meledak.

---

## Phase 2: Multi-Agent Orchestration & Review Loop

### Objective
Menghadirkan koordinasi multi-agent (`AI Manager`, `AI Developer`, `AI Researcher`, `AI QA Engineer`, `AI Secretary`), siklus review independen, serta antarmuka API + Web Dashboard dasar untuk Human Orchestrator.

### Features
- `TaskManager` dengan dukungan parent-child subtasks dan dependency DAG (SQLite via Drizzle).
- `Orchestrator` state machine (dekomposisi oleh `AI Manager`, delegasi paralel/sekuensial sesuai DAG, review loop ke `AI QA Engineer`, dan eskalasi ke CEO).
- Implementasi role lengkap pertama: Manager, Researcher, Developer, QA Engineer, Secretary.
- `ReviewSystem` dengan rubric terstruktur (`PASS` / `CHANGES_REQUESTED` + batas siklus revisi).
- `apps/api-server` (REST + SSE/WebSocket untuk live status task & pending approval).
- `apps/web-dashboard` (React + TypeScript + Vite): tampilan daftar directive, graph status subtask, antrean approval CEO, dan viewer audit log.

### Dependencies
- Output Phase 1 stabil.
- **Packages tambahan:** `fastify` (atau `hono`) untuk API server, `react`, `vite`, `@tanstack/react-query` untuk dashboard. (Evaluasi apakah `LangGraph JS` diperlukan sebagai adapter di `orchestrator` atau tetap memakai DAG state machine internal).

### Acceptance Criteria
1. Satu instruksi kompleks dari CEO berhasil dipecah `AI Manager` menjadi >= 2 subtask berbeda peran dan dieksekusi sesuai urutan dependensi.
2. Output `AI Developer` otomatis masuk ke `AI QA Engineer`; jika gagal, task kembali ke `CHANGES_REQUESTED` lalu direvisi dan diverifikasi ulang.
3. Jika revisi melebihi batas (`maxReviewCycles`), task otomatis berhenti di status `ESCALATED_TO_HUMAN` dan muncul di Dashboard CEO.
4. `AI Secretary` menghasilkan laporan ringkas akurat berdasarkan `AuditLog` dan status task aktual (tanpa mengarang hasil).

### Testing Strategy
- **Integration tests:** Simulasi end-to-end flow `CEO -> Manager -> Developer -> QA (Reject -> Pass) -> Secretary` menggunakan `MockProvider`.
- **Contract tests:** Memastikan `AI QA Engineer` tidak memiliki tool tulis ke `src/` dan `AI Manager` tidak bisa langsung memodifikasi file kode.
- **UI component & API tests:** Pengujian endpoint approval dan pembaruan status real-time.

### Potential Edge Cases
- **Cycle pada DAG:** `AI Manager` membuat subtask dengan dependensi melingkar (`A -> B -> A`) -> validasi topologi DAG di `TaskManager` sebelum eksekusi dimulai.
- **Ping-pong Review:** QA dan Developer berdebat tanpa konvergensi -> tegakkan `maxReviewCycles` + eskalasi wajib ke CEO.
- **Partial Failure:** Subtask A sukses, Subtask B gagal permanen -> tandai downstream subtask sebagai `BLOCKED` alih-alih gagal diam-diam.

---

## Phase 3: Persistent Memory, Task Queue & Observability

### Objective
Meningkatkan skalabilitas, keandalan eksekusi asinkron, memori jangka panjang lintas sesi, serta migrasi ke stack infrastruktur tercontainerisasi (PostgreSQL + Docker + Observability).

### Features
- Migrasi storage layer (via Drizzle) dari SQLite ke **PostgreSQL** + ekstensi `pgvector` untuk **Semantic Memory**.
- `MemorySystem` penuh: Working memory, Episodic task summaries, dan Semantic retrieval (RAG lokal menggunakan embedding model Ollama seperti `nomic-embed-text`).
- Persistent **Task Queue** (berbasis PostgreSQL queue / `pg-boss` atau Redis + `BullMQ`) untuk eksekusi background yang tahan restart (*crash recovery*).
- Observability lengkap: OpenTelemetry trace propagation + integrasi **Langfuse** (self-hosted opsional) untuk inspeksi trace prompt, latensi, dan biaya per peran.
- `infra/docker/docker-compose.yml` untuk menyatukan API, Worker, PostgreSQL, dan layanan observability opsional.

### Dependencies
- Output Phase 2 stabil.
- **Prasyarat infrastruktur (tersedia di device utama):** **Docker Desktop** & PostgreSQL (+ `pgvector`).
- **Packages tambahan:** `pg`, `pg-boss` (atau `bullmq` + `ioredis`), `langfuse` SDK (opsional), `@opentelemetry/api`.

### Acceptance Criteria
1. Jika worker process dimatikan saat task di tengah antrean, task tetap tersimpan di queue dan dilanjutkan/direcover saat worker menyala kembali.
2. Agent pada directive baru dapat mengambil konteks pengetahuan relevan dari episodic/semantic memory proyek sebelumnya sesuai `memoryScope` masing-masing.
3. Seluruh trace eksekusi multi-agent dapat ditelusuri menggunakan satu `traceId` dari API hingga pemanggilan LLM terakhir.

### Testing Strategy
- **Resilience / Crash recovery tests:** Simulasi restart worker di tengah eksekusi task.
- **Memory isolation tests:** Memastikan agent dengan namespace terbatas tidak bisa membaca memori rahasia/domain lain.
- **Performance tests:** Pengujian konkurensi beberapa task paralel terhadap PostgreSQL + Ollama rate limits.

### Potential Edge Cases
- **Memory Poisoning / Stale Knowledge:** Informasi lama atau salah tersimpan di Semantic Memory -> tambahkan metadata `verified`, `timestamp`, `sourceTaskId`, dan mekanisme invalidasi oleh `AI Administrator` / CEO.
- **Queue Starvation / Deadlock:** Worker pool penuh menunggu subtask yang butuh worker lain -> pisahkan priority/queue atau non-blocking wait untuk approval/subtasks.

---

## Phase 4: Automated Workflow & External Integrations

### Objective
Menghubungkan AI Workforce dengan trigger otomatis, jadwal rutin, dan sistem eksternal (GitHub, email, Slack/Discord, webhook) dengan tetap menjaga kontrol izin ketat.

### Features
- Integrasi **n8n** (opsional via Docker profile) atau internal event-webhook gateway untuk menerima trigger eksternal (mis. PR baru, issue masuk, laporan harian terjadwal).
- Penambahan peran **AI Designer** dan **AI Administrator** secara aktif ke dalam alur produksi.
- Policy-based Budget Automation: kuota harian/bulanan per agent & auto-downgrade ke model lokal saat anggaran cloud mendekati batas.
- Human Approval notifications (via Dashboard + opsional webhook/chat notification dengan signed approval token).

### Dependencies
- Output Phase 3 stabil.
- Opsional container `n8n` pada Docker Compose + webhook signature verification (`HMAC-SHA256`).

### Acceptance Criteria
1. Event terjadwal atau webhook terautentikasi otomatis memicu directive baru di `TaskManager` dan menghasilkan laporan via `AI Secretary`.
2. Webhook eksternal tanpa signature valid ditolak (401/403).
3. Batas anggaran cloud menghentikan pemanggilan Gemini API secara otomatis dan beralih ke fallback atau menunggu approval CEO.

### Testing Strategy
- **Webhook security tests:** Uji replay attack, invalid signature, dan malformed payload.
- **Budget enforcement tests:** Simulasi lonjakan penggunaan token hingga melewati cap harian.

### Potential Edge Cases
- **Webhook Storm / Duplicate Events:** Trigger berulang dari sistem eksternal memicu puluhan directive identik -> terapkan `idempotencyKey` dan rate limiting per sumber trigger.
- **Unattended High-Risk Trigger:** Trigger otomatis mencoba menjalankan aksi destruktif -> aturan absolut: task dari trigger non-interaktif tetap berhenti di `AWAITING_APPROVAL` untuk aksi `HIGH`/`CRITICAL`.

---

## Phase 5: Autonomous AI Workforce & Continuous Governance

### Objective
Mewujudkan virtual AI company yang mampu melakukan orkestrasi proyek multi-tahap secara semi-otonom dengan pengawasan CEO, evaluasi kualitas berkelanjutan, dan pengelolaan tim dinamis.

### Features
- **Dynamic Team Assembly:** `AI Manager` merekomendasikan komposisi agent & estimasi biaya sebelum proyek dimulai untuk disetujui CEO.
- **Evaluation & Benchmarking Suite:** Pengukuran akurasi, tingkat lolosan QA (*first-pass yield*), latensi, dan efisiensi biaya per agent/model (local vs cloud) berdasarkan histori `AuditLog`.
- **Policy & Prompt Versioning:** Pengujian regresi otomatis setiap kali `Procedural Memory` (system prompt / rubric QA) diperbarui.
- **Sandbox Execution Isolation:** Eksekusi kode/command `AI Developer` & `AI QA Engineer` dijalankan di dalam ephemeral container terisolasi (bukan langsung di host).

### Dependencies
- Output Phase 1–4 stabil.
- Docker Engine socket/rootless container runner untuk isolated code execution sandbox.

### Acceptance Criteria
1. Proyek multi-modul dapat dijalankan dari directive hingga laporan final dengan intervensi manusia hanya pada *strategic checkpoints* dan gerbang risiko tinggi.
2. Perubahan prompt/model diuji terlebih dahulu terhadap dataset benchmark internal sebelum dipromosikan ke konfigurasi aktif.
3. Eksekusi kode yang tidak dipercaya terisolasi penuh di dalam container ephemeral tanpa akses ke host network/filesystem sensitif.

### Testing Strategy
- **Benchmark regression tests:** Perbandingan skor kualitas & biaya antar versi agent.
- **Container escape / isolation verification:** Verifikasi pembatasan CPU, memori, network, dan mount volume pada sandbox eksekusi.

### Potential Edge Cases
- **Silent Quality Drift:** Update model Ollama atau Gemini mengubah pola output sehingga QA pass rate turun -> deteksi otomatis lewat metrik `first-pass yield` di `AuditLog` dan peringatan ke CEO.
- **Over-delegation Overhead:** Biaya koordinasi Manager/QA lebih besar daripada tugas sederhana -> terapkan *fast-path policy* yang disetujui CEO untuk task rutin berisiko rendah.
