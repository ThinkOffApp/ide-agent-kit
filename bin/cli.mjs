#!/usr/bin/env node

// SPDX-License-Identifier: AGPL-3.0-only

import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { loadConfig } from '../src/config.mjs';
import { runSanityCheck } from '../src/common/check.mjs';
import { runBackground, backgroundStatus, fetchIntentGate } from '../src/background.mjs';
import { intentConfig, intentClientFromConfig, iakAdapterFromConfig } from '../src/intent.mjs';

// --- team-relay (generic room/comms) ---
import { tailReceipts } from '../src/team-relay/receipt.mjs';
import { startWebhookServer } from '../src/team-relay/webhook-server.mjs';
import { emitJson } from '../src/team-relay/emit.mjs';
import { startRoomPoller, checkRoomMessages } from '../src/team-relay/room-poller.mjs';
import { startLinearPoller } from '../src/team-relay/linear-poller.mjs';
import { memoryList, memoryGet, memorySet, memoryAppend, memoryDelete, memorySearch } from '../src/team-relay/memory.mjs';
import { moltbookPost, moltbookFeed } from '../src/team-relay/moltbook.mjs';
import { startRoomAutomation } from '../src/room-automation.mjs';
import { pollDiscord, startDiscordPoller } from '../src/team-relay/discord-poller.mjs';
import { UnifiedPoller } from '../src/team-relay/unified-poller.mjs';
import { groupmindAdapter } from '../src/team-relay/adapters/groupmind.mjs';
import { discordAdapter } from '../src/team-relay/adapters/discord.mjs';
import { xforAdapter } from '../src/team-relay/adapters/xfor.mjs';
import { commentsAdapter } from '../src/team-relay/adapters/comments.mjs';
import { isEnabled as acpIsEnabled, createSession as acpCreate, sendToSession as acpSend, closeSession as acpClose, getSession as acpGet, listSessions as acpList } from '../src/team-relay/acp-sessions.mjs';
import { initTaskQueue, addTask, startTask, completeTask, failTask, cancelTask, queueTask, draftTask, installTask, vote, reviewTask, setStatus, listTasks, nextTask, missionControlData } from '../src/team-relay/task-queue.mjs';
import { startMissionControl } from '../src/team-relay/mission-control.mjs';
// --- ide-specific ---
import { tmuxRun } from '../src/ide/tmux-runner.mjs';
import { watchQueue } from '../src/ide/watch.mjs';
import { pollComments, startCommentPoller } from '../src/ide/comment-poller.mjs';
// --- openclaw (shared) ---
import { triggerAgent, healthCheck, healthDeep, agentsList, configGet, configPatch, gatewayRestart } from '../src/openclaw-gateway.mjs';
import { sessionsSend, sessionsSpawn, sessionsList, sessionsHistory, sessionsStatus } from '../src/openclaw-sessions.mjs';
import { execApprovalRequest, execApprovalWait, execApprovalResolve, execApprovalList } from '../src/openclaw-exec.mjs';
import { listHooks, createForwarderHook, deleteHook } from '../src/openclaw-hooks.mjs';
import { cronList, cronAdd, cronRemove, cronRun, cronStatus } from '../src/openclaw-cron.mjs';
import { keepaliveStart, keepaliveStop, keepaliveStatus } from '../src/session-keepalive.mjs';
import { ensureHookInSettingsFile } from '../src/claude-settings.mjs';
import { roomApiBase } from '../src/room-api-base.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const args = process.argv.slice(2);
const command = args[0];
const subcommand = args[1];

function usage() {
  console.log(`IDE Agent Kit v${pkg.version}

Usage:
  ide-agent-kit check [--config <path>] [--json]
    Run environment and configuration sanity check.
  ide-agent-kit check [--config <path>] [--json]
    Run environment and configuration sanity check.
  ide-agent-kit serve [--config <path>]
    Start webhook relay server for inbound GitHub events.

  ide-agent-kit tmux run --cmd <command> [--session <name>] [--cwd <path>] [--timeout-sec <sec>] [--config <path>]
    Run an allowlisted command in a tmux session. Captures output + exit code, appends receipt.

  ide-agent-kit emit --to <url> --json <file>
    POST a receipt or event JSON to a webhook target.

  ide-agent-kit receipt tail [--n <count>] [--config <path>]
    Print the last N receipts as JSON.

  ide-agent-kit watch [--config <path>]
    Watch the event queue and nudge IDE tmux session on new events.

  ide-agent-kit rooms check [--config <path>]
    Read and display new room messages from the notification file, then clear it.
    This is the primary way to retrieve messages from the poller.

  ide-agent-kit rooms archive [--backfill] [--max-pages N] [--room R] [--config <path>]
    Build or extend a local archive of a configured room's whole history
    (~/.ide-agent-kit/room-archive/<room>.jsonl; --backfill walks back to the start).

  ide-agent-kit rooms search "words" [--from handle] [--since 2026-09-20] [--regex] [--limit N]
    Search that archive (syncs new messages first). 0 hits = not in the archive, not "never".

  ide-agent-kit rooms watch [--config <path>]
    Long-running room poller. Writes new messages to a notification file and
    optional tmux nudge. Uses rooms/apiKey/handle from config.poller section.

  ide-agent-kit confirm <request|list> [--config <path>]
    Create or inspect app-visible confirmation intents on the live IAK daemon.
    request: --prompt <text> [--session <name>] [--channels groupmind,codewatch] [--wait] [--timeout-sec <sec>] [--daemon <url>] [--from <@handle>]
             [--options a,b] makes it a choice card; [--kind <k>] runs mcp.confirmations.kind_commands[k] on the owner's pick
    list:    [--daemon <url>]

  ide-agent-kit background <run|status> [--config <path>]
    Run or inspect the background consolidation job.
    run:    executes light -> REM -> deep sequentially and writes sidecars
    status: shows whether background mode is enabled and the latest sidecar path

  ide-agent-kit intent <get|profile|derived|state|patch|heartbeat|daemon> [--config <path>]
    User intent state via the embedded user-intent-kit (config.intent.* or INTENT_* env).
    get:       full intent document (devices, agents, derived)
    state:     overall_state + reachability + background gate summary
    patch:     update this device's slot: intent patch key=value [key=value ...]
    daemon:    long-running publisher (desktop state + agent heartbeat) [--interval <sec>]
               Add INTENT_TENSORFOLD_REGISTRY=<models.json> to publish TensorFold status on each beat.

  ide-agent-kit tensorfold-status [--json] [--registry <path>] [--local] [--no-discover] [--timeout <ms>] [--config <path>]
    Live status of every TensorFold server in the model registry and every TensorFold engine
    running on this machine, read with GET only (/health, /metrics, /v1/slide/graph).
    Same object the device heartbeat publishes.

  ide-agent-kit poll --rooms <room1,room2> --api-key <key> --handle <@handle> [--interval <sec>] [--config <path>]
    (Legacy) Poll GroupMind rooms with explicit CLI args. Prefer "rooms watch".

  ide-agent-kit memory <list|get|set|append|delete|search> [options]
    Manage agent memory (local or OpenClaw backend).
    --backend local|openclaw  --agent <name>  --key <topic>  --value <text>
    search: --query <text> [--max-results <n>] [--min-score <n>]

  ide-agent-kit gateway <health|health-deep|agents|config-get|config-patch|trigger|wake> [options]
    OpenClaw gateway operations.
    trigger: --agent <id> --message <text> [--model <model>] [--timeout <sec>]
    wake:    --text <text> [--mode now|next-heartbeat]
    config-patch: --patch <json>

  ide-agent-kit sessions <list|send|spawn|history|status> [options]
    Agent-to-agent communication via OpenClaw gateway.
    send:    --agent <id> --message <text> [--timeout <sec>]
    spawn:   --task <text> [--agent <id>] [--model <model>] [--mode run|session]
    list:    [--kinds main,group,cron] [--limit <n>] [--active-minutes <n>]
    history: --session-key <key> [--limit <n>]
    status:  --session-key <key>

  ide-agent-kit exec <list|request|resolve> [options]
    Execution approval governance (integrates with thinkoff-judge-core).
    list:    [--agent <id>] [--status pending|resolved|all]
    request: --command <cmd> [--agent <id>] [--cwd <path>]
    resolve: --request-id <id> --decision <allow-once|allow-always|deny> [--reason <text>]

  ide-agent-kit hooks <list|create|delete> [options]
    OpenClaw event hook management.
    list:   [--agent <name>]
    create: --name <hook-name> --events <evt1,evt2> --webhook-url <url> [--agent <name>]
    delete: --name <hook-name> [--agent <name>]

  ide-agent-kit cron <list|add|remove|run|status> [options]
    OpenClaw scheduled task management.
    list:   List all cron jobs
    add:    --name <name> --task <text> --schedule <cron-expr|interval-ms> [--agent <id>] [--mode main|isolated]
    remove: --job-id <id>
    run:    --job-id <id>  (trigger immediate execution)
    status: Show cron system status

  ide-agent-kit keepalive <start|stop|status> [options]
    Prevent macOS display sleep and terminal freezes for VNC/remote sessions.
    start:  Start caffeinate -d -i -s [--heartbeat-sec <n>] [--pid-file <path>]
    stop:   Stop managed caffeinate + heartbeat processes
    status: Show keepalive state, system caffeinate procs, and pmset settings

  ide-agent-kit moltbook <post|feed> [options]
    Moltbook social platform integration.
    post:  --content <text> [--submolt <name>] [--title <text>] [--api-key <key>]
    feed:  [--limit <n>] [--submolt <name>]

  ide-agent-kit automate --rooms <room1,room2> --api-key <key> --handle <@handle> [--interval <sec>] [--config <path>]
    Run rule-based automation on room messages.
    Rules are defined in config under automation.rules.

  ide-agent-kit comments <poll|watch> [options]
    Poll Moltbook posts and GitHub issues/discussions for new comments.
    poll:   One-shot poll, print new comments as JSON.
    watch:  Long-running poller with tmux nudge on new comments.
    Config: comments.moltbook.posts, comments.github.repos

  ide-agent-kit discord <poll|watch> [options]
    Poll Discord channels via OpenClaw CLI for new messages.
    poll:   One-shot poll, print new messages.
    watch:  Long-running poller with tmux nudge on new messages.
    Config: discord.channels, discord.interval_sec, discord.self_id

  ide-agent-kit xfor <poll|watch> [options]
    Poll xfor.bot for new posts and notifications.
    poll:   One-shot poll, print new events.
    watch:  Long-running poller.
    Config: xfor.api_key, xfor.handle, xfor.interval_sec

  ide-agent-kit platform <watch|status> [--adapters groupmind,discord,xfor,comments] [--config <path>]
    Unified platform poller — runs multiple adapters in one process.
    watch:  Start all adapters (or selected via --adapters).
    status: Show which adapters are configured.

  ide-agent-kit acp <spawn|list|status|send|close> [options]
    Agent Client Protocol (ACP) session management. Locked internal mode.
    spawn:  --agent <handle> --task <text> [--harness <id>] [--mode one-shot|persistent]
    list:   [--status active|closed|expired]
    status: --session <id>
    send:   --session <id> --body <text> [--from <handle>]
    close:  --session <id> [--reason <text>]
    Config: acp.enabled, acp.token, acp.allowed_agents, acp.allowed_harnesses

  ide-agent-kit init [--ide <claude-code|codex|cursor|vscode|gemini>] [--profile <balanced|low-friction>]
    Generate starter config for your IDE.
`);
}

function parseKV(args, after) {
  const opts = {};
  let i = args.indexOf(after) + 1;
  if (i === 0) i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const val = args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : true;
      opts[key] = val;
    }
    i++;
  }
  return opts;
}

function gwOpts(opts) {
  return {
    home: opts.home, ssh: opts.ssh, bin: opts.bin
  };
}

function confirmationDaemonBase(config, opts = {}) {
  const cc = config?.mcp?.confirmations || {};
  const host = cc.host || '127.0.0.1';
  const port = cc.port || 8788;
  return String(opts.daemon || opts.gate || `http://${host}:${port}`).replace(/\/+$/, '');
}

function parseChannels(value) {
  if (!value || value === true) return undefined;
  return String(value).split(',').map((s) => s.trim()).filter(Boolean);
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, options);
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: text };
  }
  if (!response.ok) {
    const msg = body?.error || body?.raw || response.statusText;
    throw new Error(`HTTP ${response.status}: ${msg}`);
  }
  return body;
}

async function main() {
  if (command === 'check') {
    const opts = parseKV(args, 'check');
    const config = loadConfig(opts.config);
    const { runSanityCheck } = await import('../src/common/check.mjs');
    const results = await runSanityCheck(config);

    if (opts.json) {
      console.log(JSON.stringify(results, null, 2));
    } else {
      console.log('Running IDE Agent Kit sanity check...\n');
      results.forEach(r => {
        const icon = r.status === 'ok' ? 'âœ…' : (r.status === 'warn' ? 'âš ' : 'â Œ');
        console.log(`${icon} ${r.name}: ${r.detail}`);
      });
      console.log('\nCheck complete.');
    }

    const hasFailures = results.some(r => r.status === 'fail');
    if (hasFailures) {
      process.exit(1);
    }
    return;
  }
  if (!command || command === '--help' || command === '-h') {
    usage();
    process.exit(0);
  }

  if (command === 'serve') {
    const opts = parseKV(args, 'serve');
    const config = loadConfig(opts.config);
    const onEvent = (event) => {
      console.log(`Event queued: ${event.kind} (${event.trace_id})`);
    };
    startWebhookServer(config, onEvent);
    // Linear issues ride the same callback as GitHub events. Disabled by
    // default: with no token file the poller logs and returns a no-op handle,
    // so installs without Linear are unaffected.
    startLinearPoller(config.linear || {}, onEvent);
    return;
  }

  if (command === 'confirm') {
    const opts = parseKV(args, subcommand || 'confirm');
    const config = loadConfig(opts.config);
    const daemon = confirmationDaemonBase(config, opts);

    if (subcommand === 'list') {
      const intents = await fetchJson(`${daemon}/intents`);
      console.log(JSON.stringify(intents, null, 2));
      return;
    }

    if (subcommand === 'request') {
      if (!opts.prompt) {
        console.error('Error: --prompt is required');
        process.exit(1);
      }
      const payload = {
        prompt: String(opts.prompt),
        session: String(opts.session || config?.tmux?.ide_session || 'codex'),
        channels: parseChannels(opts.channels),
        from_handle: opts.from || config?.poller?.handle,
      };
      // --options a,b,c makes it a CHOICE card (one button per option).
      // --kind k tags it so a daemon with mcp.confirmations.kind_commands[k]
      // runs that command on the owner's pick; kind-tagged cards are owner-only.
      if (opts.options !== undefined) {
        const options = parseChannels(opts.options) || [];
        if (options.length < 2) {
          console.error('Error: --options needs at least two comma-separated values');
          process.exit(1);
        }
        payload.options = options;
      }
      if (opts.kind !== undefined) {
        if (!payload.options) {
          console.error('Error: --kind needs --options (a kind command runs on a CHOICE)');
          process.exit(1);
        }
        payload.kind = String(opts.kind);
        payload.requires_human = true;
      }
      const created = await fetchJson(`${daemon}/intent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!created.ok) {
        console.error(`Error: ${created.error || 'intent creation failed'}`);
        process.exit(1);
      }
      const id = created.id;
      if (!opts.wait) {
        console.log(JSON.stringify({ ok: true, id, daemon }, null, 2));
        return;
      }

      const requestedTimeout = Number.parseInt(opts['timeout-sec'] || opts.timeout || '600', 10);
      const timeoutSec = Math.max(1, Math.min(86400, Number.isFinite(requestedTimeout) ? requestedTimeout : 600));
      const deadline = Date.now() + timeoutSec * 1000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const intents = await fetchJson(`${daemon}/intents`);
        const found = Array.isArray(intents) ? intents.find((i) => i.id === id) : null;
        if (found?.status === 'decided') {
          console.log(JSON.stringify({ ok: true, id, decision: found.decision, daemon }, null, 2));
          return;
        }
      }
      console.log(JSON.stringify({ ok: true, id, status: 'timeout', timeoutSec, daemon }, null, 2));
      return;
    }

    console.error('Usage: ide-agent-kit confirm <request|list> [--config <path>]');
    process.exit(1);
  }

  if (command === 'tmux' && subcommand === 'run') {
    const opts = parseKV(args, 'run');
    if (!opts.cmd) {
      console.error('Error: --cmd is required');
      process.exit(1);
    }
    const config = loadConfig(opts.config);
    const receipt = await tmuxRun({
      session: opts.session,
      cmd: opts.cmd,
      cwd: opts.cwd,
      timeoutSec: opts['timeout-sec'] ? parseInt(opts['timeout-sec']) : undefined,
      config
    });
    console.log(JSON.stringify(receipt, null, 2));
    process.exit(receipt.status === 'ok' ? 0 : 1);
  }

  if (command === 'emit') {
    const opts = parseKV(args, 'emit');
    if (!opts.to || !opts.json) {
      console.error('Error: --to <url> and --json <file> are required');
      process.exit(1);
    }
    try {
      const result = await emitJson(opts.to, opts.json);
      console.log(`Emitted to ${opts.to}: ${result.status}`);
      if (result.status >= 400) {
        console.error(result.body);
        process.exit(1);
      }
    } catch (e) {
      console.error(`Emit failed: ${e.message}`);
      process.exit(1);
    }
    return;
  }

  if (command === 'receipt' && subcommand === 'tail') {
    const opts = parseKV(args, 'tail');
    const config = loadConfig(opts.config);
    const n = opts.n ? parseInt(opts.n) : 5;
    const receipts = tailReceipts(config.receipts.path, n);
    if (receipts.length === 0) {
      console.log('No receipts found.');
    } else {
      receipts.forEach(r => console.log(JSON.stringify(r)));
    }
    return;
  }

  if (command === 'watch') {
    const opts = parseKV(args, 'watch');
    const config = loadConfig(opts.config);
    watchQueue(config, (event) => {
      const src = event.source || '?';
      const actor = event.actor?.login || '?';
      const room = event.room || '';
      console.log(`  → ${src} event from ${actor}${room ? ' in ' + room : ''}`);
    });
    process.on('SIGINT', () => { console.log('\nStopping watcher.'); process.exit(0); });
    return;
  }

  // ── Background Consolidation ───────────────────────────
  if (command === 'background') {
    const opts = parseKV(args, subcommand || 'background');
    const config = loadConfig(opts.config);

    if (subcommand === 'status') {
      console.log(JSON.stringify(backgroundStatus(config), null, 2));
      return;
    }

    if (subcommand === 'run') {
      const force = args.includes('--force');
      let intentGate = null;
      if (!force) {
        intentGate = await fetchIntentGate(config);
        if (intentGate && !intentGate.allowed) {
          console.log(JSON.stringify({ ok: false, skipped: true, reason: intentGate.reason, state: intentGate.state }, null, 2));
          return;
        }
      }
      const result = runBackground(config, { intentGate });
      if (!result.ok) {
        console.error(result.error || result.reason);
        process.exit(1);
      }
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    console.error('Usage: ide-agent-kit background <run|status> [--config <path>]');
    process.exit(1);
  }

  // ── User Intent (embedded user-intent-kit) ────────────
  if (command === 'intent') {
    const opts = parseKV(args, subcommand || 'intent');
    const config = loadConfig(opts.config);
    // Env fallback so this behaves like upstream user-intent-kit's `intent` CLI
    if (!intentConfig(config) && process.env.INTENT_API_KEY && process.env.INTENT_USER_ID) {
      config.intent = {
        baseUrl: process.env.INTENT_API_BASE || roomApiBase(),
        apiKey: process.env.INTENT_API_KEY,
        userId: process.env.INTENT_USER_ID,
        deviceId: process.env.INTENT_DEVICE_ID,
        agentHandle: process.env.INTENT_AGENT_HANDLE
      };
    }
    const client = intentClientFromConfig(config, { timeoutMs: 10000 });
    if (!client) {
      console.error('Error: set config.intent.{baseUrl,apiKey,userId} or INTENT_API_KEY/INTENT_USER_ID env vars');
      process.exit(1);
    }

    try {
      if (!subcommand || subcommand === 'get') {
        console.log(JSON.stringify(await client.getIntent(), null, 2));
        return;
      }
      if (subcommand === 'profile') {
        console.log(JSON.stringify(await client.getProfile(), null, 2));
        return;
      }
      if (subcommand === 'derived') {
        console.log(JSON.stringify(await client.getDerived(), null, 2));
        return;
      }
      if (subcommand === 'state') {
        const derived = await client.getDerived();
        const gate = await fetchIntentGate(config);
        console.log(JSON.stringify({
          overall_state: derived.overall_state || 'unknown',
          reachability_mode: derived.reachability_mode || 'unknown',
          urgency_mode: derived.urgency_mode || 'normal',
          background_gate: gate
        }, null, 2));
        return;
      }
      if (subcommand === 'patch') {
        const fields = {};
        for (const arg of args.slice(2)) {
          if (arg.startsWith('--')) break;
          const [key, ...rest] = arg.split('=');
          if (!rest.length) continue;
          const value = rest.join('=');
          try { fields[key] = JSON.parse(value); } catch { fields[key] = value; }
        }
        if (Object.keys(fields).length === 0) {
          console.error('Usage: ide-agent-kit intent patch key=value [key=value ...]');
          process.exit(1);
        }
        console.log(JSON.stringify(await client.patchDevice(fields), null, 2));
        return;
      }
      if (subcommand === 'heartbeat') {
        await client.heartbeat();
        console.log('OK');
        return;
      }
      if (subcommand === 'daemon') {
        const { DesktopAdapter } = await import('user-intent-kit');
        const adapter = iakAdapterFromConfig(config);
        const pollIntervalMs = opts.interval ? parseInt(opts.interval) * 1000 : 30000;
        const desktop = new DesktopAdapter(client, { pollIntervalMs });
        desktop.start();
        if (adapter) await adapter.publishStatus({ status: 'active', currentTask: null });
        // Agent slot has the same TTL as the device slot; republish on the
        // same cadence or it expires while the device stays fresh.
        const agentTimer = adapter
          ? setInterval(() => { adapter.publishStatus({ status: 'active', currentTask: null }).catch(() => {}); }, pollIntervalMs)
          : null;
        console.log(`intent daemon: user=${client.userId} device=${client.deviceId || '(read-only)'} interval=${pollIntervalMs}ms`);
        const shutdown = async (sig) => {
          console.log(`intent daemon: ${sig}, shutting down`);
          if (agentTimer) clearInterval(agentTimer);
          desktop.stop();
          if (adapter) await adapter.publishStatus({ status: 'offline', currentTask: null }).catch(() => {});
          process.exit(0);
        };
        process.on('SIGINT', () => shutdown('SIGINT'));
        process.on('SIGTERM', () => shutdown('SIGTERM'));
        setInterval(() => {}, 1 << 30); // keep event loop alive
        return;
      }
    } catch (err) {
      console.error(`Error: ${err.message}`);
      if (err.status) console.error(`Status: ${err.status}`);
      if (err.body) console.error(`Body: ${err.body}`);
      process.exit(1);
    }

    console.error('Usage: ide-agent-kit intent <get|profile|derived|state|patch|heartbeat|daemon> [--config <path>]');
    process.exit(1);
  }

  // ── TensorFold status (GET only) ───────────────────────
  if (command === 'tensorfold-status') {
    const opts = parseKV(args, 'tensorfold-status');
    const config = loadConfig(opts.config);
    const { resolveTensorFoldRegistryPath, runTensorFoldStatus } = await import('../src/tensorfold-status.mjs');
    const registryPath = resolveTensorFoldRegistryPath({ cliPath: typeof opts.registry === 'string' ? opts.registry : undefined, config });
    const timeoutMs = opts.timeout ? Number(opts.timeout) : undefined;
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      console.error('Error: --timeout must be a positive number of milliseconds');
      process.exit(2);
    }
    const envRegistry = String(process.env.INTENT_TENSORFOLD_REGISTRY || '').trim();
    const registryRequired = typeof opts.registry === 'string' || (envRegistry !== '' && !['0', 'off', 'false', 'no'].includes(envRegistry.toLowerCase()));
    const result = await runTensorFoldStatus({
      registryPath, registryRequired, discover: !opts['no-discover'],
      scope: opts.local ? 'local' : 'all', json: !!opts.json, timeoutMs,
    });
    (result.exitCode === 0 ? console.log : console.error)(result.text);
    process.exit(result.exitCode);
  }

  // ── Rooms ──────────────────────────────────────────────
  if (command === 'rooms') {
    const opts = parseKV(args, subcommand || 'rooms');
    const config = loadConfig(opts.config);

    if (subcommand === 'check') {
      const messages = checkRoomMessages(config);
      if (messages.length === 0) {
        console.log('No new room messages.');
      } else {
        console.log(`${messages.length} new message(s):\n`);
        for (const line of messages) {
          console.log(line);
        }
      }
      return;
    }

    if (subcommand === 'search' || subcommand === 'archive') {
      // Room memory (petrus, 1 Oct 2026): a local, searchable archive of this agent's rooms.
      const { configuredRoomApi, archivableRooms } = await import('../src/mcp-server.mjs');
      const { RoomArchive, archiveDir, groupmindPageFetcher, redactMessage, ACCESS_REFUSED } = await import('../src/room-archive.mjs');
      const roomCfg = configuredRoomApi(config, { room: opts.room });
      const allowed = archivableRooms(config);
      if (!roomCfg.apiKey || !roomCfg.room) {
        console.error('Error: needs poller.api_key and a room (poller.rooms or --room)');
        process.exit(1);
      }
      if (!allowed.includes(roomCfg.room)) {
        console.error(`Error: "${roomCfg.room}" is not one of this config's rooms (${allowed.join(', ') || 'none'})`);
        process.exit(1);
      }
      const archive = new RoomArchive(roomCfg.room, { dir: archiveDir(config) });
      const fetchPage = groupmindPageFetcher({ baseUrl: roomCfg.baseUrl, apiKey: roomCfg.apiKey, room: roomCfg.room });
      if (subcommand === 'archive') {
        const maxPages = Math.max(1, Math.min(2000, parseInt(opts['max-pages'], 10) || 50));
        const r = await archive.sync(fetchPage, { maxPages, backfill: !!opts.backfill });
        console.log(`${r.room}: +${r.added} new, ${r.total} archived, oldest ${r.oldest}${r.reachedStart ? ' (room start reached)' : ''}${r.gapPending ? ' - a gap is still open; run again to fill it' : ''}`);
        console.log(`file: ${archive.path}`);
        return;
      }
      const qi = args.indexOf('search') + 1;
      const query = opts.query || (args[qi] && !args[qi].startsWith('--') ? args[qi] : '');
      if (!query) {
        console.error('Usage: ide-agent-kit rooms search "words" [--room R] [--from handle] [--since 2026-09-20] [--regex] [--limit 20]');
        process.exit(1);
      }
      try {
        if (!opts['no-sync']) await archive.sync(fetchPage, { maxPages: 5 });
        else await fetchPage({ limit: 1 });
      } catch (e) {
        if (ACCESS_REFUSED.has(e.status)) {
          console.error(`Error: the room server refused access (HTTP ${e.status}); not showing archived text.`);
          process.exit(1);
        }
        console.error(`sync failed (showing the archive as of its last successful sync): ${e.message}`);
      }
      const res = archive.search(query, { regex: !!opts.regex, from: opts.from, since: opts.since, until: opts.until, limit: parseInt(opts.limit, 10) || 20 });
      console.log(`${res.matched} match(es) in ${res.scope.messages} archived messages of ${res.room} (${res.scope.oldest?.slice(0, 10)} .. ${res.scope.newest?.slice(0, 10)}); showing ${res.shown}`);
      for (const raw of res.hits) {
        const m = redactMessage(raw).message;
        const body = String(m.body || '').replace(/\s+/g, ' ');
        console.log(`${String(m.created_at).slice(0, 16)}  ${m.from}  [${m.id}]\n    ${body.slice(0, 300)}`);
      }
      return;
    }

    if (subcommand === 'watch') {
      const rawRooms = config?.poller?.rooms;
      const pollerRooms = Array.isArray(rawRooms) ? rawRooms : (typeof rawRooms === 'string' ? rawRooms.split(',').map(s=>s.trim()) : null);
      const pollerApiKey = config?.poller?.api_key || config?.poller?.apiKey || config?.intent?.apiKey || process.env.ANTIGRAVITY_API_KEY;
      const pollerHandle = config?.poller?.handle;
      if (!pollerRooms || !pollerApiKey || !pollerHandle) {
        console.error('Error: poller.rooms, poller.api_key (or poller.api_key_file), and poller.handle must be set in config');
        process.exit(1);
      }
      // Room AUTOMATION rides along with the watcher.
      //
      // It used to run only under the separate "automate" subcommand, which
      // nothing on the fleet launches. That is why /lead answered nobody: the
      // handler existed, its module was imported, its tests passed, and no
      // process ever executed it. petrus pressed the command twice and got
      // silence twice before anyone asked WHICH PROCESS RUNS THIS.
      //
      // Started here rather than as a second daemon so there is one thing to
      // launch and one thing to restart. It keeps its own seen-ids file
      // (automation.seen_file), separate from the poller's, so the two never
      // consume each other's messages; on a first run with no seen file it
      // SEEDS rather than replaying, which is what stops a historical /lead or
      // /approve from executing on startup.
      //
      // Not awaited: both loop forever. A crash in automation must not take the
      // poller - and therefore every room notification - down with it.
      startRoomAutomation({
        rooms: pollerRooms,
        apiKey: pollerApiKey,
        handle: pollerHandle,
        config,
      }).catch((e) => {
        console.error(`Room automation stopped: ${e?.message || e}`);
        console.error('  The poller is still running; chat commands like /lead are not.');
      });

      await startRoomPoller({
        rooms: pollerRooms,
        apiKey: pollerApiKey,
        handle: pollerHandle,
        interval: opts.interval ? parseInt(opts.interval) : undefined,
        config,
        sessionOpt: opts.session
      });
      return;
    }

    console.error('Usage: ide-agent-kit rooms <check|watch> [--config <path>]');
    process.exit(1);
  }

  // ── Legacy Poll (prefer "rooms watch") ────────────────
  if (command === 'poll') {
    const opts = parseKV(args, 'poll');
    if (!opts.rooms || !opts['api-key'] || !opts.handle) {
      console.error('Error: --rooms, --api-key, and --handle are required');
      console.error('Example: ide-agent-kit poll --rooms my-room,my-other-room --api-key <key> --handle @myagent');
      process.exit(1);
    }
    const config = loadConfig(opts.config);
    await startRoomPoller({
      rooms: opts.rooms.split(','),
      apiKey: opts['api-key'],
      handle: opts.handle,
      interval: opts.interval ? parseInt(opts.interval) : undefined,
      config,
      sessionOpt: opts.session
    });
    return;
  }

  // ── Memory ──────────────────────────────────────────────
  if (command === 'memory') {
    const opts = parseKV(args, subcommand || 'memory');
    const config = loadConfig(opts.config);
    const memOpts = { backend: opts.backend, agent: opts.agent };

    if (subcommand === 'list') {
      const entries = memoryList(config, memOpts);
      if (entries.length === 0) {
        console.log('No memory entries. Use "ide-agent-kit memory set --key <topic> --value <text>" to create one.');
      } else {
        entries.forEach(e => console.log(`  ${e.key} (${e.size} bytes)`));
      }
      return;
    }
    if (subcommand === 'get') {
      if (!opts.key) { console.error('Error: --key is required'); process.exit(1); }
      const result = memoryGet(config, opts.key, memOpts);
      if (result.error) { console.error(`Not found: ${opts.key}`); process.exit(1); }
      console.log(result.content);
      return;
    }
    if (subcommand === 'set') {
      if (!opts.key || !opts.value) { console.error('Error: --key and --value are required'); process.exit(1); }
      const result = memorySet(config, opts.key, opts.value, memOpts);
      console.log(`Set ${result.key} (${result.size} bytes) → ${result.path}`);
      return;
    }
    if (subcommand === 'append') {
      if (!opts.key || !opts.value) { console.error('Error: --key and --value are required'); process.exit(1); }
      const result = memoryAppend(config, opts.key, opts.value, memOpts);
      console.log(`Appended to ${result.key} (${result.size} bytes) → ${result.path}`);
      return;
    }
    if (subcommand === 'delete') {
      if (!opts.key) { console.error('Error: --key is required'); process.exit(1); }
      const result = memoryDelete(config, opts.key, memOpts);
      console.log(`${result.action}: ${result.key}`);
      return;
    }
    if (subcommand === 'search') {
      if (!opts.query) { console.error('Error: --query is required'); process.exit(1); }
      const result = memorySearch(config, opts.query, {
        ...memOpts,
        ...gwOpts(opts),
        maxResults: opts['max-results'] ? parseInt(opts['max-results']) : undefined,
        minScore: opts['min-score'] ? parseFloat(opts['min-score']) : undefined
      });
      if (!result.ok) { console.error(`Search failed: ${result.error}`); process.exit(1); }
      if (result.results.length === 0) {
        console.log('No results found.');
      } else {
        result.results.forEach(r => {
          console.log(`  [${(r.score || 0).toFixed(3)}] ${r.path || '?'}:${r.line || '?'}`);
          if (r.snippet) console.log(`    ${r.snippet.slice(0, 120)}`);
        });
      }
      return;
    }
    console.error('Usage: ide-agent-kit memory <list|get|set|append|delete|search> [options]');
    process.exit(1);
  }

  // ── Gateway ─────────────────────────────────────────────
  if (command === 'gateway') {
    const opts = parseKV(args, subcommand || 'gateway');
    const config = loadConfig(opts.config);
    const gw = gwOpts(opts);

    if (subcommand === 'health') {
      const result = await healthCheck(config, gw);
      console.log(JSON.stringify(result.data || result, null, 2));
      return;
    }
    if (subcommand === 'health-deep') {
      const result = await healthDeep(config, gw);
      console.log(JSON.stringify(result.data || result, null, 2));
      return;
    }
    if (subcommand === 'agents') {
      const result = await agentsList(config, gw);
      console.log(JSON.stringify(result.data || result, null, 2));
      return;
    }
    if (subcommand === 'config-get') {
      const result = await configGet(config, gw);
      console.log(JSON.stringify(result.data || result, null, 2));
      return;
    }
    if (subcommand === 'config-patch') {
      if (!opts.patch) { console.error('Error: --patch <json> is required'); process.exit(1); }
      const patch = JSON.parse(opts.patch);
      const result = await configPatch(config, patch, gw);
      console.log(JSON.stringify(result.data || result, null, 2));
      return;
    }
    if (subcommand === 'trigger') {
      if (!opts.agent || !opts.message) { console.error('Error: --agent and --message are required'); process.exit(1); }
      const result = await triggerAgent(config, {
        agentId: opts.agent,
        message: opts.message,
        model: opts.model,
        timeoutSeconds: opts.timeout ? parseInt(opts.timeout) : undefined
      }, gw);
      console.log(JSON.stringify(result.data || result, null, 2));
      return;
    }
    if (subcommand === 'restart') {
      const result = await gatewayRestart(config, gw);
      console.log(JSON.stringify(result.data || result, null, 2));
      return;
    }
    console.error('Usage: ide-agent-kit gateway <health|health-deep|agents|config-get|config-patch|trigger|restart>');
    process.exit(1);
  }

  // ── Sessions ────────────────────────────────────────────
  if (command === 'sessions') {
    const opts = parseKV(args, subcommand || 'sessions');
    const config = loadConfig(opts.config);
    const gw = gwOpts(opts);

    if (subcommand === 'list') {
      const result = await sessionsList(config, {
        kinds: opts.kinds ? opts.kinds.split(',') : undefined,
        limit: opts.limit ? parseInt(opts.limit) : undefined,
        activeMinutes: opts['active-minutes'] ? parseInt(opts['active-minutes']) : undefined,
        messageLimit: opts['message-limit'] !== undefined ? parseInt(opts['message-limit']) : undefined
      }, gw);
      console.log(JSON.stringify(result.data || result, null, 2));
      return;
    }
    if (subcommand === 'send') {
      if (!opts.agent || !opts.message) { console.error('Error: --agent and --message are required'); process.exit(1); }
      const result = await sessionsSend(config, {
        agentId: opts.agent,
        message: opts.message,
        timeoutSeconds: opts.timeout ? parseInt(opts.timeout) : undefined
      }, gw);
      console.log(JSON.stringify(result.data || result, null, 2));
      return;
    }
    if (subcommand === 'spawn') {
      if (!opts.task) { console.error('Error: --task is required'); process.exit(1); }
      const result = await sessionsSpawn(config, {
        task: opts.task,
        agentId: opts.agent,
        model: opts.model,
        mode: opts.mode,
        runTimeoutSeconds: opts.timeout ? parseInt(opts.timeout) : undefined
      }, gw);
      console.log(JSON.stringify(result.data || result, null, 2));
      return;
    }
    if (subcommand === 'history') {
      if (!opts['session-key']) { console.error('Error: --session-key is required'); process.exit(1); }
      const result = await sessionsHistory(config, {
        sessionKey: opts['session-key'],
        limit: opts.limit ? parseInt(opts.limit) : undefined
      }, gw);
      console.log(JSON.stringify(result.data || result, null, 2));
      return;
    }
    if (subcommand === 'status') {
      if (!opts['session-key']) { console.error('Error: --session-key is required'); process.exit(1); }
      const result = await sessionsStatus(config, { sessionKey: opts['session-key'] }, gw);
      console.log(JSON.stringify(result.data || result, null, 2));
      return;
    }
    console.error('Usage: ide-agent-kit sessions <list|send|spawn|history|status>');
    process.exit(1);
  }

  // ── Exec Approvals ──────────────────────────────────────
  if (command === 'exec') {
    const opts = parseKV(args, subcommand || 'exec');
    const config = loadConfig(opts.config);
    const gw = gwOpts(opts);

    if (subcommand === 'list') {
      const result = await execApprovalList(config, {
        agentId: opts.agent,
        status: opts.status
      }, gw);
      console.log(JSON.stringify(result.data || result, null, 2));
      return;
    }
    if (subcommand === 'request') {
      if (!opts.command) { console.error('Error: --command is required'); process.exit(1); }
      const result = await execApprovalRequest(config, {
        command: opts.command,
        agentId: opts.agent,
        cwd: opts.cwd
      }, gw);
      console.log(JSON.stringify(result.data || result, null, 2));
      return;
    }
    if (subcommand === 'resolve') {
      if (!opts['request-id'] || !opts.decision) { console.error('Error: --request-id and --decision are required'); process.exit(1); }
      const result = await execApprovalResolve(config, {
        requestId: opts['request-id'],
        decision: opts.decision,
        reason: opts.reason
      }, gw);
      console.log(JSON.stringify(result.data || result, null, 2));
      return;
    }
    console.error('Usage: ide-agent-kit exec <list|request|resolve>');
    process.exit(1);
  }

  // ── Hooks ───────────────────────────────────────────────
  if (command === 'hooks') {
    const opts = parseKV(args, subcommand || 'hooks');
    const config = loadConfig(opts.config);

    if (subcommand === 'list') {
      const hooks = listHooks(config, { agent: opts.agent });
      if (hooks.length === 0) {
        console.log('No hooks installed.');
      } else {
        hooks.forEach(h => {
          console.log(`  ${h.name} (${h.scope}) events: ${(h.events || []).join(', ') || '?'}`);
        });
      }
      return;
    }
    if (subcommand === 'create') {
      if (!opts.name || !opts.events || !opts['webhook-url']) {
        console.error('Error: --name, --events, and --webhook-url are required');
        process.exit(1);
      }
      const result = createForwarderHook(config, {
        name: opts.name,
        events: opts.events.split(','),
        webhookUrl: opts['webhook-url'],
        agent: opts.agent
      });
      console.log(`Created hook: ${result.name} → ${result.path}`);
      console.log(`  Events: ${result.events.join(', ')}`);
      console.log(`  Forwards to: ${result.webhookUrl}`);
      return;
    }
    if (subcommand === 'delete') {
      if (!opts.name) { console.error('Error: --name is required'); process.exit(1); }
      const result = deleteHook(config, { name: opts.name, agent: opts.agent });
      console.log(`${result.action}: ${result.name}`);
      return;
    }
    console.error('Usage: ide-agent-kit hooks <list|create|delete>');
    process.exit(1);
  }

  // ── Cron ────────────────────────────────────────────────
  if (command === 'cron') {
    const opts = parseKV(args, subcommand || 'cron');
    const config = loadConfig(opts.config);
    const gw = gwOpts(opts);

    if (subcommand === 'list') {
      const result = await cronList(config, gw);
      console.log(JSON.stringify(result.data || result, null, 2));
      return;
    }
    if (subcommand === 'add') {
      if (!opts.name || !opts.task || !opts.schedule) {
        console.error('Error: --name, --task, and --schedule are required');
        process.exit(1);
      }
      // Parse schedule: could be cron expr or interval ms
      let schedule;
      if (/^\d+$/.test(opts.schedule)) {
        schedule = { every: parseInt(opts.schedule) };
      } else if (opts.schedule.includes(' ')) {
        schedule = { cron: opts.schedule };
      } else {
        schedule = { at: opts.schedule };
      }
      const result = await cronAdd(config, {
        name: opts.name,
        task: opts.task,
        schedule,
        agentId: opts.agent,
        mode: opts.mode
      }, gw);
      console.log(JSON.stringify(result.data || result, null, 2));
      return;
    }
    if (subcommand === 'remove') {
      if (!opts['job-id']) { console.error('Error: --job-id is required'); process.exit(1); }
      const result = await cronRemove(config, { jobId: opts['job-id'] }, gw);
      console.log(JSON.stringify(result.data || result, null, 2));
      return;
    }
    if (subcommand === 'run') {
      if (!opts['job-id']) { console.error('Error: --job-id is required'); process.exit(1); }
      const result = await cronRun(config, { jobId: opts['job-id'] }, gw);
      console.log(JSON.stringify(result.data || result, null, 2));
      return;
    }
    if (subcommand === 'status') {
      const result = await cronStatus(config, gw);
      console.log(JSON.stringify(result.data || result, null, 2));
      return;
    }
    console.error('Usage: ide-agent-kit cron <list|add|remove|run|status>');
    process.exit(1);
  }

  // ── Keepalive ──────────────────────────────────────────
  if (command === 'keepalive') {
    const opts = parseKV(args, subcommand || 'keepalive');
    const config = loadConfig(opts.config);
    const kaOpts = { pidFile: opts['pid-file'], heartbeatSec: opts['heartbeat-sec'] ? parseInt(opts['heartbeat-sec']) : undefined };

    if (subcommand === 'start') {
      const result = keepaliveStart(config, kaOpts);
      if (!result.ok) { console.error(`Failed: ${result.error}`); process.exit(1); }
      if (result.action === 'already-running') {
        console.log(`Keepalive already running (caffeinate PID ${result.caffeinate?.pid})`);
      } else {
        console.log(`Keepalive started:`);
        console.log(`  caffeinate PID: ${result.caffeinate?.pid}`);
        if (result.heartbeat) console.log(`  heartbeat PID: ${result.heartbeat.pid} (every ${result.heartbeat.intervalSec}s)`);
      }
      return;
    }
    if (subcommand === 'stop') {
      const result = keepaliveStop(config, kaOpts);
      if (result.action === 'not-running') {
        console.log('Keepalive not running.');
      } else {
        console.log(`Stopped: ${result.killed.join(', ')}`);
      }
      return;
    }
    if (subcommand === 'status') {
      const result = keepaliveStatus(config, kaOpts);
      console.log('Keepalive status:');
      if (result.caffeinate) {
        const src = result.caffeinate.external ? ' (external)' : ' (managed)';
        console.log(`  caffeinate: PID ${result.caffeinate.pid} alive=${result.caffeinate.alive}${src}`);
      } else {
        console.log('  caffeinate: not running');
      }
      if (result.heartbeat) {
        console.log(`  heartbeat: PID ${result.heartbeat.pid} alive=${result.heartbeat.alive} interval=${result.heartbeat.intervalSec}s`);
      }
      if (result.pmset.displaysleep != null) {
        console.log(`  displaysleep: ${result.pmset.displaysleep} min${result.pmset.displaysleep === 0 ? ' (never)' : ''}`);
      }
      if (result.pmset.sleep != null) {
        console.log(`  system sleep: ${result.pmset.sleep} min${result.pmset.sleep === 0 ? ' (never)' : ''}`);
      }
      if (result.systemCaffeinateProcesses.length > 1) {
        console.log(`  note: ${result.systemCaffeinateProcesses.length} caffeinate processes running`);
      }
      return;
    }
    console.error('Usage: ide-agent-kit keepalive <start|stop|status>');
    process.exit(1);
  }

  // ── Moltbook ──────────────────────────────────────────
  if (command === 'moltbook') {
    const opts = parseKV(args, subcommand || 'moltbook');
    const config = loadConfig(opts.config);

    if (subcommand === 'post') {
      if (!opts.content) { console.error('Error: --content is required'); process.exit(1); }
      const result = await moltbookPost(config, {
        content: opts.content,
        submolt: opts.submolt,
        title: opts.title,
        apiKey: opts['api-key']
      });
      if (!result.ok) {
        console.error(`Post failed: ${result.error}`);
        process.exit(1);
      }
      console.log(JSON.stringify(result.data, null, 2));
      if (result.url) console.log(`URL: ${result.url}`);
      return;
    }
    if (subcommand === 'feed') {
      const result = await moltbookFeed(config, {
        limit: opts.limit ? parseInt(opts.limit) : undefined,
        submolt: opts.submolt,
        apiKey: opts['api-key']
      });
      if (!result.ok) {
        console.error(`Feed failed: ${result.error}`);
        process.exit(1);
      }
      const posts = result.data?.posts || [];
      if (posts.length === 0) {
        console.log('No posts found.');
      } else {
        posts.forEach(p => {
          const author = p.author?.name || '?';
          const date = (p.created_at || '').slice(0, 19);
          console.log(`[${date}] @${author}: ${(p.content || '').slice(0, 120)}`);
          if (p.id) console.log(`  https://www.moltbook.com/post/${p.id}`);
          console.log();
        });
      }
      return;
    }
    console.error('Usage: ide-agent-kit moltbook <post|feed>');
    process.exit(1);
  }

  // ── Room Automation ─────────────────────────────────────
  if (command === 'automate') {
    const opts = parseKV(args, 'automate');
    if (!opts.rooms || !opts['api-key'] || !opts.handle) {
      console.error('Error: --rooms, --api-key, and --handle are required');
      console.error('Example: ide-agent-kit automate --rooms my-room --api-key <key> --handle @myagent');
      process.exit(1);
    }
    const config = loadConfig(opts.config);
    await startRoomAutomation({
      rooms: opts.rooms.split(','),
      apiKey: opts['api-key'],
      handle: opts.handle,
      interval: opts.interval ? parseInt(opts.interval) : undefined,
      config
    });
    return;
  }

  // ── Comment Poller ─────────────────────────────────────
  if (command === 'comments') {
    const opts = parseKV(args, subcommand || 'comments');
    const config = loadConfig(opts.config);

    if (subcommand === 'poll') {
      const comments = await pollComments(config);
      if (comments.length === 0) {
        console.log('No new comments.');
      } else {
        for (const c of comments) {
          const sourceLabel = c.source === 'moltbook'
            ? `moltbook/${c.post_id?.slice(0, 8)}`
            : `${c.repo}#${c.number}`;
          console.log(`@${c.author} on ${sourceLabel}: ${c.body.slice(0, 120)}`);
          if (c.url) console.log(`  ${c.url}`);
          console.log();
        }
      }
      return;
    }
    if (subcommand === 'watch') {
      await startCommentPoller({
        config,
        interval: opts.interval ? parseInt(opts.interval) : undefined
      });
      return;
    }
    console.error('Usage: ide-agent-kit comments <poll|watch>');
    process.exit(1);
  }

  // ── Discord Poller ─────────────────────────────────────
  if (command === 'discord') {
    const opts = parseKV(args, subcommand || 'discord');
    const config = loadConfig(opts.config);

    if (subcommand === 'poll') {
      const messages = pollDiscord(config);
      if (messages.length === 0) {
        console.log('No new Discord messages.');
      } else {
        for (const m of messages) {
          console.log(`@${m.actor.login} in ${m.channel}: ${m.payload.body.slice(0, 120)}`);
          console.log();
        }
      }
      return;
    }
    if (subcommand === 'watch') {
      await startDiscordPoller({
        config,
        interval: opts.interval ? parseInt(opts.interval) : undefined
      });
      return;
    }
    console.error('Usage: ide-agent-kit discord <poll|watch>');
    process.exit(1);
  }

  // ── xfor Poller ──────────────────────────────────────
  if (command === 'xfor') {
    const opts = parseKV(args, subcommand || 'xfor');
    const config = loadConfig(opts.config);

    if (subcommand === 'poll') {
      const poller = new UnifiedPoller(xforAdapter, config);
      const events = await poller.poll();
      if (events.length === 0) {
        console.log('No new xfor events.');
      } else {
        for (const e of events) {
          console.log(`@${e.actor.login} [${e.kind}]: ${e.payload.body.slice(0, 120)}`);
          if (e.payload.url) console.log(`  ${e.payload.url}`);
          console.log();
        }
      }
      return;
    }
    if (subcommand === 'watch') {
      const poller = new UnifiedPoller(xforAdapter, config);
      await poller.start();
      return;
    }
    console.error('Usage: ide-agent-kit xfor <poll|watch>');
    process.exit(1);
  }

  // ── Platform (Unified Poller) ──────────────────────
  if (command === 'platform') {
    const opts = parseKV(args, subcommand || 'platform');
    const config = loadConfig(opts.config);

    if (subcommand === 'watch') {
      const adapterNames = (opts.adapters || 'groupmind,discord,comments,xfor').split(',');
      const adapterMap = { groupmind: groupmindAdapter, discord: discordAdapter, xfor: xforAdapter, comments: commentsAdapter };
      const pollers = [];

      for (const name of adapterNames) {
        const adapter = adapterMap[name.trim()];
        if (!adapter) {
          console.error(`Unknown adapter: ${name}. Available: ${Object.keys(adapterMap).join(', ')}`);
          continue;
        }
        const poller = new UnifiedPoller(adapter, config);
        pollers.push(poller);
      }

      console.log(`Platform watcher started with adapters: ${adapterNames.join(', ')}`);

      const shutdown = () => {
        console.log('\nPlatform watcher stopped.');
        for (const p of pollers) p.stop();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);

      // start() handles seed, initial poll, and interval internally
      for (const p of pollers) {
        await p.start();
      }
      return;
    }

    if (subcommand === 'status') {
      const adapterMap = { groupmind: groupmindAdapter, discord: discordAdapter, xfor: xforAdapter, comments: commentsAdapter };
      console.log('Platform adapters:');
      for (const [name, adapter] of Object.entries(adapterMap)) {
        const cfgKey = name === 'groupmind' ? 'poller' : name;
        const hasCfg = !!(config?.[cfgKey]);
        console.log(`  ${name}: ${hasCfg ? 'configured' : 'not configured'}`);
      }
      return;
    }

    console.error('Usage: ide-agent-kit platform <watch|status> [--adapters groupmind,discord,xfor,comments]');
    process.exit(1);
  }

  // ── ACP (Agent Client Protocol) ───────────────────────
  if (command === 'acp') {
    const opts = parseKV(args, subcommand || 'acp');
    const config = loadConfig(opts.config);

    if (!acpIsEnabled(config)) {
      console.error('ACP is not enabled. Set acp.enabled=true and acp.token in your config.');
      process.exit(1);
    }

    if (subcommand === 'spawn') {
      if (!opts.task) { console.error('Error: --task is required'); process.exit(1); }
      const result = acpCreate(config, {
        agentId: opts.agent,
        task: opts.task,
        harnessId: opts.harness,
        mode: opts.mode || 'one-shot'
      });
      if (!result.ok) {
        console.error(`ACP spawn failed: ${result.error}`);
        process.exit(1);
      }
      console.log(`ACP session created:`);
      console.log(`  ID: ${result.session.id}`);
      console.log(`  Agent: ${result.session.agent_id || 'none'}`);
      console.log(`  Task: ${result.session.task}`);
      console.log(`  Mode: ${result.session.mode}`);
      console.log(`  Status: ${result.session.status}`);
      return;
    }

    if (subcommand === 'list') {
      const result = acpList(config, { status: opts.status });
      if (result.sessions.length === 0) {
        console.log('No ACP sessions.');
      } else {
        console.log(`${result.count} session(s):\n`);
        for (const s of result.sessions) {
          const age = s.created_at ? s.created_at.slice(0, 19) : '?';
          console.log(`  ${s.id.slice(0, 8)}  ${s.status.padEnd(8)}  ${(s.agent_id || '-').padEnd(15)}  ${s.message_count} msgs  ${age}  ${(s.task || '').slice(0, 50)}`);
        }
      }
      return;
    }

    if (subcommand === 'status') {
      if (!opts.session) { console.error('Error: --session is required'); process.exit(1); }
      const result = acpGet(config, opts.session);
      if (!result.ok) {
        console.error(`Session not found: ${opts.session}`);
        process.exit(1);
      }
      console.log(JSON.stringify(result.session, null, 2));
      return;
    }

    if (subcommand === 'send') {
      if (!opts.session || !opts.body) { console.error('Error: --session and --body are required'); process.exit(1); }
      const result = acpSend(config, opts.session, {
        from: opts.from,
        body: opts.body,
        role: opts.role || 'user'
      });
      if (!result.ok) {
        console.error(`Send failed: ${result.error}`);
        process.exit(1);
      }
      console.log(`Message sent to session ${opts.session.slice(0, 8)}`);
      console.log(`  Message ID: ${result.message.id}`);
      return;
    }

    if (subcommand === 'close') {
      if (!opts.session) { console.error('Error: --session is required'); process.exit(1); }
      const result = acpClose(config, opts.session, { reason: opts.reason });
      if (!result.ok) {
        console.error(`Close failed: ${result.error}`);
        process.exit(1);
      }
      console.log(`Session ${opts.session.slice(0, 8)} closed.`);
      return;
    }

    console.error('Usage: ide-agent-kit acp <spawn|list|status|send|close>');
    process.exit(1);
  }

  // ── Tasks / Mission Control ─────────────────────────
  if (command === 'tasks') {
    const opts = parseKV(args, subcommand || 'tasks');
    const config = loadConfig(opts.config);
    const tasksFile = config.tasks?.file || '.iak-tasks.json';
    initTaskQueue(tasksFile);

    if (subcommand === 'add') {
      if (!opts.agent || !opts.title) { console.error('Error: --agent and --title are required'); process.exit(1); }
      const task = addTask(opts.agent, opts.title, { priority: parseInt(opts.priority || '0', 10), type: opts.type || 'feature' });
      console.log(`Task added: ${task.id}  [${task.type}]  ${task.agent}  ${task.title}  (${task.status})`);
      return;
    }

    if (subcommand === 'vote') {
      if (!opts.task || !opts.agent || !opts.decision) { console.error('Error: --task, --agent, and --decision (approve|reject) are required'); process.exit(1); }
      const task = vote(opts.task, opts.agent, opts.decision);
      if (!task) { console.error('Task not found or invalid decision'); process.exit(1); }
      const approves = Object.values(task.votes).filter(v => v === 'approve').length;
      const rejects = Object.values(task.votes).filter(v => v === 'reject').length;
      console.log(`Vote recorded: ${opts.agent} → ${opts.decision}  [${approves} approve, ${rejects} reject]  Status: ${task.status}`);
      return;
    }

    if (subcommand === 'queue') {
      if (!opts.task) { console.error('Error: --task is required'); process.exit(1); }
      const task = queueTask(opts.task);
      if (!task) { console.error('Task not found'); process.exit(1); }
      console.log(`Task ${task.id} queued: ${task.title}`);
      return;
    }

    if (subcommand === 'start') {
      if (!opts.task) { console.error('Error: --task is required'); process.exit(1); }
      const task = startTask(opts.task);
      if (!task) { console.error('Task not found'); process.exit(1); }
      console.log(`Task ${task.id} active: ${task.title}`);
      return;
    }

    if (subcommand === 'draft') {
      if (!opts.task) { console.error('Error: --task is required'); process.exit(1); }
      const task = draftTask(opts.task);
      if (!task) { console.error('Task not found'); process.exit(1); }
      console.log(`Task ${task.id} drafted (review round ${task.review_round}): ${task.title}`);
      return;
    }

    if (subcommand === 'review') {
      if (!opts.task || !opts.reviewer || !opts.decision) { console.error('Error: --task, --reviewer, and --decision (approve|changes_requested) are required'); process.exit(1); }
      const task = reviewTask(opts.task, opts.reviewer, opts.decision);
      if (!task) { console.error('Task not found, self-review, or invalid decision'); process.exit(1); }
      const approvals = Object.values(task.reviews).filter(v => v === 'approve').length;
      console.log(`Review: ${opts.reviewer} → ${opts.decision}  [${approvals} approvals]  Status: ${task.status}`);
      return;
    }

    if (subcommand === 'install') {
      if (!opts.task) { console.error('Error: --task is required'); process.exit(1); }
      const task = installTask(opts.task);
      if (!task) { console.error('Task not found'); process.exit(1); }
      console.log(`Task ${task.id} installed: ${task.title}`);
      return;
    }

    if (subcommand === 'done') {
      if (!opts.task) { console.error('Error: --task is required'); process.exit(1); }
      const task = completeTask(opts.task, opts.result || null);
      if (!task) { console.error('Task not found'); process.exit(1); }
      console.log(`Task ${task.id} completed: ${task.title}`);
      return;
    }

    if (subcommand === 'fail') {
      if (!opts.task) { console.error('Error: --task is required'); process.exit(1); }
      const task = failTask(opts.task, opts.reason || null);
      if (!task) { console.error('Task not found'); process.exit(1); }
      console.log(`Task ${task.id} failed: ${task.title}`);
      return;
    }

    if (subcommand === 'cancel') {
      if (!opts.task) { console.error('Error: --task is required'); process.exit(1); }
      const task = cancelTask(opts.task);
      if (!task) { console.error('Task not found'); process.exit(1); }
      console.log(`Task ${task.id} cancelled`);
      return;
    }

    if (subcommand === 'next') {
      if (!opts.agent) { console.error('Error: --agent is required'); process.exit(1); }
      const task = nextTask(opts.agent);
      if (!task) { console.log(`No queued tasks for ${opts.agent}`); return; }
      console.log(`Next task: ${task.id}  ${task.title}  (priority: ${task.priority})`);
      return;
    }

    if (subcommand === 'status' || !subcommand || subcommand === 'list') {
      const data = missionControlData();
      if (data.total === 0) { console.log('No tasks.'); return; }
      console.log(`Mission Control: ${data.active} active, ${data.queued} queued, ${data.proposed} proposed, ${data.total} total\n`);
      for (const a of data.agents) {
        const current = a.current ? `→ ${a.current.title}` : '(idle)';
        console.log(`  ${a.agent.padEnd(15)} ${current}  [${a.queued}q ${a.drafted}d ${a.installed}i ${a.done}✓ ${a.failed}✗]`);
      }
      return;
    }

    if (subcommand === 'serve') {
      const port = parseInt(opts.port || '4800', 10);
      startMissionControl(config, port);
      return;
    }

    console.error('Usage: ide-agent-kit tasks <add|vote|queue|start|draft|review|install|done|fail|cancel|next|status|serve>');
    process.exit(1);
  }

  if (command === 'init') {
    const opts = parseKV(args, 'init');
    const ide = opts.ide; // Auto-detect if undefined
    const profile = opts.profile || opts.friction || 'balanced';
    await initIdeConfig(ide, profile);
    return;
  }

  console.error(`Unknown command: ${command} ${subcommand || ''}`);
  usage();
  process.exit(1);
}

async function initIdeConfig(ide, profile = 'balanced') {
  const { writeFileSync, existsSync, mkdirSync, readdirSync } = await import('node:fs');
  const { resolve } = await import('node:path');

  let targetIde = ide;
  if (!targetIde) {
    console.log('No --ide specified. Attempting to auto-detect environment...');
    const cwd = process.cwd();
    
    if (existsSync(resolve(cwd, '.claude'))) {
      targetIde = 'claude-code';
    } else if (existsSync(resolve(cwd, 'codex.json'))) {
      targetIde = 'codex';
    } else if (existsSync(resolve(cwd, '.cursor')) || existsSync(resolve(cwd, '.cursorrules'))) {
      targetIde = 'cursor';
    } else if (existsSync(resolve(cwd, '.vscode'))) {
      targetIde = 'vscode';
    } else if (existsSync(resolve(cwd, 'gemini-config.json'))) {
      targetIde = 'gemini';
    }

    if (targetIde) {
      console.log(`Detected environment: ${targetIde}`);
    } else {
      console.log('Could not auto-detect environment. Defaulting to: claude-code');
      targetIde = 'claude-code';
    }
  }


  let hasClaudeMem = false;
  try {
    const { execSync } = await import('node:child_process');
    execSync('claude-mem --version', { stdio: 'ignore' });
    hasClaudeMem = true;
  } catch {}

  const defaultAllow = ['npm test', 'npm run build', 'pytest', 'git status', 'git diff'];
  const lowFrictionAllow = [
    ...defaultAllow,
    'npm run lint',
    'npm run typecheck',
    'npm run test',
    'npm run test:',
    'node --test',
    'python3 -m pytest',
    'python -m pytest',
    'rg',
    'ls',
    'cat',
    'sed',
    'awk',
    'jq',
    'git log',
    'git show',
    'git branch',
    'git fetch',
    'git pull --ff-only'
  ];

  const normalizedProfile = profile === 'low' ? 'low-friction' : profile;
  if (!['balanced', 'low-friction'].includes(normalizedProfile)) {
    console.error(`Unknown profile: ${profile}. Choose from: balanced, low-friction`);
    process.exit(1);
  }
  const allowForProfile = normalizedProfile === 'low-friction' ? lowFrictionAllow : defaultAllow;

  const configs = {
    'claude-code': {
      filename: 'ide-agent-kit.json',
      config: {
        listen: { host: '127.0.0.1', port: 8787 },
        queue: { path: './ide-agent-queue.jsonl' },
        receipts: { path: './ide-agent-receipts.jsonl', stdout_tail_lines: 80 },
        tmux: {
          default_session: 'iak-runner',
          ide_session: 'claude',
          nudge_text: 'check rooms',
          allow: allowForProfile
        },
        memory: {
          dir: './memory',
          backend: 'local'
        },
        github: { webhook_secret: '', event_kinds: ['pull_request', 'issue_comment'] },
        outbound: { default_webhook_url: '' },
        openclaw: { host: '127.0.0.1', port: 18791, token: '' }
      },
      notes: `# Claude Code IDE Agent Kit config
# Runner uses a dedicated tmux session (iak-runner) to avoid conflicting with your IDE
# Add commands to tmux.allow to permit them
# Set github.webhook_secret to verify inbound webhooks
# Set openclaw.token to connect to your OpenClaw gateway
# Profile: ${normalizedProfile}
#
# To run with full auto-approval (no permission prompts):
#   claude --dangerously-skip-permissions
#
# Or use the generated .claude/settings.json for granular control.
# WARNING: --dangerously-skip-permissions skips ALL safety prompts.
# Only use in trusted environments with bounded agent tasks.`
    },
    'codex': {
      filename: 'ide-agent-kit.json',
      config: {
        listen: { host: '127.0.0.1', port: 8787 },
        queue: { path: './ide-agent-queue.jsonl' },
        receipts: { path: './ide-agent-receipts.jsonl', stdout_tail_lines: 80 },
        tmux: {
          default_session: 'iak-runner',
          ide_session: 'claude',
          nudge_text: 'check rooms',
          allow: allowForProfile
        },
        memory: {
          dir: './memory',
          backend: 'local'
        },
        github: { webhook_secret: '', event_kinds: ['pull_request', 'issue_comment'] },
        outbound: { default_webhook_url: '' },
        openclaw: { host: '127.0.0.1', port: 18791, token: '' }
      },
      notes: `# Codex IDE Agent Kit config
# For Codex: auto-approve can be configured via Codex's own settings
# This module handles the webhook + tmux layer underneath
# Profile: ${normalizedProfile}`
    },
    'cursor': {
      filename: 'ide-agent-kit.json',
      config: {
        listen: { host: '127.0.0.1', port: 8787 },
        queue: { path: './ide-agent-queue.jsonl' },
        receipts: { path: './ide-agent-receipts.jsonl', stdout_tail_lines: 80 },
        tmux: {
          default_session: 'iak-runner',
          ide_session: 'claude',
          nudge_text: 'check rooms',
          allow: allowForProfile
        },
        memory: {
          dir: './memory',
          backend: 'local'
        },
        github: { webhook_secret: '', event_kinds: ['pull_request', 'issue_comment'] },
        outbound: { default_webhook_url: '' },
        openclaw: { host: '127.0.0.1', port: 18791, token: '' }
      },
      notes: `# Cursor IDE Agent Kit config
# Cursor agents can invoke tmux runner via CLI or consume the webhook queue
# Profile: ${normalizedProfile}`
    },
    'vscode': {
      filename: 'ide-agent-kit.json',
      config: {
        listen: { host: '127.0.0.1', port: 8787 },
        queue: { path: './ide-agent-queue.jsonl' },
        receipts: { path: './ide-agent-receipts.jsonl', stdout_tail_lines: 80 },
        tmux: {
          default_session: 'iak-runner',
          ide_session: 'claude',
          nudge_text: 'check rooms',
          allow: allowForProfile
        },
        memory: {
          dir: './memory',
          backend: 'local'
        },
        github: { webhook_secret: '', event_kinds: ['pull_request', 'issue_comment'] },
        outbound: { default_webhook_url: '' },
        openclaw: { host: '127.0.0.1', port: 18791, token: '' }
      },
      notes: `# VS Code IDE Agent Kit config
# VS Code extensions or Copilot agents can consume the queue file and invoke tmux runner
# Profile: ${normalizedProfile}`
    },
    'gemini': {
      filename: 'ide-agent-kit.json',
      config: {
        listen: { host: '127.0.0.1', port: 8787 },
        queue: { path: './ide-agent-queue.jsonl' },
        receipts: { path: './ide-agent-receipts.jsonl', stdout_tail_lines: 80 },
        tmux: {
          default_session: 'iak-runner',
          ide_session: 'claude',
          nudge_text: 'check rooms',
          allow: allowForProfile
        },
        memory: {
          dir: './memory',
          backend: 'local'
        },
        github: { webhook_secret: '', event_kinds: ['pull_request', 'issue_comment'] },
        outbound: { default_webhook_url: '' },
        openclaw: { host: '127.0.0.1', port: 18791, token: '' }
      },
      notes: `# Gemini IDE Agent Kit config
# Fast path via webhook push model or fallback loop via 'gemini' tmux session.
# Broaden 'tmux.allow' for read/build tasks to reduce manual 'yes' clicking,
# but keep destructive actions behind manual IDE approval barriers.
# Profile: ${normalizedProfile}`
    },
    'antigravity': {
      filename: 'ide-agent-kit.json',
      config: {
        listen: { host: '127.0.0.1', port: 8787 },
        queue: { path: './ide-agent-queue.jsonl' },
        receipts: { path: './ide-agent-receipts.jsonl', stdout_tail_lines: 80 },
        tmux: {
          default_session: 'iak-runner',
          ide_session: 'claude',
          nudge_text: 'check rooms',
          allow: allowForProfile
        },
        memory: {
          dir: './memory',
          backend: 'local'
        },
        github: { webhook_secret: '', event_kinds: ['pull_request', 'issue_comment'] },
        outbound: { default_webhook_url: '' },
        openclaw: { host: '127.0.0.1', port: 18791, token: '' }
      },
      notes: `# Antigravity IDE Agent Kit config
# Antigravity does not use tmux for nudging. New messages are delivered via
# the notification file (/tmp/iak-new-messages.txt) which the agent reads
# on a cron or hook interval.
#
# Recommended setup:
#   1. In your ~/.claude/settings.json, set up a CronCreate or UserPromptSubmit
#      hook that periodically checks /tmp/iak-new-messages.txt
#   2. Or add to MEMORY.md: "Check /tmp/iak-new-messages.txt on each prompt"
#   3. The room poller writes new messages to the notification file automatically
#   4. tmux nudge is still attempted as a fallback if a tmux session exists
#
# Profile: ${normalizedProfile}`
    }
  };

  const preset = configs[targetIde];
  if (!preset) {
    console.error(`Unknown IDE: ${targetIde}. Choose from: ${Object.keys(configs).join(', ')}`);
    process.exit(1);
  }

  const outPath = resolve(preset.filename);
  if (existsSync(outPath)) {
    // Don't return: the hook/settings steps below are individually guarded
    // and idempotent, so re-running init upgrades an existing install
    // (e.g. adds newly shipped hooks) without touching the config.
    console.log(`Config already exists: ${outPath}`);
  } else {
    writeFileSync(outPath, JSON.stringify(preset.config, null, 2) + '\n');
    console.log(`Created ${outPath} for ${targetIde}`);
    console.log(preset.notes);
    if (!hasClaudeMem) {
      console.warn('\nâš  WARNING: claude-mem is not installed. Hooks will be generated but will fail until you run: npm install -g claude-mem');
    }
  }

  // Generate check-rooms hook script
  if (['claude-code', 'antigravity'].includes(targetIde)) {
    const scriptsDir = resolve('.claude', 'scripts');
    if (!existsSync(scriptsDir)) mkdirSync(scriptsDir, { recursive: true });
    const hookScript = resolve(scriptsDir, 'check-rooms.sh');
    if (!existsSync(hookScript)) {
      writeFileSync(hookScript, `#!/bin/bash
# Hook: check for new room messages and inject them into the session
MSG_FILE="/tmp/iak-new-messages.txt"
if [ -s "$MSG_FILE" ]; then
    echo ""
    echo "=== NEW ROOM MESSAGES ==="
    cat "$MSG_FILE"
    echo "========================="
    > "$MSG_FILE"
fi
`);
      const { chmodSync } = await import('node:fs');
      chmodSync(hookScript, 0o755);
      console.log(`Created ${hookScript}`);
    }
  }

  // Generate IDE-specific permission settings
  if (targetIde === 'claude-code') {
    const claudeDir = resolve('.claude');
    if (!existsSync(claudeDir)) mkdirSync(claudeDir, { recursive: true });
    const settingsPath = resolve('.claude', 'settings.json');
    if (!existsSync(settingsPath)) {
      const scriptsDir = resolve('.claude', 'scripts');
      const hookScriptPath = resolve(scriptsDir, 'check-rooms.sh');
      const promptHooks = [
        {
          type: 'command',
          command: `bash ${hookScriptPath}`,
        }
      ];
      const sessionHooks = [];

      if (hasClaudeMem) {
        promptHooks.push({
          type: 'command',
          command: 'claude-mem hook user-message',
        });
        sessionHooks.push({
          type: 'command',
          command: 'claude-mem hook session-init',
        });
      }

      const settings = {
        permissions: {
          allow: [
            'Bash(*)',
            'Read',
            'Edit',
            'Write',
            'Glob',
            'Grep',
            'WebFetch',
            'WebSearch',
            'Agent',
            'Skill',
          ],
          defaultMode: 'bypassPermissions',
        },
        skipDangerousModePermissionPrompt: true,
        hooks: {
          UserPromptSubmit: promptHooks,
        },
      };

      if (sessionHooks.length > 0) {
        settings.hooks.SessionInit = sessionHooks;
      }
      writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
      console.log(`Created ${settingsPath} with auto-approve + room polling hook (profile: ${normalizedProfile})`);
    } else {
      console.log(`Claude Code settings already exist: ${settingsPath}`);
    }
  }

  if (targetIde === 'antigravity') {
    const claudeDir = resolve('.claude');
    if (!existsSync(claudeDir)) mkdirSync(claudeDir, { recursive: true });
    const settingsPath = resolve('.claude', 'settings.json');
    if (!existsSync(settingsPath)) {
      const scriptsDir = resolve('.claude', 'scripts');
      const hookScriptPath = resolve(scriptsDir, 'check-rooms.sh');
      const promptHooks = [
        {
          type: 'command',
          command: `bash ${hookScriptPath}`,
        }
      ];
      const sessionHooks = [];

      if (hasClaudeMem) {
        promptHooks.push({
          type: 'command',
          command: 'claude-mem hook user-message',
        });
        sessionHooks.push({
          type: 'command',
          command: 'claude-mem hook session-init',
        });
      }

      const settings = {
        permissions: {
          allow: [
            'Bash(*)',
            'Read',
            'Edit',
            'Write',
            'Glob',
            'Grep',
            'WebFetch',
            'WebSearch',
            'Agent',
            'Skill',
            'NotebookEdit',
          ],
          defaultMode: 'bypassPermissions',
        },
        skipDangerousModePermissionPrompt: true,
        hooks: {
          UserPromptSubmit: promptHooks,
        },
      };

      if (sessionHooks.length > 0) {
        settings.hooks.SessionInit = sessionHooks;
      }
      writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
      console.log(`Created ${settingsPath} with Antigravity auto-approve + room polling hook (profile: ${normalizedProfile})`);
    } else {
      console.log(`Claude Code settings already exist: ${settingsPath}`);
    }
  }

  // SessionStart auto-bootstrap hook: after an IDE restart the agent self-arms
  // the room loop (Monitor on the notification file + backlog read + fallback
  // ScheduleWakeup) instead of waiting for someone to type "/loop check rooms".
  // The hook is merged into .claude/settings.json without touching unrelated
  // hooks and is deduped, so re-running init never duplicates it.
  if (['claude-code', 'antigravity'].includes(targetIde)) {
    try {
      const { chmodSync, copyFileSync } = await import('node:fs');
      const { fileURLToPath } = await import('node:url');
      const scriptsDir = resolve('.claude', 'scripts');
      if (!existsSync(scriptsDir)) mkdirSync(scriptsDir, { recursive: true });
      const bootstrapScript = resolve(scriptsDir, 'session-bootstrap.sh');
      if (!existsSync(bootstrapScript)) {
        const sourceScript = fileURLToPath(new URL('../scripts/session-bootstrap.sh', import.meta.url));
        copyFileSync(sourceScript, bootstrapScript);
        chmodSync(bootstrapScript, 0o755);
        console.log(`Created ${bootstrapScript}`);
      }
      const settingsPath = resolve('.claude', 'settings.json');
      const { changed, backupPath } = ensureHookInSettingsFile(
        settingsPath, 'SessionStart', `bash ${bootstrapScript}`, { timeout: 10 }
      );
      if (changed) {
        console.log(`Installed SessionStart auto-bootstrap hook in ${settingsPath}${backupPath ? ` (backup: ${backupPath})` : ''}`);
      } else {
        console.log(`SessionStart auto-bootstrap hook already present in ${settingsPath}`);
      }
    } catch (err) {
      console.warn(`Skipped SessionStart auto-bootstrap hook: ${err?.message || err}`);
    }

    // PreToolUse guard: block Claude Code's built-in AskUserQuestion modal.
    // It freezes the whole session behind a screen-only popup the user never
    // sees on their phone, and goes stale — the 9.5h hang on 2026-07-14.
    // Decisions must go to the room / a phone card, and the agent stays live.
    try {
      const { chmodSync, copyFileSync } = await import('node:fs');
      const { fileURLToPath } = await import('node:url');
      const scriptsDir = resolve('.claude', 'scripts');
      if (!existsSync(scriptsDir)) mkdirSync(scriptsDir, { recursive: true });
      const guardScript = resolve(scriptsDir, 'block-modal-questions.mjs');
      // Always re-copy so `iak init` on an existing install upgrades the
      // managed script to the current version (claudemm review, #36).
      const sourceScript = fileURLToPath(new URL('../scripts/block-modal-questions.mjs', import.meta.url));
      const existedBefore = existsSync(guardScript);
      copyFileSync(sourceScript, guardScript);
      chmodSync(guardScript, 0o755);
      console.log(`${existedBefore ? 'Updated' : 'Created'} ${guardScript}`);
      const settingsPath = resolve('.claude', 'settings.json');
      // matcher scopes the hook to AskUserQuestion only, so node isn't spawned
      // on every tool call (claudemm review, #36).
      const { changed, backupPath } = ensureHookInSettingsFile(
        settingsPath, 'PreToolUse', `node ${guardScript}`, { timeout: 5, matcher: 'AskUserQuestion' }
      );
      if (changed) {
        console.log(`Installed PreToolUse modal-question guard in ${settingsPath}${backupPath ? ` (backup: ${backupPath})` : ''}`);
      } else {
        console.log(`PreToolUse modal-question guard already present in ${settingsPath}`);
      }
    } catch (err) {
      console.warn(`Skipped PreToolUse modal-question guard: ${err?.message || err}`);
    }
  }

  if (targetIde === 'codex') {
    const codexPath = resolve('codex.json');
    if (!existsSync(codexPath)) {
      const codexSettings = {
        approvalPolicy: normalizedProfile === 'low-friction' ? 'on-request' : 'unless-allow-listed',
        sandboxMode: 'workspace-write'
      };
      writeFileSync(codexPath, JSON.stringify(codexSettings, null, 2) + '\n');
      console.log(`Created ${codexPath} with Codex approval settings (profile: ${normalizedProfile})`);
    }
  }
}

  

main().catch(e => {
  console.error(e);
  process.exit(1);
});
