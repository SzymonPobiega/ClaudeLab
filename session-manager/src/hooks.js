// Pure translation of Claude Code hook events into session state changes and HA events.
const PR_URL_RE = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;
const clip = (s, n) => (typeof s === 'string' ? (s.length > n ? s.slice(0, n - 1) + '…' : s) : '');

function toolSummary(p) {
  let input = p.tool_input;
  if (typeof input === 'string') { try { input = JSON.parse(input); } catch { /* keep string */ } }
  const detail = input && typeof input === 'object'
    ? (input.command || input.file_path || input.pattern || input.url || input.description || '')
    : String(input || '');
  return clip(`${p.tool_name || 'tool'}${detail ? ': ' + detail : ''}`, 200);
}

/**
 * @param {object} session current session state
 * @param {object} p hook payload (Claude Code hook JSON + cl_branch / cl_last_message)
 * @param {Date} now
 * @returns {{patch: object, events: Array<{type: string, data?: object}>}}
 */
export function applyHook(session, p, now = new Date()) {
  const patch = { lastEventAt: now.toISOString() };
  const events = [];
  if (p.cl_branch) patch.branch = p.cl_branch;
  if (p.session_id) patch.claudeSessionId = p.session_id;

  switch (p.hook_event_name) {
    case 'SessionStart':
      Object.assign(patch, { status: 'idle', needsAttention: false });
      break;
    case 'UserPromptSubmit':
      Object.assign(patch, { status: 'working', needsAttention: false, lastPrompt: clip(p.prompt, 1000), workingSince: now.toISOString() });
      break;
    case 'PreToolUse':
      Object.assign(patch, { status: 'working', needsAttention: false, lastTool: toolSummary(p) });
      if (session.status !== 'working') patch.workingSince = now.toISOString();
      break;
    case 'PostToolUse': {
      const input = typeof p.tool_input === 'string' ? p.tool_input : JSON.stringify(p.tool_input || '');
      if (/gh\s+pr\s+create/.test(input)) {
        const out = typeof p.tool_response === 'string' ? p.tool_response : JSON.stringify(p.tool_response || '');
        const urls = [...new Set(out.match(PR_URL_RE) || [])];
        const known = new Set(session.prs || []);
        const fresh = urls.filter(u => !known.has(u));
        if (fresh.length) {
          patch.prs = [...(session.prs || []), ...fresh];
          for (const url of fresh) events.push({ type: 'pr_opened', data: { url } });
        }
      }
      break;
    }
    case 'Notification':
      Object.assign(patch, { status: 'waiting', needsAttention: true, lastNotification: clip(p.message, 500) });
      // Claude's idle reminder ("waiting for your input") follows a finished turn that already notified.
      if (!session.needsAttention) events.push({ type: 'needs_input', data: { message: clip(p.message, 500) } });
      break;
    case 'Stop': {
      const started = session.workingSince ? Date.parse(session.workingSince) : NaN;
      const seconds = Number.isFinite(started) ? Math.round((now - started) / 1000) : null;
      Object.assign(patch, { status: 'idle', needsAttention: true, workingSince: null });
      if (p.cl_last_message) patch.lastMessage = clip(p.cl_last_message, 2000);
      events.push({ type: 'turn_finished', data: { message: clip(p.cl_last_message || '', 500), seconds } });
      break;
    }
    case 'StopFailure': {
      const err = p.error?.message || (typeof p.error === 'string' ? p.error : '') || p.cl_last_message || 'turn failed';
      Object.assign(patch, { status: 'error', needsAttention: true, workingSince: null, lastMessage: clip(err, 2000) });
      events.push({ type: 'turn_failed', data: { message: clip(err, 500) } });
      break;
    }
    case 'Elicitation':
      Object.assign(patch, { status: 'waiting', needsAttention: true, lastNotification: clip(p.message || 'An MCP server is asking for input', 500) });
      events.push({ type: 'needs_input', data: { message: clip(p.message || '', 500) } });
      break;
    case 'SessionEnd':
      Object.assign(patch, { status: 'exited', needsAttention: false, workingSince: null });
      events.push({ type: 'session_ended', data: { reason: p.reason || '' } });
      break;
    default:
      break;
  }
  return { patch, events };
}
