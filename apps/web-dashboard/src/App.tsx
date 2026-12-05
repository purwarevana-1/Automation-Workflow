import React, { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import type { AgentSummary, ApprovalItem, AuditDigest, AuditItem, TaskItem } from './types';

export function App(): React.ReactElement {
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [approvals, setApprovals] = useState<ApprovalItem[]>([]);
  const [audit, setAudit] = useState<AuditItem[]>([]);
  const [digest, setDigest] = useState<AuditDigest | null>(null);

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [singleAgentId, setSingleAgentId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshAll = useCallback(async () => {
    try {
      const [a, t, ap, au, d] = await Promise.all([
        api.getAgents(),
        api.getTasks(),
        api.getApprovals(),
        api.getAudit(),
        api.getDigest(),
      ]);
      setAgents(a);
      setTasks(t);
      setApprovals(ap);
      setAudit(au);
      setDigest(d);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    void refreshAll();
    const es = new EventSource('/api/events');
    es.onmessage = () => {
      void refreshAll();
    };
    return () => es.close();
  }, [refreshAll]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !description.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      await api.submitDirective({
        title: title.trim(),
        description: description.trim(),
        singleAgentId: singleAgentId || undefined,
      });
      setTitle('');
      setDescription('');
      await refreshAll();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="layout">
      <header className="header">
        <div>
          <h1 style={{ margin: 0 }}>AI Workforce — CEO Control Room</h1>
          <div className="muted">Human Orchestrator Governance & Multi-Agent Telemetry</div>
        </div>
        <button className="secondary" onClick={() => void refreshAll()}>
          Refresh
        </button>
      </header>

      {error && (
        <div className="card" style={{ borderColor: '#ef4444', color: '#fca5a5' }}>
          {error}
        </div>
      )}

      <section className="kpis">
        <div className="card">
          <div className="kpi-label">Active Agents</div>
          <div className="kpi-val">{agents.filter((a) => a.enabled).length} / {agents.length}</div>
        </div>
        <div className="card">
          <div className="kpi-label">Total Tasks</div>
          <div className="kpi-val">{tasks.length}</div>
        </div>
        <div className="card">
          <div className="kpi-label">Pending Approvals</div>
          <div className="kpi-val">{approvals.length}</div>
        </div>
        <div className="card">
          <div className="kpi-label">Total AI Spend</div>
          <div className="kpi-val">${(digest?.totalCostUsd ?? 0).toFixed(4)}</div>
        </div>
      </section>

      <section className="grid-2">
        <form className="card" onSubmit={(e) => void handleSubmit(e)}>
          <h2 style={{ marginTop: 0 }}>Issue CEO Directive</h2>
          <label className="muted">Directive Title</label>
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="e.g., Audit auth module and write test report"
            required
          />
          <label className="muted">Instructions & Acceptance Criteria</label>
          <textarea
            rows={4}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Describe goals, scope, and constraints..."
            required
          />
          <label className="muted">Execution Mode</label>
          <select value={singleAgentId} onChange={(e) => setSingleAgentId(e.target.value)}>
            <option value="">Multi-Agent Orchestration (AI Manager + QA + Secretary)</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                Single Agent: {a.name} ({a.role})
              </option>
            ))}
          </select>
          <button type="submit" disabled={submitting}>
            {submitting ? 'Dispatching...' : 'Submit Directive'}
          </button>
        </form>

        <div className="card">
          <h2 style={{ marginTop: 0 }}>HITL Approval Queue</h2>
          {approvals.length === 0 ? (
            <p className="muted">No pending high-risk tool approvals.</p>
          ) : (
            approvals.map((ap) => (
              <div key={ap.id} className="card" style={{ marginBottom: 10 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <strong>{ap.actionSummary}</strong>
                  <span className="badge PENDING">{ap.riskLevel}</span>
                </div>
                <pre style={{ fontSize: 11, overflowX: 'auto', color: '#93a4c7' }}>{ap.argumentsJson}</pre>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button onClick={() => void api.decideApproval(ap.id, 'APPROVED').then(refreshAll)}>
                    Approve
                  </button>
                  <button className="danger" onClick={() => void api.decideApproval(ap.id, 'DENIED').then(refreshAll)}>
                    Deny
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </section>

      <section className="card">
        <h2 style={{ marginTop: 0 }}>Organization Roster</h2>
        <table>
          <thead>
            <tr>
              <th>Agent</th>
              <th>Role</th>
              <th>Model Profile</th>
              <th>Status</th>
              <th>Tools</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {agents.map((a) => (
              <tr key={a.id}>
                <td><strong>{a.name}</strong></td>
                <td>{a.role}</td>
                <td>{a.primaryProfile}</td>
                <td><span className={`badge ${a.status}`}>{a.status}</span></td>
                <td className="muted">{a.allowedTools.join(', ')}</td>
                <td>
                  <button
                    className="secondary"
                    onClick={() => void api.toggleAgent(a.id, !a.enabled).then(refreshAll)}
                  >
                    {a.enabled ? 'Suspend' : 'Enable'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="card">
        <h2 style={{ marginTop: 0 }}>Task Pipeline</h2>
        <table>
          <thead>
            <tr>
              <th>Key</th>
              <th>Title</th>
              <th>Assigned</th>
              <th>Status</th>
              <th>Reviews</th>
              <th>Summary / Feedback</th>
            </tr>
          </thead>
          <tbody>
            {tasks.slice(0, 20).map((t) => (
              <tr key={t.id}>
                <td>{t.key}</td>
                <td>{t.title}</td>
                <td>{t.assignedAgentId ?? 'root'}</td>
                <td><span className={`badge ${t.status}`}>{t.status}</span></td>
                <td>{t.reviewCycleCount}</td>
                <td className="muted">{(t.outputSummary ?? t.errorMessage ?? '-').slice(0, 110)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="card">
        <h2 style={{ marginTop: 0 }}>Recent Audit Log</h2>
        <table>
          <thead>
            <tr>
              <th>Time</th>
              <th>Actor</th>
              <th>Action</th>
              <th>Status</th>
              <th>Tokens</th>
              <th>Cost</th>
            </tr>
          </thead>
          <tbody>
            {audit.slice(0, 15).map((ev) => (
              <tr key={ev.id}>
                <td className="muted">{new Date(ev.timestamp).toLocaleTimeString()}</td>
                <td>{ev.agentId ?? ev.actorType}</td>
                <td>{ev.action}</td>
                <td><span className={`badge ${ev.status}`}>{ev.status}</span></td>
                <td>{ev.inputTokens + ev.outputTokens}</td>
                <td>${ev.costUsd.toFixed(5)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
