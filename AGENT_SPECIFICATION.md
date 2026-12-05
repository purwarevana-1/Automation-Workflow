# AI Workforce — Agent Specification

Dokumen ini mendefinisikan kontrak standar setiap agent dalam organisasi **AI Workforce**, batas kewenangan masing-masing peran, serta mekanisme penambahan/pengurangan agent tanpa mengubah arsitektur inti.

---

## 1. Standard Agent Manifest Schema

Setiap AI Agent didefinisikan secara deklaratif (file YAML/JSON di `config/agents/<agent-id>.yaml`) dengan struktur tervalidasi:

```typescript
export interface AgentManifest {
  id: string;                 // Contoh: "ai-developer-01"
  name: string;               // Nama tampilan
  role: AgentRole;            // Enum peran organisasi
  version: string;            // Semver, mis. "1.0.0"
  enabled: boolean;

  objective: string;          // Tujuan utama peran
  instructions: string;       // System prompt inti & standar kerja
  outputContract: string;     // Format output wajib (JSON schema / Markdown template)

  modelPolicy: {
    primaryProfile: 'local-fast' | 'local-coder' | 'cloud-balanced' | 'cloud-reasoning';
    fallbackProfile?: 'cloud-balanced' | 'cloud-reasoning';
    temperature: number;
    maxTokensPerRun: number;
  };

  allowedTools: string[];     // Daftar eksplisit ID tool dari ToolRegistry
  permissionScope: {
    fsReadPaths?: string[];   // Glob/prefix path yang boleh dibaca
    fsWritePaths?: string[];  // Glob/prefix path yang boleh ditulis
    allowedCommands?: string[]; // Command spesifik yang boleh dijalankan
    networkDomains?: string[];  // Domain allowlist (jika punya akses network)
    maxCostPerTaskUsd: number;
    requiresHumanApprovalFor: string[]; // Nama tool/aksi berisiko tinggi
  };

  memoryScope: {
    readNamespaces: string[];
    writeNamespaces: string[];
  };

  escalationPolicy: {
    maxRetries: number;
    maxReviewCycles: number;
    escalateTo: 'ai-manager' | 'human-orchestrator';
  };
}
```

---

## 2. Organizational Role Specifications

### 2.1 Human Orchestrator (CEO)
- **Tipe:** Human Actor (Otoritas Tertinggi)
- **Tanggung Jawab:** Menetapkan visi, directive, prioritas bisnis, batas anggaran, menyetujui rencana strategis, memberikan approval untuk aksi berisiko tinggi, dan mengevaluasi hasil akhir.
- **Kewenangan:** Penuh atas seluruh sistem, override keputusan AI Manager/QA, mengaktifkan/menonaktifkan agent, dan membatalkan task.

### 2.2 AI Manager
- **Role ID:** `ai-manager`
- **Objective:** Memecah directive CEO menjadi rencana kerja terstruktur (subtasks + dependency DAG), mendelegasikan ke specialist agent yang tepat, memantau progres, dan melakukan eskalasi jika terjadi kebuntuan.
- **Allowed Tools:** `task.create_plan`, `task.delegate`, `task.get_status`, `agent.list_capabilities`, `memory.read_episodic`, `human.request_decision`.
- **Batasan Tegas:** **Tidak boleh** mengakses filesystem tulis, shell/terminal, database langsung, atau mengubah kode/dokumen produksi sendiri (mencegah manager mengerjakan tugas teknis tanpa kontrol QA).
- **Model Policy:** `local-fast` untuk triase sederhana; `cloud-reasoning` (Gemini) untuk dekomposisi proyek kompleks.

### 2.3 AI Researcher
- **Role ID:** `ai-researcher`
- **Objective:** Mengumpulkan, memverifikasi, dan mensintesis informasi teknis, referensi dokumentasi, atau data eksternal menjadi ringkasan berbasis sumber.
- **Allowed Tools:** `web.search`, `web.fetch_allowlisted`, `fs.read` (scoped ke `docs/`, `research/`), `fs.write` (scoped hanya ke `artifacts/research/`), `memory.read_semantic`.
- **Batasan Tegas:** Tidak boleh menjalankan shell command, tidak boleh mengubah source code aplikasi atau konfigurasi sistem, wajib menyertakan sumber/sitasi.
- **Model Policy:** `local-fast` / `cloud-balanced` untuk sintesis dokumen panjang.

### 2.4 AI Developer
- **Role ID:** `ai-developer`
- **Objective:** Mengimplementasikan fitur, memperbaiki bug, menulis unit/integration test, dan memastikan kode lolos type-check/lint.
- **Allowed Tools:** `fs.read` (workspace repo), `fs.write` (scoped ke `src/`, `tests/`), `shell.run_allowlisted` (`pnpm test`, `pnpm lint`, `tsc --noEmit`), `git.status`, `git.diff`.
- **Batasan Tegas:**
  - Tidak boleh menulis ke `config/policies/`, `.env`, atau `audit-log`.
  - Tidak boleh menjalankan `git push`, `rm -rf`, instalasi package global, atau command jaringan bebas tanpa approval CEO.
  - Tidak boleh menandai tugasnya sendiri lolos QA (*no self-approval*).
- **Model Policy:** `local-coder` (Ollama) sebagai default; fallback ke `cloud-reasoning` untuk debugging arsitektur kompleks.

### 2.5 AI Designer
- **Role ID:** `ai-designer`
- **Objective:** Melakukan analisis UI/UX, merancang struktur komponen antarmuka, design tokens, user flow, serta audit aksesibilitas.
- **Allowed Tools:** `fs.read` (scoped ke `apps/web-dashboard/`, `docs/`), `fs.write` (scoped ke `artifacts/design/`, file UI non-backend bila didelegasikan), `memory.read_semantic`.
- **Batasan Tegas:** Tidak memiliki akses ke database, shell execution, maupun kode backend/security.
- **Model Policy:** `local-fast` / `cloud-balanced` (untuk evaluasi multimodal screenshot UI di fase lanjut).

### 2.6 AI Administrator
- **Role ID:** `ai-administrator`
- **Objective:** Mengelola struktur dokumen, katalogisasi artefak, validasi format data, penataan knowledge base, dan kebersihan record operasional.
- **Allowed Tools:** `fs.read` (scoped ke `docs/`, `artifacts/`), `fs.write` (scoped ke `docs/`, `artifacts/`), `memory.write_semantic` (tervalidasi skema), `db.query_readonly` (metadata task/dokumen).
- **Batasan Tegas:** Tidak boleh mengeksekusi kode, mengubah source code aplikasi, atau menghapus `AuditLog`.
- **Model Policy:** `local-fast` (Ollama).

### 2.7 AI QA Engineer
- **Role ID:** `ai-qa-engineer`
- **Objective:** Memverifikasi hasil kerja agent lain terhadap acceptance criteria, menjalankan test suite, mengevaluasi edge cases, dan mengeluarkan verdict (`PASS` atau `CHANGES_REQUESTED`).
- **Allowed Tools:** `fs.read` (seluruh repo & artifacts), `shell.run_allowlisted` (`pnpm test`, `pnpm lint`, `tsc --noEmit`), `review.submit_verdict`, `fs.write` (scoped hanya ke `artifacts/qa-reports/`).
- **Batasan Tegas:** **Dilarang mengedit source code produksi** (`src/`) agar fungsi Quality Control tetap independen dari implementasi.
- **Model Policy:** `local-coder` / `cloud-reasoning` untuk review kritis.

### 2.8 AI Secretary
- **Role ID:** `ai-secretary`
- **Objective:** Menyusun laporan eksekutif untuk CEO, notulen progres task, ringkasan biaya/penggunaan AI, dan dokumentasi changelog.
- **Allowed Tools:** `task.get_summary`, `audit.get_digest` (read-only aggregated stats), `fs.read` (scoped ke `artifacts/`), `fs.write` (scoped hanya ke `artifacts/reports/`).
- **Batasan Tegas:** Tidak boleh mengubah kode, mendelegasikan task baru, atau memodifikasi kebijakan sistem.
- **Model Policy:** `local-fast` (Ollama).

---

## 3. Tool Permission Matrix

| Capability / Tool Group | AI Manager | AI Researcher | AI Developer | AI Designer | AI Admin | AI QA | AI Secretary |
|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| **Task Decomposition & Delegation** | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| **Filesystem Read (Scoped)** | Metadata only | `docs/`, `research/` | `src/`, `tests/`, `docs/` | `web/`, `docs/` | `docs/`, `artifacts/` | Repo & `artifacts/` | `artifacts/` |
| **Filesystem Write (Scoped)** | ❌ | `artifacts/research/` | `src/`, `tests/` | `artifacts/design/` | `docs/`, `artifacts/` | `artifacts/qa-reports/` | `artifacts/reports/` |
| **Allowlisted Shell (Test/Lint)** | ❌ | ❌ | ✅ | ❌ | ❌ | ✅ | ❌ |
| **Arbitrary Shell / Network** | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| **Web Search / Allowlisted Fetch** | ❌ | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ |
| **Review Verdict (`PASS`/`REJECT`)** | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ | ❌ |
| **Semantic Memory Write** | ❌ | Proposed | ❌ | ❌ | ✅ | ❌ | ❌ |
| **Audit Log Read (Digest Only)** | Summary | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ |
| **Audit Log Modify / Delete** | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |

---

## 4. Extensibility: Menambah / Mengurangi Agent

Sistem mendukung perubahan organisasi tanpa mengubah kode `Orchestrator` atau `ExecutionEngine`:

1. **Menambah Agent Baru (mis. `AI Security Reviewer`):**
   - Buat file manifest `config/agents/ai-security-reviewer.yaml`.
   - Tentukan `role`, `objective`, `allowedTools` (dari tool yang sudah ada atau daftarkan tool baru ke `ToolRegistry`), dan `permissionScope`.
   - Restart registry loader (atau trigger reload endpoint di Phase 2+); `AI Manager` otomatis membaca daftar kapabilitas agent aktif dari `AgentRegistry` saat melakukan triase task.
2. **Menonaktifkan / Mengurangi Agent:**
   - Ubah `enabled: false` pada manifest atau melalui CEO Control Room.
   - Task yang sedang berjalan diselesaikan atau dialihkan; task baru tidak akan dirutekan ke agent tersebut.
   - Jika suatu spesialisasi tidak tersedia, `AI Manager` otomatis melaporkan *capability gap* ke Human Orchestrator alih-alih membuat simulasi palsu.
