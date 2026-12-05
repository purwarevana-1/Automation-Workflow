# AI Workforce — System Design

Dokumen ini merinci desain mekanisme internal, siklus hidup (*lifecycle*), aliran data, integrasi AI provider, arsitektur memori, serta kontrol otorisasi pada **AI Workforce**.

---

## 1. Agent Lifecycle

Setiap agent didaftarkan secara deklaratif di `AgentRegistry` dan memiliki state operasional yang dikelola oleh runtime:

```mermaid
stateDiagram-v2
    [*] --> DRAFT: Manifest loaded
    DRAFT --> REGISTERED: Schema & Policy validated
    DRAFT --> INVALID: Validation failed
    REGISTERED --> IDLE: Activated in Registry
    IDLE --> ASSIGNED: Task allocated by Orchestrator
    ASSIGNED --> EXECUTING: Execution Engine started
    EXECUTING --> AWAITING_APPROVAL: High-risk tool / HITL gate
    AWAITING_APPROVAL --> EXECUTING: Approved by Human CEO
    AWAITING_APPROVAL --> IDLE: Rejected / Aborted
    EXECUTING --> IDLE: Task completed or handed off
    IDLE --> SUSPENDED: Disabled by CEO / Policy breach
    SUSPENDED --> IDLE: Re-enabled
    IDLE --> RETIRED: Removed from active roster
```

### Aturan Transisi Agent
- **Validasi Pra-Registrasi:** Manifest wajib lolos validasi Zod dan memastikan seluruh `allowedTools` terdaftar di `ToolRegistry` serta tidak melanggar `GlobalSecurityPolicy`.
- **Stateless Worker Execution:** Identitas dan konfigurasi agent disimpan di `AgentRegistry`, sedangkan state eksekusi per task diisolasi di `ExecutionContext` agar satu definisi agent dapat melayani banyak task secara aman.
- **Auto-Suspension:** Jika sebuah agent melebihi batas error beruntun atau memicu pelanggaran permission berulang, sistem dapat menandai agent sebagai `SUSPENDED` dan memberi notifikasi ke Human Orchestrator.

---

## 2. Task Lifecycle

Setiap instruksi manusia menjadi **Root Task (Directive)** yang dapat dipecah menjadi pohon **Subtasks** dengan relasi dependensi:

```mermaid
stateDiagram-v2
    [*] --> CREATED: Submitted by Human CEO
    CREATED --> TRIAGED: AI Manager analyzes & decomposes
    TRIAGED --> QUEUED: Subtasks scheduled by DAG
    QUEUED --> IN_PROGRESS: Assigned to Specialist Agent
    IN_PROGRESS --> AWAITING_APPROVAL: Requires CEO decision
    AWAITING_APPROVAL --> IN_PROGRESS: CEO approved
    AWAITING_APPROVAL --> CANCELLED: CEO rejected
    IN_PROGRESS --> IN_REVIEW: Output submitted
    IN_REVIEW --> CHANGES_REQUESTED: QA / Review failed
    CHANGES_REQUESTED --> IN_PROGRESS: Re-assigned (cycle <= max)
    CHANGES_REQUESTED --> ESCALATED_TO_HUMAN: Max review cycles exceeded
    IN_PROGRESS --> FAILED: Unrecoverable error / timeout
    FAILED --> ESCALATED_TO_HUMAN: Requires intervention
    IN_REVIEW --> COMPLETED: QA + Acceptance criteria met
    ESCALATED_TO_HUMAN --> IN_PROGRESS: CEO guidance provided
    ESCALATED_TO_HUMAN --> CANCELLED: CEO aborts task
```

### Properti Wajib Task
- `taskId`, `parentTaskId` (nullable), `rootDirectiveId`
- `title`, `description`, `acceptanceCriteria[]`
- `assignedAgentId`, `priority`, `dependencies[]`
- `status`, `retryCount`, `reviewCycleCount`
- `budget` (`maxTokens`, `maxCostUsd`, `timeoutMs`)
- `artifacts[]` (referensi output file/dokumen yang dihasilkan)

---

## 3. Orchestration Flow

Alur koordinasi dari instruksi CEO hingga laporan final:

```mermaid
sequenceDiagram
    actor CEO as Human Orchestrator (CEO)
    participant ORC as Orchestrator
    participant MGR as AI Manager
    participant TM as Task Manager
    participant WRK as Specialist Agent (e.g. Dev/Researcher)
    participant PERM as Permission System
    participant QA as AI QA Engineer
    participant SEC as AI Secretary
    participant AUD as Audit Log

    CEO->>ORC: Submit Directive + Constraints
    ORC->>AUD: Log DirectiveReceived
    ORC->>MGR: Request Decomposition & Plan
    MGR-->>ORC: Structured Plan (Subtasks + DAG + Assigned Roles)
    ORC->>TM: Persist Subtasks & Dependencies

    Note over CEO,ORC: Optional Plan Approval Gate untuk proyek besar

    loop While Ready Subtasks Exist
        TM-->>ORC: Next Runnable Subtask
        ORC->>WRK: Execute Subtask (Scoped Context)
        WRK->>PERM: Request Tool Access
        alt Allowed
            PERM-->>WRK: Grant + Execute Sandboxed Tool
        else Requires HITL Approval
            PERM->>CEO: Pause & Request Approval
            CEO-->>PERM: Approve / Deny
        else Denied
            PERM-->>WRK: PermissionDeniedError
        end
        WRK-->>ORC: Submit Artifact / Result
        ORC->>QA: Review Output vs Acceptance Criteria
        alt QA Rejects & reviewCycle < max
            QA-->>ORC: Defect List + Feedback
            ORC->>TM: Transition to CHANGES_REQUESTED
        else QA Passes
            QA-->>ORC: Verdict = PASS
            ORC->>TM: Transition to COMPLETED
        end
    end

    ORC->>SEC: Generate Executive Summary & Audit Digest
    SEC-->>CEO: Final Report + Artifacts for Evaluation
```

---

## 4. Data Flow (Per-Execution Pipeline)

Di dalam `ExecutionEngine`, setiap langkah eksekusi agent mengikuti pipeline deterministik:

1. **Input Validation:** Payload task dan parameter input divalidasi dengan skema Zod.
2. **Context Hydration:** `MemorySystem` mengambil:
   - Deskripsi task & acceptance criteria,
   - Ringkasan output task dependensi sebelumnya (bukan seluruh raw chat history),
   - Semantic knowledge yang relevan sesuai `memoryScope` agent.
3. **Prompt Assembly:** Menggabungkan *System Instruction* agent, *Tool Definitions* (hanya yang diizinkan oleh `PermissionSystem`), dan *Sanitized Task Context*.
4. **AI Provider Call:** `ModelRouter` memilih provider (Ollama lokal atau Gemini API) sesuai `modelPolicy` dan `BudgetGuard`.
5. **Tool Execution Loop:**
   - LLM mengembalikan teks final atau `ToolCall[]`.
   - Setiap `ToolCall` melewati: `Zod Input Validation -> PermissionSystem.authorize() -> Sandboxed Tool Execution -> Output Sanitization -> AuditLog.record()`.
   - Loop berhenti jika output final tercapai, `maxSteps` tercapai, atau error fatal terjadi.
6. **Structured Output Validation:** Hasil akhir agent divalidasi terhadap output schema task.
7. **Review & Persistence:** Hasil dikirim ke `ReviewSystem`; `MemorySystem` menyimpan ringkasan episodik; `AuditLog` mencatat durasi, token, estimasi biaya, dan status akhir.

---

## 5. AI Provider Integration & Abstraction Layer

Agar model dapat diganti tanpa menyentuh business logic agent, seluruh pemanggilan LLM melewati port `LLMProvider`:

```typescript
export interface LLMMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCallId?: string;
}

export interface LLMToolSpec {
  name: string;
  description: string;
  jsonSchema: Record<string, unknown>;
}

export interface LLMCompletionRequest {
  modelProfile: 'local-fast' | 'local-coder' | 'cloud-reasoning' | 'cloud-balanced';
  messages: LLMMessage[];
  tools?: LLMToolSpec[];
  responseSchema?: Record<string, unknown>;
  temperature?: number;
  maxTokens?: number;
  traceId: string;
}

export interface LLMCompletionResponse {
  content: string;
  toolCalls: Array<{ id: string; name: string; arguments: unknown }>;
  usage: { inputTokens: number; outputTokens: number; estimatedCostUsd: number };
  provider: 'ollama' | 'gemini' | 'mock';
  modelId: string;
  latencyMs: number;
}

export interface LLMProvider {
  readonly name: 'ollama' | 'gemini' | 'mock';
  complete(request: LLMCompletionRequest): Promise<LLMCompletionResponse>;
  healthCheck(): Promise<{ ok: boolean; details?: string }>;
}
```

### Strategi Routing (`ModelRouter`)
1. **Default Local-First:** `local-fast` dan `local-coder` dipetakan ke **Ollama** (biaya \$0).
2. **Controlled Cloud Escalation:** `cloud-reasoning` (mis. untuk `AI Manager` saat merencanakan proyek kompleks atau fallback jika Ollama gagal menghasilkan structured JSON setelah N kali retry) diarahkan ke **Google Gemini API**.
3. **Budget Guard:** Sebelum memanggil Gemini API, `ModelRouter` memeriksa sisa kuota harian dan batas biaya per root directive. Jika kuota habis, router menolak eskalasi atau meminta persetujuan Human CEO.
4. **Testability:** `MockProvider` mengimplementasikan interface yang sama untuk unit dan integration testing deterministik tanpa koneksi jaringan maupun biaya API.

---

## 6. Memory Architecture

Memori dipisah menjadi empat lapisan agar konteks tetap relevan, hemat token, dan tidak membocorkan data antar domain:

| Lapisan | Isi | Masa Hidup | Penyimpanan (Phase 1–2 -> Phase 3+) | Akses |
|---|---|---|---|---|
| **Working Memory** | State percakapan & observasi tool dalam 1 eksekusi task | Sementara (per task run) | In-Memory -> Redis / DB Checkpoint | Hanya agent yang sedang mengeksekusi task tersebut |
| **Episodic Memory** | Ringkasan task selesai, keputusan, defect QA, dan hasil | Jangka menengah/panjang | SQLite -> PostgreSQL | Scoped per `projectId` / `directiveId` |
| **Semantic Memory** | Pengetahuan domain, hasil riset terverifikasi, dokumen proyek | Permanen (dapat diupdate) | File/SQLite FTS5 -> PostgreSQL + `pgvector` | Read-only untuk kebanyakan agent; write hanya via Administrator / Researcher tervalidasi |
| **Procedural Memory** | Prompt template, rubric QA, checklist standar, lesson learned | Versioned | Git-tracked YAML/Markdown | Read-only untuk agent; perubahan wajib approval CEO |

---

## 7. Permission Architecture

Keamanan tidak boleh bergantung pada *"kepatuhan LLM terhadap prompt"*. Seluruh kontrol ditegakkan secara deterministik di kode `PermissionSystem`.

### Model Otorisasi (RBAC + ABAC)
Setiap permintaan eksekusi tool membawa konteks:
`(agentId, role, toolName, toolArgs, taskId, riskLevel)`.

Evaluasi berjalan berurutan:
1. **Role Allowlist Check (RBAC):** Apakah `toolName` tercantum pada `agent.allowedTools`? Jika tidak -> **DENY**.
2. **Resource Scope Check (ABAC):**
   - *Filesystem:* Path di-resolve secara kanonik (`path.resolve`) lalu dicek berada di dalam `allowedPaths` (mencegah path traversal `../` dan akses ke `.env` / sistem OS).
   - *Shell/Command:* Hanya command dalam `allowedCommands` (mis. `pnpm test`, `tsc --noEmit`) dengan argumen tervalidasi; dilarang shell injection (`;`, `&&`, pipe bebas).
   - *Network:* Hanya domain pada allowlist (atau search API resmi); dilarang akses IP internal/metadata cloud (`127.0.0.1`, `169.254.169.254`).
   - *Database:* Pemisahan tool read-only vs write, dengan query terparameterisasi.
3. **Risk & HITL Gate:**
   - `LOW`: Eksekusi otomatis + catat ke `AuditLog`.
   - `MEDIUM`: Eksekusi otomatis dengan batas kuota/rate limit + catat ke `AuditLog`.
   - `HIGH` / `CRITICAL`: Eksekusi **ditahan** (`AWAITING_APPROVAL`), sistem mengirim detail aksi (tool, argumen, dampak) ke Human Orchestrator untuk konfirmasi eksplisit.

---

## 8. Error Handling & Auditability

- **Typed Error Hierarchy:** `ValidationError`, `PermissionDeniedError`, `ProviderTimeoutError`, `BudgetExceededError`, `ToolExecutionError`, `ApprovalRequiredError`.
- **Retry vs Escalation:** Error transien jaringan/LLM di-retry dengan exponential backoff; `PermissionDeniedError` tidak pernah di-retry (langsung dicatat sebagai security event dan dialihkan).
- **Immutable Audit Log:** Setiap event mencatat `timestamp`, `traceId`, `directiveId`, `taskId`, `agentId`, `actorType`, `action`, `inputHash/summary`, `status`, `tokenUsage`, dan `costUsd`. Secrets (API key, token) disanitasi sebelum penulisan log.
