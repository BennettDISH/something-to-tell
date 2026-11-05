import { useState, useEffect, useRef } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { getGroup, updateGroup, getGroupSecrets, addSecret, submitSecret, unsubmitSecret, triggerCompare, getCompareRun, deleteSecret, deleteGroup, leaveGroup } from '../services/api';
import { FAILED_SUMMARY, QUOTA_SUMMARY } from '../../services/summaries.js';

// A pair the AI couldn't judge. Members get no confidence number or reasoning, only the fixed
// summary, and a failed pair's is one of these two sentences.
const failedPair = (c) => !c.matched && [FAILED_SUMMARY, QUOTA_SUMMARY].includes(c.user_summary);

// A comparison run goes on on the server after RUN COMPARISON answers; the page asks how it's
// doing this often, and gives up after this many failed asks in a row.
const RUN_POLL_MS = 2000;
const RUN_POLL_MISSES = 5;
const STOPPED_PARTWAY = 'The comparison stopped partway through. What it found so far is saved; run it again for the rest.';

function runMessage(run) {
  let msg = `Compared ${run.compared} secrets.`;
  msg += run.matches.length > 0 ? ` ${run.matches.length} match found!` : ' No matches found.';
  if (run.errors) msg += ` (${run.errors} AI failures logged)`;
  return msg;
}

const PURPOSES = [
  { value: 'fun', label: 'Fun & Games', icon: '\u{1F389}', description: 'Lighthearted, silly, embarrassing confessions — keep it playful' },
  { value: 'heart', label: 'Heart-to-Heart', icon: '\u{1F497}', description: 'Feelings, relationships, crushes, love — the emotional stuff' },
  { value: 'weight', label: 'Weight Off Your Chest', icon: '\u{1F32C}\u{FE0F}', description: 'Deep confessions, guilt, regrets — things you need to let go of' },
  { value: 'dreams', label: 'Dreams & Ambitions', icon: '\u{2728}', description: 'Goals, aspirations, bucket list items — what you hope for' },
  { value: 'fears', label: 'Fears & Vulnerabilities', icon: '\u{1F30A}', description: 'Insecurities, anxieties, things that keep you up at night' },
  { value: 'custom', label: 'Custom', icon: '\u{1F527}', description: 'Define your own context for this room' },
];

const STRATEGIES = [
  { value: 'topic', label: 'Same Topic', description: 'Secrets are about the same subject, even if worded differently' },
  { value: 'feeling', label: 'Same Feeling', description: 'Both express the same core emotion — love, guilt, excitement, shame' },
  { value: 'weight', label: 'Same Weight', description: 'Both carry a similar level of seriousness or gravity' },
  { value: 'vibe', label: 'Same Vibe', description: 'Loose, intuitive reveal based on overall energy and tone' },
  { value: 'exact', label: 'Near-Identical', description: 'Only reveal when secrets are about the exact same specific thing' },
  { value: 'custom', label: 'Custom Logic', description: 'Write your own rules for when secrets get revealed' },
];

const STRICTNESS_LABELS = ['', 'Very Loose', 'Loose', 'Balanced', 'Strict', 'Very Strict'];

function RulesModal({ roomConfig, onSave, onClose }) {
  const [purpose, setPurpose] = useState(roomConfig?.purpose || 'fun');
  const [customPurpose, setCustomPurpose] = useState(roomConfig?.custom_purpose || '');
  const [strategy, setStrategy] = useState(roomConfig?.strategy || 'topic');
  const [customStrategy, setCustomStrategy] = useState(roomConfig?.custom_strategy || '');
  const [strictness, setStrictness] = useState(roomConfig?.strictness || 3);
  const [deniability, setDeniability] = useState(roomConfig?.deniability ?? 0);
  const [additionalGuidance, setAdditionalGuidance] = useState(roomConfig?.additional_guidance || '');
  const [activeTab, setActiveTab] = useState('context');
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    setSaving(true);
    await onSave({
      purpose,
      custom_purpose: purpose === 'custom' ? customPurpose : '',
      strategy,
      custom_strategy: strategy === 'custom' ? customStrategy : '',
      strictness,
      deniability,
      additional_guidance: additionalGuidance,
    });
    setSaving(false);
  };

  const getPersonaSummary = () => {
    const p = PURPOSES.find(x => x.value === purpose)?.label || 'Custom';
    const s = STRATEGIES.find(x => x.value === strategy)?.label || 'Custom Logic';
    const strict = STRICTNESS_LABELS[strictness];
    
    return (
      <div className="persona-preview">
        <div className="persona-preview__header">AI JUDGE PERSONALITY</div>
        <div className="persona-preview__content">
          <div className="persona-preview__pill"><span>Context:</span> {p}</div>
          <div className="persona-preview__pill"><span>Logic:</span> {s}</div>
          <div className="persona-preview__pill"><span>Tone:</span> {strict}</div>
          {deniability > 0 && <div className="persona-preview__pill persona-preview__pill--privacy"><span>Privacy:</span> {deniability} Decoys</div>}
        </div>
      </div>
    );
  };

  return (
    <div className="modal-overlay" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal-content modal-content--wide">
        <div className="modal-header">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
            <div>
              <h2>Room Intelligence Rules</h2>
              <p>Configure how the AI evaluates and matches secrets in this room.</p>
            </div>
            <button className="btn-close" onClick={onClose}>&times;</button>
          </div>
        </div>

        <div className="modal-body--tabs">
          <div className="modal-tabs">
            <button 
              className={`modal-tab ${activeTab === 'context' ? 'modal-tab--active' : ''}`}
              onClick={() => setActiveTab('context')}
            >
              <span className="modal-tab__icon">🎯</span>
              <span className="modal-tab__label">Context</span>
            </button>
            <button 
              className={`modal-tab ${activeTab === 'matching' ? 'modal-tab--active' : ''}`}
              onClick={() => setActiveTab('matching')}
            >
              <span className="modal-tab__icon">⚖️</span>
              <span className="modal-tab__label">Matching</span>
            </button>
            <button 
              className={`modal-tab ${activeTab === 'privacy' ? 'modal-tab--active' : ''}`}
              onClick={() => setActiveTab('privacy')}
            >
              <span className="modal-tab__icon">🛡️</span>
              <span className="modal-tab__label">Privacy</span>
            </button>
            <button 
              className={`modal-tab ${activeTab === 'expert' ? 'modal-tab--active' : ''}`}
              onClick={() => setActiveTab('expert')}
            >
              <span className="modal-tab__icon">🧠</span>
              <span className="modal-tab__label">Expert</span>
            </button>
          </div>

          <div className="modal-tab-content">
            {activeTab === 'context' && (
              <div className="animate-in">
                <div className="modal-section__label">What is this room for?</div>
                <div className="modal-section__hint">This helps the AI understand the context and tone of secrets being shared.</div>
                <div className="option-grid">
                  {PURPOSES.map((p) => (
                    <button
                      key={p.value}
                      className={`option-card ${purpose === p.value ? 'option-card--selected' : ''}`}
                      onClick={() => setPurpose(p.value)}
                    >
                      <span className="option-card__icon">{p.icon}</span>
                      <span className="option-card__label">{p.label}</span>
                      <span className="option-card__desc">{p.description}</span>
                    </button>
                  ))}
                </div>
                {purpose === 'custom' && (
                  <textarea
                    className="modal-textarea"
                    value={customPurpose}
                    onChange={(e) => setCustomPurpose(e.target.value)}
                    placeholder="Describe what this room is about and what kind of secrets people will be sharing..."
                    rows={3}
                  />
                )}
              </div>
            )}

            {activeTab === 'matching' && (
              <div className="animate-in">
                <div className="modal-section">
                  <div className="modal-section__label">When should secrets be revealed?</div>
                  <div className="modal-section__hint">What relationship between two secrets should trigger them both being revealed?</div>
                  <div className="option-list">
                    {STRATEGIES.map((s) => (
                      <button
                        key={s.value}
                        className={`option-row ${strategy === s.value ? 'option-row--selected' : ''}`}
                        onClick={() => setStrategy(s.value)}
                      >
                        <div className="option-row__radio">{strategy === s.value ? '●' : '○'}</div>
                        <div>
                          <div className="option-row__label">{s.label}</div>
                          <div className="option-row__desc">{s.description}</div>
                        </div>
                      </button>
                    ))}
                  </div>
                  {strategy === 'custom' && (
                    <textarea
                      className="modal-textarea"
                      value={customStrategy}
                      onChange={(e) => setCustomStrategy(e.target.value)}
                      placeholder="Describe your matching logic... e.g. 'Match if both secrets are something the person wants to tell a specific other person'"
                      rows={3}
                    />
                  )}
                </div>

                <div className="modal-divider" />

                <div className="modal-section">
                  <div className="modal-section__label">Match Sensitivity</div>
                  <div className="modal-section__hint">How generous or strict should the AI be when deciding if two secrets match?</div>
                  <div className="strictness-control">
                    <div className="strictness-labels">
                      <span>Generous</span>
                      <span className="strictness-value">{STRICTNESS_LABELS[strictness]}</span>
                      <span>Strict</span>
                    </div>
                    <input
                      type="range"
                      min="1"
                      max="5"
                      value={strictness}
                      onChange={(e) => setStrictness(+e.target.value)}
                      className="strictness-slider"
                    />
                    <div className="strictness-dots">
                      {[1,2,3,4,5].map(n => (
                        <span key={n} className={`strictness-dot ${strictness === n ? 'strictness-dot--active' : ''}`} />
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {activeTab === 'privacy' && (
              <div className="animate-in">
                <div className="modal-section">
                  <div className="modal-section__label">Plausible Deniability</div>
                  <div className="modal-section__hint">
                    When secrets are revealed, they can be mixed with AI-generated decoys so nobody knows which one is real.
                    This adds a layer of protection for everyone in the room.
                  </div>
                  
                  <div className="deniability-viz">
                    <div className="viz-box viz-box--real">REAL SECRET</div>
                    {Array.from({ length: Math.min(deniability, 4) }).map((_, i) => (
                      <div key={i} className="viz-box viz-box--decoy" style={{ opacity: 1 - (i * 0.2) }}>DECOY</div>
                    ))}
                    {deniability > 4 && <div className="viz-more">+{deniability - 4} more</div>}
                  </div>

                  <div className="strictness-control">
                    <div className="strictness-labels">
                      <span>None</span>
                      <span className="strictness-value">{deniability === 0 ? 'Off — secrets shown directly' : `${deniability} decoy${deniability === 1 ? '' : 's'} per secret`}</span>
                      <span>Maximum</span>
                    </div>
                    <input
                      type="range"
                      min="0"
                      max="10"
                      value={deniability}
                      onChange={(e) => setDeniability(+e.target.value)}
                      className="strictness-slider"
                    />
                  </div>
                  
                  <div className="privacy-warning">
                    {deniability === 0 ? (
                      <p>⚠️ <strong>Direct Reveal:</strong> Secrets will be shown exactly as submitted. High risk of identification.</p>
                    ) : deniability < 3 ? (
                      <p>🛡️ <strong>Light Protection:</strong> Decoys provide a small amount of cover, but patterns might still be visible.</p>
                    ) : (
                      <p>🛡️✨ <strong>Strong Privacy:</strong> With {deniability} decoys, it's very difficult to tell which secret was actually submitted.</p>
                    )}
                  </div>
                </div>
              </div>
            )}

            {activeTab === 'expert' && (
              <div className="animate-in">
                <div className="modal-section">
                  <div className="modal-section__label">Expert AI Instructions</div>
                  <div className="modal-section__hint">Directly guide the AI judge. These instructions are combined with the settings in other tabs.</div>
                  <textarea
                    className="modal-textarea modal-textarea--expert"
                    value={additionalGuidance}
                    onChange={(e) => setAdditionalGuidance(e.target.value)}
                    placeholder="e.g. 'We're all coworkers, so work-related secrets are expected. Be extra careful not to match secrets that are only superficially similar...'"
                    rows={8}
                  />
                  <div className="expert-tips">
                    <div className="expert-tips__title">Pro Tips:</div>
                    <ul>
                      <li>Be specific about what constitutes a "match" for your group.</li>
                      <li>Mention any forbidden topics or sensitivities.</li>
                      <li>Define the desired "voice" for the AI (e.g., formal, witty, cryptic).</li>
                    </ul>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="modal-footer modal-footer--complex">
          {getPersonaSummary()}
          <div className="modal-actions">
            <button className="btn btn--secondary" onClick={onClose}>Cancel</button>
            <button className="btn btn--primary" onClick={handleSave} disabled={saving}>
              {saving ? 'Applying...' : 'Save & Close'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function RuleSummaryDisplay({ roomConfig }) {
  if (!roomConfig || (!roomConfig.purpose && !roomConfig.strategy)) {
    return (
      <div className="rule-summary-empty">
        No rules configured yet
      </div>
    );
  }

  const p = PURPOSES.find(x => x.value === roomConfig.purpose);
  const s = STRATEGIES.find(x => x.value === roomConfig.strategy);

  return (
    <div className="rule-summary-card">
      <div className="rule-summary-item">
        <span className="rule-summary-icon">{p?.icon || '🎯'}</span>
        <div className="rule-summary-text">
          <div className="rule-summary-label">Goal</div>
          <div className="rule-summary-value">{p?.label || 'Custom'}</div>
        </div>
      </div>
      <div className="rule-summary-item">
        <span className="rule-summary-icon">⚖️</span>
        <div className="rule-summary-text">
          <div className="rule-summary-label">Logic</div>
          <div className="rule-summary-value">{s?.label || 'Custom'}</div>
        </div>
      </div>
      <div className="rule-summary-row">
        <span className="badge badge--sealed" style={{ fontSize: '0.65rem' }}>{STRICTNESS_LABELS[roomConfig.strictness || 3]}</span>
        {roomConfig.deniability > 0 && (
          <span className="badge badge--submitted" style={{ fontSize: '0.65rem' }}>{roomConfig.deniability} Decoys</span>
        )}
      </div>
    </div>
  );
}

export default function GroupView() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const [group, setGroup] = useState(null);
  const [secrets, setSecrets] = useState([]);
  const [submittedLimit, setSubmittedLimit] = useState(10);
  const [matches, setMatches] = useState([]);
  const [otherMembers, setOtherMembers] = useState([]);
  const [submittedStats, setSubmittedStats] = useState(null);
  const [comparisons, setComparisons] = useState([]);

  const [newSecret, setNewSecret] = useState('');
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [loading, setLoading] = useState(true);
  const [comparing, setComparing] = useState(false);
  const [runProgress, setRunProgress] = useState(null);
  // Each run the page follows gets a number; a poll for an older one (another room, or a page
  // that has gone) stops instead of going on.
  const following = useRef(0);
  const pollTimer = useRef(null);

  const [showRulesModal, setShowRulesModal] = useState(false);

  const isGroupAdmin = group?.members?.find(
    (m) => m.central_user_id === user.central_user_id && m.role === 'admin'
  );

  const stopFollowing = () => {
    following.current++;
    clearTimeout(pollTimer.current);
  };

  // Ask after the run every few seconds until it ends, then say how it went and reload.
  const followRun = (run) => {
    stopFollowing();
    const mine = following.current;
    setComparing(true);
    setRunProgress(run);
    let misses = 0;
    const tick = async () => {
      let latest;
      try {
        ({ run: latest } = await getCompareRun(id));
        misses = 0;
      } catch (err) {
        if (following.current !== mine) return;
        if (++misses < RUN_POLL_MISSES) { pollTimer.current = setTimeout(tick, RUN_POLL_MS); return; }
        setComparing(false);
        setRunProgress(null);
        setError(err.message);
        return;
      }
      if (following.current !== mine) return;
      if (latest?.status === 'running') {
        setRunProgress(latest);
        pollTimer.current = setTimeout(tick, RUN_POLL_MS);
        return;
      }
      setComparing(false);
      setRunProgress(null);
      // 'failed', or no run at all (the server restarted while it was going): stopped partway.
      if (latest?.status === 'done') setSuccess(runMessage(latest));
      else setError(STOPPED_PARTWAY);
      await load();
    };
    pollTimer.current = setTimeout(tick, RUN_POLL_MS);
  };

  // A run started earlier, or in another tab, is picked up when the room admin opens the room.
  useEffect(() => {
    if (!isGroupAdmin) return undefined;
    let cancelled = false;
    getCompareRun(id)
      .then(({ run }) => { if (!cancelled && run?.status === 'running') followRun(run); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [id, Boolean(isGroupAdmin)]);

  useEffect(() => () => {
    stopFollowing();
    setComparing(false);
    setRunProgress(null);
  }, [id]);

  const handleDeleteGroup = async () => {
    if (!window.confirm('CRITICAL: Are you sure you want to PERMANENTLY delete this vault and all secrets within? This cannot be undone.')) return;
    try {
      await deleteGroup(id);
      navigate('/');
    } catch (err) { setError(err.message); }
  };

  const handleLeaveGroup = async () => {
    if (!window.confirm('Are you sure you want to leave this vault? Any secrets you\'ve contributed will stay behind unless you delete them first.')) return;
    try {
      await leaveGroup(id);
      navigate('/');
    } catch (err) { setError(err.message); }
  };

  // The room admin leaving: the room passes to the member who joined first (the server's rule;
  // members come in join order), or, with nobody else here, the vault is deleted. The
  // confirmation says which, and the server refuses the delete unless this page said so.
  const handleAdminLeave = async () => {
    const next = group.members.find((m) => m.central_user_id !== user.central_user_id);
    const question = next
      ? `Leave this vault? ${next.username} becomes its admin. Any secrets you've contributed will stay behind unless you delete them first.`
      : 'You\'re the only one in this vault, so leaving deletes it, with every secret in it. This cannot be undone. Leave and delete it?';
    if (!window.confirm(question)) return;
    try {
      await leaveGroup(id, { deleteIfLast: !next });
      navigate('/');
    } catch (err) { setError(err.message); }
  };

  const load = async () => {
    try {
      const [groupData, secretsData] = await Promise.all([getGroup(id), getGroupSecrets(id)]);
      setGroup(groupData.group);
      setSecrets(secretsData.secrets);
      if (secretsData.submittedLimit) setSubmittedLimit(secretsData.submittedLimit);
      setMatches(secretsData.matches);
      setOtherMembers(secretsData.otherMembers);
      setSubmittedStats(secretsData.submittedStats);
      setComparisons(secretsData.comparisons || []);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, [id]);

  const handleAdd = async (e) => {
    e.preventDefault();
    if (!newSecret.trim()) return;
    setError(''); setSuccess('');
    try {
      await addSecret(id, newSecret.trim());
      setNewSecret('');
      setSuccess('Secret sealed. Submit it when you\'re ready.');
      await load();
    } catch (err) { setError(err.message); }
  };

  const handleSubmit = async (secretId) => {
    setError(''); setSuccess('');
    try {
      await submitSecret(secretId);
      setSuccess('Secret submitted.');
      await load();
    } catch (err) { setError(err.message); }
  };

  const handleUnsubmit = async (secretId) => {
    setError(''); setSuccess('');
    try {
      await unsubmitSecret(secretId);
      await load();
    } catch (err) { setError(err.message); }
  };

  const handleDelete = async (secretId) => {
    setError(''); setSuccess('');
    try {
      await deleteSecret(secretId);
      await load();
    } catch (err) { setError(err.message); }
  };

  const handleCompare = async () => {
    setComparing(true);
    setError(''); setSuccess('');
    try {
      const { run } = await triggerCompare(id);
      followRun(run);
    } catch (err) {
      setError(err.message);
      setComparing(false);
    }
  };

  const handleSaveRules = async (roomConfig) => {
    setError('');
    try {
      await updateGroup(id, { room_config: roomConfig });
      setShowRulesModal(false);
      setSuccess('Intelligence rules updated.');
      await load();
    } catch (err) { setError(err.message); }
  };

  const copyCode = () => {
    navigator.clipboard.writeText(group.join_code);
    setSuccess('Join code copied to clipboard');
  };

  if (loading) return <div className="loading">Loading...</div>;
  if (!group) return <div className="page"><div className="alert alert--error">Group not found</div></div>;

  const submittedCount = secrets.filter((s) => s.status === 'submitted').length;
  const atSubmitLimit = submittedCount >= submittedLimit;

  return (
    <div className="container">      {showRulesModal && (
        <RulesModal
          roomConfig={group.room_config || {}}
          onSave={handleSaveRules}
          onClose={() => setShowRulesModal(false)}
        />
      )}

      <div className="layout-grid">
        {/* SIDEBAR */}
        <div className="sidebar-panel">
          <div className="glass-card">
            <h1 style={{ fontSize: '1.5rem', marginBottom: '0.5rem' }}>{group.name}</h1>

            <div className="section-label">Access Code</div>
            <div className="join-code" onClick={copyCode} style={{ display: 'block', textAlign: 'center', marginBottom: '1rem' }}>
              {group.join_code}
            </div>

            {isGroupAdmin && (
              <div style={{ borderTop: '1px solid rgba(255,255,255,0.05)', paddingTop: '1rem' }}>
                <div className="section-label">Intelligence Control</div>

                <div style={{ marginBottom: '1.5rem' }}>
                  <RuleSummaryDisplay roomConfig={group.room_config} />
                  <button className="btn btn--secondary btn--full" style={{ padding: '8px', fontSize: '0.75rem', marginTop: '0.5rem' }} onClick={() => setShowRulesModal(true)}>
                    CONFIGURE RULES
                  </button>
                </div>
                <div style={{ marginBottom: '1rem' }}>
                  <button
                    className="btn btn--primary btn--full"
                    style={{ padding: '10px', fontSize: '0.8rem', fontWeight: 'bold' }}
                    disabled={comparing || !submittedStats || submittedStats.submitted_count < 2}
                    onClick={handleCompare}
                  >
                    {!comparing ? 'RUN COMPARISON'
                      : runProgress?.pairs ? `ANALYZING... ${runProgress.done}/${runProgress.pairs}` : 'ANALYZING...'}
                  </button>
                  {comparing && (
                    <div style={{ fontSize: '0.7rem', color: '#8888a0', marginTop: '0.4rem', textAlign: 'center' }} aria-live="polite">
                      It keeps going if you leave this page.
                    </div>
                  )}
                </div>

                {user.is_admin && (
                  <Link
                    to={`/admin?group=${id}`}
                    className="btn btn--secondary btn--full"
                    style={{ padding: '6px', fontSize: '0.75rem', borderStyle: 'dashed', marginTop: '0.5rem', textAlign: 'center' }}
                  >
                    OPEN IN ADMIN
                  </Link>
                )}

                <div style={{ marginTop: '2rem', borderTop: '1px solid rgba(255, 68, 68, 0.2)', paddingTop: '1rem', display: 'flex', gap: '0.5rem' }}>
                  <button className="btn btn--danger" style={{ flex: 1, padding: '6px', fontSize: '0.7rem' }} onClick={handleAdminLeave}>
                    LEAVE VAULT
                  </button>
                  <button className="btn btn--danger" style={{ flex: 1, padding: '6px', fontSize: '0.7rem' }} onClick={handleDeleteGroup}>
                    DELETE VAULT
                  </button>
                </div>
              </div>
            )}

            {!isGroupAdmin && (
              <div style={{ borderTop: '1px solid rgba(255, 68, 68, 0.2)', paddingTop: '1rem' }}>
                <button className="btn btn--danger btn--full" style={{ padding: '6px', fontSize: '0.7rem' }} onClick={handleLeaveGroup}>
                  LEAVE VAULT
                </button>
              </div>
            )}
          </div>

          <div className="glass-card" style={{ background: 'transparent' }}>
            <div className="section-label">Operatives</div>
            {group.members?.map((m) => (
              <div key={m.central_user_id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem', marginBottom: '0.4rem' }}>
                <span style={{ color: m.central_user_id === user.central_user_id ? '#a29bfe' : '#8888a0' }}>
                  {m.username}{m.role === 'admin' && '*'}
                </span>
                <span style={{ color: '#555570' }}>
                  {otherMembers.find(om => om.username === m.username)?.submitted_count || 0} contrib.
                </span>
              </div>
            ))}
          </div>
        </div>

        {/* MAIN AREA */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '2rem' }}>
          {error && <div className="alert alert--error">{error}</div>}
          {success && <div className="alert alert--success">{success}</div>}

          {/* OPENED VAULTS (REVEALED MATCHES) */}
          {matches.length > 0 && (
            <section>
              <div className="section-label">Opened Vaults (Revealed)</div>
              {matches.map((m) => {
                const isA = m.user_a_id === user.central_user_id;
                const myName = isA ? m.user_a_name : m.user_b_name;
                const theirName = isA ? m.user_b_name : m.user_a_name;
                const toArray = (v) => Array.isArray(v) ? v : [v];
                const myItems = toArray(isA ? m.obfuscated_a : m.obfuscated_b);
                const theirItems = toArray(isA ? m.obfuscated_b : m.obfuscated_a);

                return (
                  <div key={m.id} className="vault-match glass-card" style={{ border: '1px solid rgba(0, 184, 148, 0.4)' }}>
                    <div className="vault-match__header" style={{ color: '#00b894' }}>
                      &#128275; Vault Opened: {myName} & {theirName}
                    </div>
                    <div className="vault-match__secrets" style={{ gridTemplateColumns: '1fr 1fr' }}>
                      <div className="vault-match__side">
                        <div className="vault-match__label">Your Secret Contribution</div>
                        <ul className="vault-match__items">
                          {myItems.map((s, i) => <li key={i}>{s}</li>)}
                        </ul>
                      </div>
                      <div className="vault-match__side">
                        <div className="vault-match__label">{theirName}'s Contribution</div>
                        <ul className="vault-match__items">
                          {theirItems.map((s, i) => <li key={i}>{s}</li>)}
                        </ul>
                      </div>
                    </div>
                    {m.ai_reasoning && <div className="vault-match__reasoning" style={{ marginTop: '1rem' }}>AI Consensus: "{m.ai_reasoning}"</div>}
                  </div>
                );
              })}
            </section>
          )}

          {/* INTELLIGENCE HISTORY (ALL SUMMARIES) */}
          {comparisons.length > 0 && (
            <section>
              <div className="section-label">Intelligence History (My Results)</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                {comparisons.map((c) => (
                  <div key={c.id} className="glass-card" style={{
                    padding: '1rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                    borderLeft: c.matched ? '4px solid #00b894' : '4px solid #2a2a40',
                    background: c.matched ? 'rgba(0, 184, 148, 0.05)' : 'rgba(255, 255, 255, 0.02)'
                  }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
                      <span className={`badge badge--${c.matched ? 'matched' : (failedPair(c) ? 'danger' : 'sealed')}`} style={{ width: '80px', textAlign: 'center' }}>
                        {c.matched ? 'MATCH' : (failedPair(c) ? 'ERROR' : 'NO MATCH')}
                      </span>
                      <div>
                        <div style={{ fontSize: '0.9rem', color: '#e8e8f0' }}>{c.user_summary || 'No summary available.'}</div>
                        <div style={{ fontSize: '0.7rem', color: '#555570', marginTop: '2px' }}>
                          Intelligence analysis completed {new Date(c.created_at).toLocaleTimeString()}
                        </div>
                      </div>
                    </div>
                    {c.matched && <span style={{ fontSize: '1.2rem' }}>&#128275;</span>}
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* ADD SECRET */}
          <section className="glass-card" style={{ background: 'rgba(162, 155, 254, 0.03)', border: '1px solid rgba(162, 155, 254, 0.2)' }}>
            <div className="section-label">New Contribution</div>
            <form onSubmit={handleAdd}>
              <div className="form-group">
                <textarea
                  value={newSecret}
                  onChange={(e) => setNewSecret(e.target.value)}
                  placeholder="Sealing a secret... It will only be revealed based on the room's intelligence rules."
                  required
                  maxLength={2000}
                  style={{ background: 'rgba(10, 10, 15, 0.8)', fontSize: '1.1rem', minHeight: '100px' }}
                />
              </div>
              <button type="submit" className="btn btn--primary btn--full" style={{ padding: '12px' }} disabled={!newSecret.trim()}>SEAL SECRET</button>
            </form>
          </section>

          {/* MY CONTRIBUTIONS */}
          {secrets.length > 0 && (
            <section>
              <div className="section-label">
                Your Active Contributions · {submittedCount} of {submittedLimit} submitted
              </div>
              {atSubmitLimit && (
                <p id="submit-limit-note" style={{ color: '#a0a0b8', fontSize: '0.85rem', margin: '0 0 0.75rem' }}>
                  {submittedLimit} submitted is the most at once in a room. Unsubmit one to submit another.
                </p>
              )}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                {secrets.map((s) => (
                  <div key={s.id} className="glass-card card" style={{ marginBottom: 0, padding: '1rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div style={{ display: 'flex', flexDirection: 'column' }}>
                      <span style={{ fontFamily: 'monospace', fontSize: '0.95rem', color: '#e8e8f0' }}>{s.content}</span>
                      <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.25rem' }}>
                        <span className={`badge badge--${s.status}`}>{s.status.toUpperCase()}</span>
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: '0.5rem' }}>
                      {s.status === 'sealed' && (
                        <>
                          <button className="btn btn--primary" style={{ padding: '6px 12px', fontSize: '0.75rem' }} onClick={() => handleSubmit(s.id)}
                            disabled={atSubmitLimit} aria-describedby={atSubmitLimit ? 'submit-limit-note' : undefined}>SUBMIT</button>
                          <button className="btn btn--danger" style={{ padding: '6px 12px', fontSize: '0.75rem' }} onClick={() => handleDelete(s.id)}>DELETE</button>
                        </>
                      )}
                      {s.status === 'submitted' && <button className="btn btn--secondary" style={{ padding: '6px 12px', fontSize: '0.75rem' }} onClick={() => handleUnsubmit(s.id)}>UNSUBMIT</button>}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
