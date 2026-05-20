import { useState, useEffect, useMemo } from 'react';
import { useSelector } from 'react-redux';
import { Navigate } from 'react-router-dom';
import Layout from '../../components/Layout';
import api from '../../api/client';

const STATUS_COLORS = {
  NEW:                    { bg: '#fef3c7', fg: '#92400e' },
  AWAITING_CLAUDE_REVIEW: { bg: '#dbeafe', fg: '#1e40af' },
  AWAITING_USER_REPLY:    { bg: '#fce7f3', fg: '#9f1239' },
  TRIAGED:                { bg: '#f3e8ff', fg: '#6b21a8' },
  FIXED:                  { bg: '#dcfce7', fg: '#166534' },
  REGRESSION:             { bg: '#fee2e2', fg: '#991b1b' },
  WONTFIX:                { bg: '#e5e7eb', fg: '#374151' },
};

const ROLE_COLORS = {
  USER:     { bg: '#f9fafb', border: '#e5e7eb', label: 'User' },
  CLAUDE:   { bg: '#eff6ff', border: '#bfdbfe', label: 'Claude' },
  REVIEWER: { bg: '#fef9c3', border: '#fde047', label: 'Reviewer' },
};

function Pill({ status }) {
  const c = STATUS_COLORS[status] || { bg: '#e5e7eb', fg: '#374151' };
  return (
    <span style={{
      display: 'inline-block', padding: '3px 10px', borderRadius: 12,
      background: c.bg, color: c.fg, fontSize: 11, fontWeight: 700,
      textTransform: 'uppercase', letterSpacing: 0.4,
    }}>{(status || '').replace(/_/g, ' ')}</span>
  );
}

function MessageRow({ m }) {
  const role = ROLE_COLORS[m.author_role] || ROLE_COLORS.USER;
  const indent = m.author_role === 'USER' ? 36 : 0;
  return (
    <div style={{
      marginLeft: indent, padding: '10px 14px', borderRadius: 8,
      background: role.bg, border: `1px solid ${role.border}`,
      marginBottom: 8, fontSize: 13, lineHeight: 1.55, whiteSpace: 'pre-wrap',
    }}>
      <div style={{ fontSize: 11, fontWeight: 600, color: '#6b7280', marginBottom: 4 }}>
        {role.label}
        {m.author_email && ` · ${m.author_email}`}
        {' · '}{new Date(m.created_at).toLocaleString()}
        {m.author_role !== 'USER' && m.seen_by_user_at && (
          <span style={{ color: '#16a34a', marginLeft: 6 }}>✓ seen by user</span>
        )}
        {m.author_role === 'USER' && m.seen_by_claude_at && (
          <span style={{ color: '#16a34a', marginLeft: 6 }}>✓ seen by Claude</span>
        )}
      </div>
      {m.body}
    </div>
  );
}

function BugCard({ b, expanded, onToggle }) {
  const claudeMsgs = (b.messages || []).filter(m => m.author_role !== 'USER');
  return (
    <div style={{
      background: '#fff', border: '1px solid #e5e7eb', borderRadius: 10,
      marginBottom: 12, padding: 16,
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, cursor: 'pointer' }} onClick={onToggle}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6, flexWrap: 'wrap' }}>
            <Pill status={b.status} />
            <span style={{ fontSize: 13, fontWeight: 700, color: '#111827' }}>#{b.id}</span>
            {b.env_label && (
              <span style={{ fontSize: 10, padding: '2px 6px', borderRadius: 4, background: '#1f2937', color: '#fff', fontWeight: 700 }}>
                {b.env_label}
              </span>
            )}
            {b.has_screenshot && (
              <span style={{ fontSize: 11, color: '#6b7280' }}>📷 has screenshot</span>
            )}
            {b.regression_of_id && (
              <span style={{ fontSize: 11, color: '#991b1b', fontWeight: 600 }}>regression of #{b.regression_of_id}</span>
            )}
            <span style={{ fontSize: 11, color: '#6b7280' }}>
              {b.reporter_name || b.reporter} · filed {new Date(b.created_at).toLocaleString()}
            </span>
            {claudeMsgs.length > 0 && (
              <span style={{ fontSize: 11, color: '#3730a3' }}>{claudeMsgs.length} Claude {claudeMsgs.length === 1 ? 'reply' : 'replies'}</span>
            )}
          </div>
          <div style={{ fontSize: 13, color: '#111827', lineHeight: 1.5, whiteSpace: 'pre-wrap', maxHeight: expanded ? 'none' : 60, overflow: 'hidden', position: 'relative' }}>
            {b.body}
          </div>
          {!expanded && (b.body || '').length > 200 && (
            <div style={{ fontSize: 11, color: '#3b82f6', marginTop: 4 }}>… click to expand</div>
          )}
        </div>
        <div style={{ fontSize: 11, color: '#6b7280', whiteSpace: 'nowrap' }}>{expanded ? '▼' : '▶'}</div>
      </div>

      {expanded && (
        <div style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid #e5e7eb' }}>
          {b.page_url && (
            <div style={{ fontSize: 11, color: '#6b7280', fontFamily: 'monospace', marginBottom: 8, wordBreak: 'break-all' }}>
              <strong>URL:</strong> {b.page_url}
            </div>
          )}
          {b.user_agent && (
            <div style={{ fontSize: 10, color: '#9ca3af', fontFamily: 'monospace', marginBottom: 8, wordBreak: 'break-all' }}>
              <strong>UA:</strong> {b.user_agent}
            </div>
          )}
          {b.screenshot_data_url && (
            <div style={{ marginBottom: 12 }}>
              <a href={b.screenshot_data_url} target="_blank" rel="noopener" style={{ display: 'inline-block' }}>
                <img src={b.screenshot_data_url} alt="screenshot" style={{ maxWidth: '100%', maxHeight: 400, border: '1px solid #e5e7eb', borderRadius: 6 }} />
              </a>
              <div style={{ fontSize: 10, color: '#9ca3af', marginTop: 4 }}>Click image to open in new tab</div>
            </div>
          )}
          {b.screenshot_note && !b.screenshot_data_url && (
            <div style={{ marginBottom: 12, padding: '10px 14px', background: '#fafafa', border: '1px dashed #d1d5db', borderRadius: 6, fontSize: 12, color: '#6b7280' }}>
              <strong>Screenshot description (image purged on close):</strong>
              <div style={{ marginTop: 6, color: '#374151', whiteSpace: 'pre-wrap' }}>{b.screenshot_note}</div>
            </div>
          )}

          {b.messages && b.messages.length > 0 ? (
            <div>
              <div style={{ fontSize: 11, fontWeight: 700, color: '#6b7280', textTransform: 'uppercase', letterSpacing: 0.4, marginBottom: 8 }}>
                Thread ({b.messages.length})
              </div>
              {b.messages.map(m => <MessageRow key={m.id} m={m} />)}
            </div>
          ) : (
            <div style={{ fontSize: 12, color: '#9ca3af', fontStyle: 'italic' }}>No replies yet.</div>
          )}

          <div style={{ fontSize: 11, color: '#9ca3af', marginTop: 12 }}>
            updated {new Date(b.updated_at).toLocaleString()}
          </div>
        </div>
      )}
    </div>
  );
}

export default function BugDashboard() {
  const { user } = useSelector(state => state.auth);
  const isAdmin = user?.role === 'SYSTEM_ADMIN' || user?.isSuperuser;

  const [bugs, setBugs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [expanded, setExpanded] = useState(new Set());

  useEffect(() => {
    if (!isAdmin) return;
    setLoading(true);
    // Always fetch ALL so the metric tiles up top reflect the full picture
    // regardless of the in-page status filter. statusFilter is applied
    // client-side in `filtered` below.
    api.get('/api/bug-tracker/all/', { params: { status: 'ALL' } })
      .then(r => { setBugs(r.data?.bugs || []); setError(''); })
      .catch(e => setError(e?.response?.data?.error || 'Failed to load bugs.'))
      .finally(() => setLoading(false));
  }, [isAdmin]);

  // app-journal: metric tiles need the full set, so filtering moved here.
  // OPEN = any unresolved status (i.e. not FIXED and not WONTFIX).
  const OPEN_STATUSES = ['NEW', 'AWAITING_CLAUDE_REVIEW', 'AWAITING_USER_REPLY', 'TRIAGED', 'REGRESSION'];
  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    let out = bugs;
    if (statusFilter === 'OPEN') {
      out = out.filter(b => OPEN_STATUSES.includes(b.status));
    } else if (statusFilter !== 'ALL') {
      out = out.filter(b => b.status === statusFilter);
    }
    if (!q) return out;
    return out.filter(b => {
      const hay = [
        b.id, b.body, b.reporter, b.reporter_name, b.page_url,
        b.env_label, b.status, b.screenshot_note,
        ...(b.messages || []).map(m => m.body),
      ].filter(Boolean).join(' ').toLowerCase();
      return hay.includes(q);
    });
  }, [bugs, searchQuery, statusFilter]);

  // Live metrics derived from the full bug set. Reported = total filed,
  // Complete = FIXED, Remaining = unresolved (not FIXED, not WONTFIX),
  // Awaiting User = subset of Remaining where the bot is blocked on a
  // reporter reply (status === AWAITING_USER_REPLY). Lets you see at a glance
  // how many threads are stuck on someone outside the build loop.
  const metrics = useMemo(() => {
    const reported = bugs.length;
    const complete = bugs.filter(b => b.status === 'FIXED').length;
    const wontfix = bugs.filter(b => b.status === 'WONTFIX').length;
    const remaining = bugs.filter(b => OPEN_STATUSES.includes(b.status)).length;
    const awaitingUser = bugs.filter(b => b.status === 'AWAITING_USER_REPLY').length;
    return { reported, complete, wontfix, remaining, awaitingUser };
  }, [bugs]);

  const toggleAll = () => {
    if (expanded.size === filtered.length) setExpanded(new Set());
    else setExpanded(new Set(filtered.map(b => b.id)));
  };

  const toggleOne = (id) => {
    const next = new Set(expanded);
    if (next.has(id)) next.delete(id); else next.add(id);
    setExpanded(next);
  };

  if (!isAdmin) return <Navigate to="/" replace />;

  return (
    <Layout>
      <div style={{ padding: '20px 24px', maxWidth: 1100 }}>
        {/* Live metric tiles — Reported / Complete / Remaining counts across
            the full bug set, independent of the in-page filter. */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 12, marginBottom: 16 }}>
          <MetricTile label="Reported" value={metrics.reported} tone="neutral" />
          <MetricTile label="Complete" value={metrics.complete} tone="green" />
          <MetricTile label="Remaining" value={metrics.remaining} tone={metrics.remaining > 0 ? "amber" : "muted"} />
          <MetricTile label="Awaiting user reply" value={metrics.awaitingUser} tone={metrics.awaitingUser > 0 ? "pink" : "muted"} />
          <MetricTile label="Won't fix" value={metrics.wontfix} tone="muted" />
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', marginBottom: 16, flexWrap: 'wrap', gap: 10 }}>
          <div>
            <h1 style={{ margin: 0, fontSize: 22, fontFamily: "'Fraunces', serif", fontWeight: 400, color: 'var(--text-primary)' }}>
              Bug Tracker Dashboard
            </h1>
            <p style={{ margin: '4px 0 0', fontSize: 13, color: '#6b7280' }}>
              All bug reports across the platform, read-only. {filtered.length} of {bugs.length} shown.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <input
              type="search"
              placeholder="Search bug body, replies, reporter, URL…"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              style={{ padding: '7px 12px', fontSize: 13, border: '1px solid #d1d5db', borderRadius: 6, minWidth: 280, outline: 'none' }}
            />
            <select value={statusFilter} onChange={e => setStatusFilter(e.target.value)}
                    style={{ padding: '7px 10px', fontSize: 13, border: '1px solid #d1d5db', borderRadius: 6 }}>
              <option value="ALL">All statuses</option>
              <option value="OPEN">Open (any unresolved)</option>
              <option value="NEW">New</option>
              <option value="AWAITING_CLAUDE_REVIEW">Awaiting Claude review</option>
              <option value="AWAITING_USER_REPLY">Awaiting user reply</option>
              <option value="TRIAGED">Triaged</option>
              <option value="FIXED">Fixed</option>
              <option value="REGRESSION">Regression</option>
              <option value="WONTFIX">Won't fix</option>
            </select>
            <button onClick={toggleAll}
                    style={{ padding: '7px 12px', fontSize: 12, border: '1px solid #d1d5db', borderRadius: 6, background: '#fff', cursor: 'pointer' }}>
              {expanded.size === filtered.length && filtered.length > 0 ? 'Collapse all' : 'Expand all'}
            </button>
          </div>
        </div>

        {error && (
          <div style={{ background: '#fee2e2', border: '1px solid #fca5a5', color: '#991b1b', padding: 12, borderRadius: 6, fontSize: 13, marginBottom: 14 }}>
            {error}
          </div>
        )}

        {loading ? (
          <div style={{ padding: 60, textAlign: 'center', color: '#9ca3af', fontSize: 13 }}>Loading bugs…</div>
        ) : filtered.length === 0 ? (
          <div style={{ padding: 60, textAlign: 'center', color: '#9ca3af', fontSize: 13 }}>
            No bugs match. {searchQuery && 'Clear the search to see all.'}
          </div>
        ) : (
          filtered.map(b => (
            <BugCard key={b.id} b={b} expanded={expanded.has(b.id)} onToggle={() => toggleOne(b.id)} />
          ))
        )}
      </div>
    </Layout>
  );
}

// app-journal: small tile used in the dashboard metrics header row.
function MetricTile({ label, value, tone }) {
  const palette = {
    neutral: { bg: '#fff',    border: '#e5e7eb', fg: '#111827' },
    green:   { bg: '#dcfce7', border: '#86efac', fg: '#166534' },
    amber:   { bg: '#fef3c7', border: '#fcd34d', fg: '#92400e' },
    muted:   { bg: '#f3f4f6', border: '#d1d5db', fg: '#6b7280' },
    // Matches the AWAITING_USER_REPLY status pill so the metric tile and the
    // per-bug pill read as the same color story.
    pink:    { bg: '#fce7f3', border: '#f9a8d4', fg: '#9f1239' },
  }[tone] || { bg: '#fff', border: '#e5e7eb', fg: '#111827' };
  return (
    <div style={{
      padding: '14px 16px', background: palette.bg,
      border: `1px solid ${palette.border}`, borderRadius: 10,
    }}>
      <div style={{
        fontSize: 10, fontWeight: 600, textTransform: 'uppercase',
        letterSpacing: '.06em', color: palette.fg, opacity: 0.75, marginBottom: 6,
      }}>{label}</div>
      <div style={{ fontSize: 26, fontWeight: 700, color: palette.fg, lineHeight: 1 }}>
        {value}
      </div>
    </div>
  );
}
