import { useState, useEffect, useCallback, useRef } from 'react';
import { useSelector } from 'react-redux';
import { useLocation } from 'react-router-dom';
import api from '../api/client';

const LADYBUG = (
  <svg width="30" height="30" viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <line x1="14" y1="28" x2="5" y2="22" stroke="#000" strokeWidth="2" strokeLinecap="round" />
    <line x1="12" y1="38" x2="3" y2="38" stroke="#000" strokeWidth="2" strokeLinecap="round" />
    <line x1="15" y1="48" x2="5" y2="53" stroke="#000" strokeWidth="2" strokeLinecap="round" />
    <line x1="50" y1="28" x2="59" y2="22" stroke="#000" strokeWidth="2" strokeLinecap="round" />
    <line x1="52" y1="38" x2="61" y2="38" stroke="#000" strokeWidth="2" strokeLinecap="round" />
    <line x1="49" y1="48" x2="59" y2="53" stroke="#000" strokeWidth="2" strokeLinecap="round" />
    <ellipse cx="32" cy="36" rx="22" ry="20" fill="#4fa39a" stroke="#0f3a37" strokeWidth="1.5" />
    <line x1="32" y1="18" x2="32" y2="54" stroke="#000" strokeWidth="2" />
    <circle cx="22" cy="28" r="3" fill="#000" />
    <circle cx="42" cy="28" r="3" fill="#000" />
    <circle cx="20" cy="40" r="3" fill="#000" />
    <circle cx="44" cy="40" r="3" fill="#000" />
    <circle cx="26" cy="48" r="2.5" fill="#000" />
    <circle cx="38" cy="48" r="2.5" fill="#000" />
    <ellipse cx="32" cy="18" rx="10" ry="7" fill="#000" />
    <circle cx="29" cy="17" r="1.4" fill="#fff" />
    <circle cx="35" cy="17" r="1.4" fill="#fff" />
    <line x1="28" y1="12" x2="22" y2="6" stroke="#000" strokeWidth="2" strokeLinecap="round" />
    <line x1="36" y1="12" x2="42" y2="6" stroke="#000" strokeWidth="2" strokeLinecap="round" />
    <circle cx="22" cy="6" r="2" fill="#000" />
    <circle cx="42" cy="6" r="2" fill="#000" />
  </svg>
);

const styles = {
  fab: {
    position: 'fixed',
    bottom: 20,
    right: 20,
    zIndex: 9999,
    width: 52,
    height: 52,
    borderRadius: '50%',
    border: 0,
    padding: 0,
    cursor: 'pointer',
    background: 'rgba(255,255,255,0.96)',
    boxShadow: '0 4px 16px rgba(0,0,0,0.18), 0 0 0 1px rgba(0,0,0,0.05)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    transition: 'transform 0.15s',
  },
  fabBadge: {
    position: 'absolute',
    top: -4,
    right: -4,
    background: '#dc2626',
    color: '#fff',
    fontSize: 11,
    fontWeight: 700,
    minWidth: 18,
    height: 18,
    borderRadius: 9,
    padding: '0 5px',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    boxShadow: '0 2px 4px rgba(0,0,0,0.2)',
    border: '2px solid #fff',
  },
  envBadge: {
    position: 'absolute',
    bottom: -6,
    right: -2,
    background: '#1f2937',
    color: '#fff',
    fontSize: 9,
    fontWeight: 700,
    padding: '1px 5px',
    borderRadius: 4,
    letterSpacing: 0.5,
    boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
  },
  backdrop: {
    position: 'fixed',
    inset: 0,
    background: 'rgba(0,0,0,0.45)',
    zIndex: 9998,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  },
  panel: {
    background: '#fff',
    borderRadius: 12,
    width: 'min(560px, 94vw)',
    maxHeight: '88vh',
    overflow: 'hidden',
    boxShadow: '0 12px 32px rgba(0,0,0,0.2)',
    fontFamily: "'Instrument Sans', sans-serif",
    display: 'flex',
    flexDirection: 'column',
  },
  panelHeader: {
    padding: '16px 20px 0',
    borderBottom: '1px solid #e5e7eb',
  },
  tabs: {
    display: 'flex',
    gap: 4,
    marginTop: 12,
  },
  tab: {
    border: 0,
    background: 'transparent',
    padding: '8px 14px',
    fontSize: 13,
    fontWeight: 500,
    color: '#6b7280',
    cursor: 'pointer',
    borderBottom: '2px solid transparent',
    marginBottom: -1,
    fontFamily: 'inherit',
  },
  tabActive: {
    color: '#1f2937',
    borderBottom: '2px solid #0d6efd',
    fontWeight: 600,
  },
  closeX: {
    position: 'absolute',
    top: 12,
    right: 12,
    background: 'transparent',
    border: 0,
    fontSize: 20,
    color: '#9ca3af',
    cursor: 'pointer',
    padding: 4,
    lineHeight: 1,
  },
  body: {
    padding: 20,
    overflow: 'auto',
    flex: 1,
  },
  title: {
    fontFamily: "'Fraunces', serif",
    fontSize: 18,
    margin: 0,
    color: '#111827',
    fontWeight: 500,
  },
  subtitle: {
    fontSize: 12,
    color: '#6b7280',
    margin: '4px 0 0',
  },
  label: {
    display: 'block',
    fontSize: 12,
    fontWeight: 500,
    color: '#6b7280',
    marginBottom: 4,
  },
  textarea: {
    width: '100%',
    minHeight: 100,
    padding: '10px 12px',
    fontSize: 13,
    border: '1px solid #e5e7eb',
    borderRadius: 6,
    fontFamily: 'inherit',
    resize: 'vertical',
    outline: 'none',
    marginBottom: 12,
  },
  meta: {
    fontSize: 11,
    color: '#9ca3af',
    fontFamily: 'monospace',
    background: '#f9fafb',
    padding: '6px 10px',
    borderRadius: 4,
    marginBottom: 12,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  screenshotBox: {
    border: '1px dashed #d1d5db',
    borderRadius: 6,
    padding: 10,
    marginBottom: 12,
    fontSize: 12,
    color: '#6b7280',
    display: 'flex',
    alignItems: 'center',
    gap: 10,
    flexWrap: 'wrap',
  },
  screenshotThumb: {
    maxWidth: 100,
    maxHeight: 80,
    border: '1px solid #e5e7eb',
    borderRadius: 4,
  },
  btnPrimary: {
    background: '#0d6efd',
    color: '#fff',
    border: 0,
    padding: '9px 18px',
    borderRadius: 6,
    fontSize: 13,
    fontWeight: 600,
    cursor: 'pointer',
    fontFamily: 'inherit',
  },
  btnGhost: {
    background: '#f3f4f6',
    color: '#374151',
    border: 0,
    padding: '9px 14px',
    borderRadius: 6,
    fontSize: 13,
    cursor: 'pointer',
    fontFamily: 'inherit',
  },
  actions: {
    display: 'flex',
    justifyContent: 'flex-end',
    gap: 8,
    marginTop: 4,
  },
  ok: {
    background: '#dcfce7',
    border: '1px solid #86efac',
    color: '#166534',
    padding: '10px 14px',
    borderRadius: 6,
    fontSize: 13,
    marginBottom: 12,
  },
  err: {
    background: '#fee2e2',
    border: '1px solid #fca5a5',
    color: '#991b1b',
    padding: '10px 14px',
    borderRadius: 6,
    fontSize: 13,
    marginBottom: 12,
  },
  reportItem: {
    padding: '12px 14px',
    border: '1px solid #e5e7eb',
    borderRadius: 6,
    marginBottom: 8,
    cursor: 'pointer',
    background: '#fff',
    transition: 'background 0.1s',
  },
  reportItemHover: {
    background: '#f9fafb',
  },
  statusPill: {
    display: 'inline-block',
    fontSize: 10,
    fontWeight: 700,
    padding: '2px 8px',
    borderRadius: 10,
    letterSpacing: 0.4,
    marginRight: 6,
    textTransform: 'uppercase',
  },
  threadMsg: {
    padding: '10px 12px',
    borderRadius: 8,
    marginBottom: 8,
    fontSize: 13,
    lineHeight: 1.5,
    whiteSpace: 'pre-wrap',
  },
  msgClaude: {
    background: '#eff6ff',
    border: '1px solid #bfdbfe',
    color: '#1e3a8a',
  },
  msgUser: {
    background: '#f9fafb',
    border: '1px solid #e5e7eb',
    color: '#111827',
    marginLeft: 30,
  },
  msgMeta: {
    fontSize: 11,
    color: '#6b7280',
    marginBottom: 4,
    fontWeight: 600,
  },
  spinner: {
    fontSize: 12,
    color: '#6b7280',
    fontStyle: 'italic',
  },
};

const STATUS_STYLES = {
  NEW: { bg: '#fef3c7', fg: '#92400e' },
  AWAITING_CLAUDE_REVIEW: { bg: '#dbeafe', fg: '#1e40af' },
  AWAITING_USER_REPLY: { bg: '#fce7f3', fg: '#9f1239' },
  TRIAGED: { bg: '#f3e8ff', fg: '#6b21a8' },
  FIXED: { bg: '#dcfce7', fg: '#166534' },
  REGRESSION: { bg: '#fee2e2', fg: '#991b1b' },
  WONTFIX: { bg: '#e5e7eb', fg: '#374151' },
};


export default function BugCatcher() {
  const { isAuthenticated, user } = useSelector(state => state.auth);
  const location = useLocation();
  const enabled = isAuthenticated && user?.bugTrackerEnabled === true;
  const envLabel = (user?.envLabel || '').toUpperCase();

  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState('new');                // 'new' | 'list' | 'thread'
  const [threadBug, setThreadBug] = useState(null);     // bug shown in thread view

  // New-report form state
  const [issueDescription, setIssueDescription] = useState('');
  const [expectedBehavior, setExpectedBehavior] = useState('');
  const [screenshotDataUrl, setScreenshotDataUrl] = useState('');
  const [capturingShot, setCapturingShot] = useState(false);

  // Reports list state
  const [reports, setReports] = useState([]);
  const [unreadTotal, setUnreadTotal] = useState(0);

  // Thread state
  const [threadData, setThreadData] = useState(null);
  const [replyBody, setReplyBody] = useState('');

  // Shared UI state
  const [submitting, setSubmitting] = useState(false);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingThread, setLoadingThread] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  const overlayRef = useRef(null);

  // Periodically refresh unread count when widget is closed.
  const refreshUnread = useCallback(async () => {
    if (!enabled) return;
    try {
      const r = await api.get('/api/bug-tracker/my/');
      setReports(r.data?.reports || []);
      setUnreadTotal(r.data?.unread_replies || 0);
    } catch (_) { /* silent */ }
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    refreshUnread();
    const t = setInterval(refreshUnread, 60_000);
    return () => clearInterval(t);
  }, [enabled, refreshUnread]);

  // When opening, refresh the list and pick the most useful default tab.
  useEffect(() => {
    if (open) {
      refreshUnread().then(() => {});
      setError('');
      setSuccess('');
      // If there are unread Claude replies, jump to the list so they're seen first.
      // Otherwise default to "new report".
      setTab(unreadTotal > 0 ? 'list' : (tab === 'thread' ? 'thread' : 'new'));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!enabled) return null;

  // ──────────── Screenshot capture ────────────
  const takeScreenshot = async () => {
    setError('');
    setCapturingShot(true);
    const wasOpen = open;
    try {
      setOpen(false);
      await new Promise(r => setTimeout(r, 120));
      const html2canvas = (await import('html2canvas')).default;
      const canvas = await html2canvas(document.body, {
        scale: 0.5,
        logging: false,
        useCORS: true,
        backgroundColor: '#ffffff',
        ignoreElements: (el) => el?.dataset?.bugCatcher === 'overlay',
      });
      const dataUrl = canvas.toDataURL('image/png', 0.7);
      setScreenshotDataUrl(dataUrl);
    } catch (e) {
      setError('Screenshot capture failed: ' + (e?.message || 'unknown'));
    } finally {
      setCapturingShot(false);
      setOpen(wasOpen);
    }
  };

  // ──────────── Submit new report ────────────
  const submitNew = async () => {
    setError('');
    setSuccess('');
    const issue = issueDescription.trim();
    const expected = expectedBehavior.trim();
    if (!issue) {
      setError('Please describe the issue you are reporting.');
      return;
    }
    if (!expected) {
      setError('Please describe what would happen ideally if it was working properly.');
      return;
    }
    // Combine the two answers into a single structured body. Server-side
    // and Claude-side tooling reads `body` as the canonical report text;
    // this format keeps both halves clearly delimited.
    const combined = `Issue:\n${issue}\n\nExpected behavior:\n${expected}`;
    setSubmitting(true);
    try {
      const created = await api.post('/api/bug-tracker/report/', {
        body: combined,
        page_url: window.location.href,
        env_label: envLabel,
        user_agent: navigator.userAgent || '',
      });
      const newId = created.data?.id;
      if (newId && screenshotDataUrl) {
        try {
          await api.post(`/api/bug-tracker/${newId}/screenshot/`, {
            screenshot_data_url: screenshotDataUrl,
          });
        } catch (e) {
          // Non-fatal — report is filed even if screenshot fails.
        }
      }
      setSuccess('Report filed. Thanks — Claude will look at it on the next session check.');
      setIssueDescription('');
      setExpectedBehavior('');
      setScreenshotDataUrl('');
      refreshUnread();
    } catch (err) {
      const msg = err?.response?.data?.error || err?.response?.data?.detail
        || 'Could not submit. Try again in a moment.';
      setError(msg);
    } finally {
      setSubmitting(false);
    }
  };

  // ──────────── Open thread ────────────
  const openThread = async (bugId) => {
    setLoadingThread(true);
    setError('');
    setTab('thread');
    try {
      const r = await api.get(`/api/bug-tracker/${bugId}/thread/`);
      setThreadData(r.data);
      setThreadBug(bugId);
      // Refresh unread; opening the thread server-side-marked Claude messages as seen.
      refreshUnread();
    } catch (e) {
      setError('Failed to load thread.');
    } finally {
      setLoadingThread(false);
    }
  };

  // ──────────── Reply on thread ────────────
  const submitReply = async () => {
    setError('');
    const trimmed = replyBody.trim();
    if (!trimmed) return;
    setSubmitting(true);
    try {
      await api.post(`/api/bug-tracker/${threadBug}/reply/`, { body: trimmed });
      setReplyBody('');
      // Re-fetch thread to show new message.
      const r = await api.get(`/api/bug-tracker/${threadBug}/thread/`);
      setThreadData(r.data);
      refreshUnread();
    } catch (err) {
      setError(err?.response?.data?.error || 'Could not send reply.');
    } finally {
      setSubmitting(false);
    }
  };

  const close = () => {
    setOpen(false);
  };

  // ──────────── Render helpers ────────────
  const StatusPill = ({ status }) => {
    const c = STATUS_STYLES[status] || { bg: '#e5e7eb', fg: '#374151' };
    return <span style={{ ...styles.statusPill, background: c.bg, color: c.fg }}>{(status || '').replace(/_/g, ' ')}</span>;
  };

  return (
    <div data-bug-catcher="overlay" ref={overlayRef}>
      <button
        type="button"
        style={styles.fab}
        onClick={() => setOpen(true)}
        title={`Report a bug (${envLabel || 'env'})`}
      >
        {LADYBUG}
        {unreadTotal > 0 && (
          <span style={styles.fabBadge}>{unreadTotal > 99 ? '99+' : unreadTotal}</span>
        )}
        {envLabel && envLabel !== 'PROD' && (
          <span style={styles.envBadge}>{envLabel}</span>
        )}
      </button>

      {open && (
        <div style={styles.backdrop} onClick={close}>
          <div style={{ ...styles.panel, position: 'relative' }} onClick={e => e.stopPropagation()}>
            <button type="button" style={styles.closeX} onClick={close} aria-label="close">&times;</button>

            <div style={styles.panelHeader}>
              <h2 style={styles.title}>Bug Tracker</h2>
              <p style={styles.subtitle}>
                File new bugs or check Claude's replies on previous reports.
                {envLabel ? ` Environment: ${envLabel}.` : ''}
              </p>
              <div style={styles.tabs}>
                <button type="button" style={{ ...styles.tab, ...(tab === 'new' ? styles.tabActive : {}) }}
                        onClick={() => setTab('new')}>New Report</button>
                <button type="button" style={{ ...styles.tab, ...(tab === 'list' ? styles.tabActive : {}) }}
                        onClick={() => { setTab('list'); refreshUnread(); }}>
                  My Reports{unreadTotal > 0 ? ` (${unreadTotal})` : ''}
                </button>
                {tab === 'thread' && (
                  <button type="button" style={{ ...styles.tab, ...styles.tabActive }}>
                    Bug #{threadBug}
                  </button>
                )}
              </div>
            </div>

            <div style={styles.body}>
              {error && <div style={styles.err}>{error}</div>}
              {success && <div style={styles.ok}>{success}</div>}

              {/* New Report */}
              {tab === 'new' && (
                <>
                  <label style={styles.label}>What is the issue you are reporting?</label>
                  <textarea
                    style={styles.textarea}
                    value={issueDescription}
                    onChange={e => setIssueDescription(e.target.value)}
                    placeholder="Describe what went wrong, what you clicked, what error or unexpected behavior you saw."
                  />
                  <label style={{ ...styles.label, marginTop: 4 }}>What would happen ideally if it was working properly?</label>
                  <textarea
                    style={styles.textarea}
                    value={expectedBehavior}
                    onChange={e => setExpectedBehavior(e.target.value)}
                    placeholder="Describe the expected behavior — what should happen instead, or what outcome you wanted."
                  />
                  <div style={styles.meta}>{envLabel ? `[${envLabel}] ` : ''}{location.pathname}{location.search}</div>

                  <div style={styles.screenshotBox}>
                    {screenshotDataUrl ? (
                      <>
                        <img src={screenshotDataUrl} alt="screenshot preview" style={styles.screenshotThumb} />
                        <span>Screenshot attached.</span>
                        <button type="button" style={styles.btnGhost} onClick={() => setScreenshotDataUrl('')}>
                          Remove
                        </button>
                      </>
                    ) : (
                      <>
                        <span>No screenshot attached.</span>
                        <button type="button" style={styles.btnGhost}
                                disabled={capturingShot}
                                onClick={takeScreenshot}>
                          {capturingShot ? 'Capturing…' : 'Take Screenshot'}
                        </button>
                      </>
                    )}
                  </div>

                  <div style={styles.actions}>
                    <button type="button" style={styles.btnGhost} onClick={close}>Close</button>
                    <button type="button"
                            style={{ ...styles.btnPrimary, opacity: submitting ? 0.6 : 1 }}
                            disabled={submitting}
                            onClick={submitNew}>
                      {submitting ? 'Submitting…' : 'Submit'}
                    </button>
                  </div>
                </>
              )}

              {/* My Reports list */}
              {tab === 'list' && (
                <>
                  {loadingList ? (
                    <p style={styles.spinner}>Loading…</p>
                  ) : reports.length === 0 ? (
                    <p style={{ fontSize: 13, color: '#6b7280' }}>No bug reports yet.</p>
                  ) : (
                    reports.map(r => (
                      <div key={r.id} style={styles.reportItem}
                           onClick={() => openThread(r.id)}>
                        <div>
                          <StatusPill status={r.status} />
                          {r.unread_count > 0 && (
                            <span style={{ ...styles.fabBadge, position: 'static', display: 'inline-flex', marginLeft: 4 }}>
                              {r.unread_count}
                            </span>
                          )}
                          <span style={{ fontSize: 11, color: '#9ca3af', marginLeft: 6 }}>
                            #{r.id} · {new Date(r.created_at).toLocaleString()}
                          </span>
                        </div>
                        <div style={{ fontSize: 13, color: '#111827', marginTop: 4 }}>
                          {r.body_preview}
                        </div>
                      </div>
                    ))
                  )}
                </>
              )}

              {/* Thread view */}
              {tab === 'thread' && (
                <>
                  {loadingThread || !threadData ? (
                    <p style={styles.spinner}>Loading thread…</p>
                  ) : (
                    <>
                      <button type="button" style={{ ...styles.btnGhost, marginBottom: 12 }}
                              onClick={() => { setTab('list'); setThreadData(null); }}>
                        ← Back to My Reports
                      </button>
                      <div style={{ marginBottom: 4 }}><StatusPill status={threadData.status} /></div>
                      <div style={styles.meta}>{threadData.env_label ? `[${threadData.env_label}] ` : ''}{threadData.page_url || '(no url)'}</div>
                      <div style={{ ...styles.threadMsg, ...styles.msgUser, marginLeft: 0 }}>
                        <div style={styles.msgMeta}>You · {new Date(threadData.created_at).toLocaleString()}</div>
                        {threadData.body}
                      </div>
                      {threadData.screenshot_data_url && (
                        <div style={{ marginBottom: 10 }}>
                          <a href={threadData.screenshot_data_url} target="_blank" rel="noopener">
                            <img src={threadData.screenshot_data_url} alt="screenshot"
                                 style={{ maxWidth: '100%', border: '1px solid #e5e7eb', borderRadius: 6 }} />
                          </a>
                        </div>
                      )}
                      {(threadData.messages || []).map(m => (
                        <div key={m.id}
                             style={{
                               ...styles.threadMsg,
                               ...(m.author_role === 'CLAUDE' ? styles.msgClaude
                                   : m.author_role === 'REVIEWER' ? styles.msgClaude
                                   : styles.msgUser),
                             }}>
                          <div style={styles.msgMeta}>
                            {m.author_role === 'CLAUDE' ? 'Claude' : m.author_role === 'REVIEWER' ? 'Reviewer' : 'You'}
                            {' · '}{new Date(m.created_at).toLocaleString()}
                          </div>
                          {m.body}
                        </div>
                      ))}

                      <label style={{ ...styles.label, marginTop: 10 }}>Reply</label>
                      <textarea style={{ ...styles.textarea, minHeight: 70 }}
                                value={replyBody}
                                onChange={e => setReplyBody(e.target.value)}
                                placeholder="Reply to Claude…" />
                      <div style={styles.actions}>
                        <button type="button" style={styles.btnPrimary}
                                disabled={submitting || !replyBody.trim()}
                                onClick={submitReply}>
                          {submitting ? 'Sending…' : 'Send Reply'}
                        </button>
                      </div>
                    </>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
