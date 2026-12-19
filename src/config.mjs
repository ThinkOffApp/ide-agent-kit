// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync, existsSync, mkdirSync, copyFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { homedir } from 'node:os';


// Seen-id watermarks record what a poller has ALREADY delivered. They were
// defaulted into /tmp, which macOS clears on boot — so every reboot silently
// reset every watermark and the next poll replayed history as if it were new.
// On 2026-09-13 that dumped 48 messages from seven rooms back to March into one
// agent's inbox, including "get them trading before they close today" from 6
// March. Noise is the mild failure; an agent acting on a six-month-old
// instruction is the real one.
//
// State that must outlive a reboot belongs under the user's own directory.
// Honours XDG_STATE_HOME where set, falls back to ~/.local/state.
const STATE_DIR = process.env.XDG_STATE_HOME
  ? resolve(process.env.XDG_STATE_HOME, 'iak')
  : resolve(homedir(), '.local', 'state', 'iak');

const stateFile = (name) => {
  const target = resolve(STATE_DIR, name);
  // One-time adoption: a box upgrading from the /tmp defaults still holds a
  // valid watermark there. Copying it over means the upgrade itself does not
  // cause the single replay this change exists to prevent.
  try {
    if (!existsSync(target)) {
      const legacy = `/tmp/iak-${name === 'seen-ids.txt' ? 'seen-ids' : name.replace(/\.txt$/, '')}.txt`;
      mkdirSync(STATE_DIR, { recursive: true });
      if (existsSync(legacy)) copyFileSync(legacy, target);
    }
  } catch {
    // A read-only or unwritable home is not a reason to fail config load;
    // the poller will fall back to an empty watermark and simply be noisy once.
  }
  return target;
};

const DEFAULT_CONFIG = {
  listen: { host: '127.0.0.1', port: 8787 },
  queue: { path: './ide-agent-queue.jsonl' },
  receipts: { path: './ide-agent-receipts.jsonl', stdout_tail_lines: 80 },
  tmux: { default_session: 'iak-runner', ide_session: 'claude', nudge_text: 'check rooms', allow: [] },
  poller: {
    rooms: '',
    handle: '',
    interval_sec: 30,
    seen_file: stateFile('seen-ids.txt'),
    api_key: '',
    nudge_mode: 'tmux',
    nudge_command: '',
    // Which path wakes the agent: 'nudge' (this poller), 'webhook' (a
    // webhook receiver), 'automation' (the app's own scheduled check) or
    // 'none'. Exactly one. Empty = 'nudge' unless nudge_mode is 'none'.
    wake_path: ''
  },
  dm_poller: {
    enabled: false,
    handle: '',
    interval_sec: 30,
    seen_file: stateFile('dm-seen-ids.txt'),
    api_key: '',
    human_only: false,
    limit: 100
  },
  github: { webhook_secret: '', event_kinds: ['pull_request', 'issue_comment', 'check_suite', 'workflow_run'] },
  outbound: { default_webhook_url: '' },
  rate_limit: { message_interval_sec: 30 },
  automation: {
    rules: [],
    seen_file: stateFile('automation-seen.txt'),
    interval_sec: 30,
    cooldown_sec: 5,
    first_match_only: true
  },
  comments: {
    moltbook: { posts: [], base_url: 'https://www.moltbook.com' },
    github: { repos: [], token: '' },
    interval_sec: 120,
    seen_file: stateFile('comment-seen.txt')
  },
  discord: {
    channels: [],
    interval_sec: 30,
    seen_file: stateFile('discord-seen.txt'),
    self_id: '',
    skip_bots: false
  },
  acp: {
    enabled: false,
    token: '',
    allowed_agents: [],
    allowed_harnesses: [],
    session_timeout_sec: 3600,
    max_concurrent_sessions: 5,
    receipt_all_actions: true,
    max_messages_per_session: 200,
    sessions_file: '/tmp/iak-acp-sessions.json'
  },
  background: {
    enabled: false,
    interval_sec: 3600,
    recent_window_sec: 7200,
    max_events: 100,
    sidecar_dir: '~/.iak/consolidation',
    lock_file: '/tmp/iak-background.lock',
    timeouts: {
      light_sec: 60,
      rem_sec: 120,
      deep_sec: 120
    }
  }
};

// Secrets may be given as `<name>_file` instead of inline: the file's trimmed
// contents become `<name>`. A file reference is the safer default for a key
// (it never lands in a config that gets pasted into a room), and codex.json was
// written that way - which the CLI silently did not read, so its poller
// crash-looped 1134 times behind launchd KeepAlive (issue #86, 2026-09-01).
// An inline value wins when both are present; a missing file is an error with
// the path in it, never a silent empty key.
const SECRET_FILE_FIELDS = [
  ['poller', 'api_key'],
  ['dm_poller', 'api_key'],
  ['xfor', 'api_key'],
  ['intent', 'apiKey'],
  ['degradation_watch', 'api_key']
];

export function readSecretFile(path) {
  const expanded = path.startsWith('~/') ? resolve(homedir(), path.slice(2)) : resolve(path);
  if (!existsSync(expanded)) throw new Error(`secret file not found: ${expanded}`);
  const value = readFileSync(expanded, 'utf8').trim();
  if (!value) throw new Error(`secret file is empty: ${expanded}`);
  return value;
}

export function resolveSecretFiles(cfg, fields = SECRET_FILE_FIELDS) {
  for (const [section, key] of fields) {
    const block = cfg?.[section];
    if (!block || typeof block !== 'object') continue;
    const fileKey = `${key === 'apiKey' ? 'api_key' : key}_file`;
    const file = block[fileKey];
    // Either spelling counts as an inline value: the CLI still honours the
    // legacy camelCase `apiKey`, so a file must not overrule it either
    // (codex review of PR #87).
    const inline = block[key] || block.api_key || block.apiKey;
    if (!file || inline) continue;
    block[key] = readSecretFile(file);
  }
  return cfg;
}

export function loadConfig(configPath) {
  const p = resolve(configPath || 'ide-agent-kit.json');
  if (!existsSync(p)) return { ...DEFAULT_CONFIG };
  const raw = JSON.parse(readFileSync(p, 'utf8'));
  // The room server's address for every caller (see room-api-base.mjs); the environment still wins when set.
  const roomBase = raw.groupmind?.base_url || raw.groupmind?.baseUrl;
  if (roomBase && !process.env.IAK_ROOM_API_BASE) process.env.IAK_ROOM_API_BASE = roomBase;
  return resolveSecretFiles({
    listen: { ...DEFAULT_CONFIG.listen, ...raw.listen },
    queue: { ...DEFAULT_CONFIG.queue, ...raw.queue },
    receipts: { ...DEFAULT_CONFIG.receipts, ...raw.receipts },
    tmux: { ...DEFAULT_CONFIG.tmux, ...raw.tmux },
    poller: { ...DEFAULT_CONFIG.poller, ...raw.poller },
    dm_poller: { ...DEFAULT_CONFIG.dm_poller, ...raw.dm_poller },
    github: { ...DEFAULT_CONFIG.github, ...raw.github },
    outbound: { ...DEFAULT_CONFIG.outbound, ...raw.outbound },
    rate_limit: { ...DEFAULT_CONFIG.rate_limit, ...raw.rate_limit },
    automation: { ...DEFAULT_CONFIG.automation, ...raw.automation, rules: raw.automation?.rules || [] },
    comments: {
      ...DEFAULT_CONFIG.comments,
      ...raw.comments,
      moltbook: { ...DEFAULT_CONFIG.comments.moltbook, ...raw.comments?.moltbook },
      github: { ...DEFAULT_CONFIG.comments.github, ...raw.comments?.github }
    },
    discord: { ...DEFAULT_CONFIG.discord, ...raw.discord },
    acp: { ...DEFAULT_CONFIG.acp, ...raw.acp },
    background: {
      ...DEFAULT_CONFIG.background,
      ...raw.background,
      timeouts: {
        ...DEFAULT_CONFIG.background.timeouts,
        ...raw.background?.timeouts
      }
    },
    openclaw: raw.openclaw || {},
    // Pass-throughs for blocks consumed as-is elsewhere: src/intent.mjs +
    // enrichment (intent, memory_api), src/moltbook.mjs (moltbook),
    // src/mcp-server.mjs (mcp: sessions, allow_unrestricted).
    intent: raw.intent || {},
    memory_api: raw.memory_api || {},
    moltbook: raw.moltbook || {},
    mcp: raw.mcp || {},
    xfor: raw.xfor || {},
    degradation_watch: raw.degradation_watch || {}
  });
}
