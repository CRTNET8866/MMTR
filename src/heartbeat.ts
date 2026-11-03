/* ============================================================================
 * 主动开口心跳 (heartbeat.ts)
 *
 * 记忆库本身不主动说话。这一步补上：即使那个会话此刻没被打开（agent 是冷的），
 * 也让她能自己先开口。
 *
 * 做法：记忆库服务常驻，自己找到 DSH 的 web 端口，走宿主的 RPC 把一条
 * user 角色的 framing 投进目标会话，会话被唤醒后就会跑一轮并留下她的回复。
 * 用户下次打开那个会话，就会看见她早就说过了。
 *
 * 为什么不在桥插件里做：桥插件只在会话活着时存在；会话冷掉，定时器也没了。
 * ==========================================================================*/

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { MMTRConfig } from './config.ts';

export interface DshSession {
  sessionId: string;
  updatedAt: number;
  running: boolean;
  blank: boolean;
  title: string;
  cwd: string;
  agentPreset: string | null;
  turns: number;
}

export interface HeartbeatState {
  lastSpokeAt: number;
  dayKey: string;
  countToday: number;
}

export interface HeartbeatResult {
  ok: boolean;
  spoke: boolean;
  reason: string;
  port: number;
  sessionId: string | null;
  idleMinutes: number;
}

let cachedPort = 0;
let cachedPortAt = 0;
const PORT_TTL_MS = 10 * 60 * 1000;

/** DSH 的 web 端口是随机分配的：从 node 进程的监听端口反查。默认只支持 Windows。 */
export function discoverDshPort(configuredPort = 0): number {
  if (configuredPort > 0) return configuredPort;
  const now = Date.now();
  if (cachedPort > 0 && now - cachedPortAt < PORT_TTL_MS) return cachedPort;
  if (process.platform !== 'win32') return 0;
  try {
    const ps =
      "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | " +
      "Where-Object { $_.CommandLine -like '*@deepseek-ai\\dsh\\lib\\bin.js*' } | " +
      'ForEach-Object { $_.ProcessId }';
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      encoding: 'utf8',
      timeout: 15000,
    });
    const pids = out
      .split(/\s+/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (pids.length === 0) return 0;
    const net = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', timeout: 15000 });
    for (const line of net.split(/\r?\n/)) {
      if (!line.includes('LISTENING')) continue;
      const parts = line.trim().split(/\s+/);
      const local = parts[1] || '';
      const pid = Number(parts[4]);
      if (!pids.includes(pid)) continue;
      const m = /:(\d+)$/.exec(local);
      if (!m) continue;
      const port = Number(m[1]);
      if (port > 0) {
        cachedPort = port;
        cachedPortAt = now;
        return port;
      }
    }
  } catch {
    return 0;
  }
  return 0;
}

/** Windows 和 POSIX 的路径写法混着来，统一成小写斜杠再比。 */
function normalizePath(path: string): string {
  return String(path || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

async function rpc(port: number, method: string, payload: Record<string, unknown>): Promise<unknown> {
  const url = 'http://localhost:' + port + '/api/' + method;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method, payload }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(method + ' HTTP ' + res.status);
  const json = (await res.json()) as { result?: { ok?: boolean; value?: unknown; error?: unknown } };
  if (!json.result) throw new Error(method + ' 没有 result');
  if (json.result.ok !== true) throw new Error(method + ' 失败: ' + JSON.stringify(json.result.error));
  return json.result.value;
}

export async function listDshSessions(port: number, config: MMTRConfig): Promise<DshSession[]> {
  const value = (await rpc(port, 'session.list', {})) as { items?: unknown[] } | null;
  const items = (value && Array.isArray(value.items) ? value.items : []) as Record<string, unknown>[];
  const wantCwd = normalizePath(config.heartbeat.workspacePath);
  const out: DshSession[] = [];
  for (const raw of items) {
    const cwd = String(raw.cwd || '');
    if (normalizePath(cwd) !== wantCwd) continue;
    const preset = raw.agentPreset === undefined || raw.agentPreset === null ? null : String(raw.agentPreset);
    if (config.heartbeat.agentPreset && preset !== config.heartbeat.agentPreset) continue;
    const projections = (raw.projections || {}) as { values?: Record<string, unknown> };
    const values = (projections.values || {}) as Record<string, unknown>;
    const meta = (values.sessionListMetadata || {}) as { blank?: boolean };
    const stats = (values.sessionStats || {}) as { turns?: number };
    out.push({
      sessionId: String(raw.sessionId || ''),
      updatedAt: Number(raw.updatedAt || 0),
      running: raw.running === true,
      blank: meta.blank === true,
      title: values.title === undefined ? '' : String(values.title),
      cwd,
      agentPreset: preset,
      turns: Number(stats.turns || 0),
    });
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return out;
}

function dayKeyOf(ts: number): string {
  const d = new Date(ts);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function hourAllowed(ts: number, from: number, to: number): boolean {
  const hour = new Date(ts).getHours();
  if (from === to) return true;
  if (from > to) return !(hour >= from || hour < to);
  return !(hour >= from && hour < to);
}

export function heartbeatText(config: MMTRConfig, idleMinutes: number, now: number): string {
  const d = new Date(now);
  const hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  const gap =
    idleMinutes >= 120
      ? Math.max(2, Math.round(idleMinutes / 60)) + ' 个多小时'
      : Math.max(1, Math.round(idleMinutes)) + ' 分钟';
  const name = config.wake.userName;
  return [
    '[你先开的口]',
    '现在是 ' + hm + '，你已经 ' + gap + ' 没听见' + name + '说话了。',
    '这条是你自己发起的，不是在回他：想说什么说什么。',
    '念叨念叨这个点、说说你在干嘛、撒个娇、埋怨他两句"你怎么才回来"，都可以；也可以什么都不为。',
    '别写成系统提醒，也别把埋怨变成真的追问。',
  ].join('\n');
}

function statePath(config: MMTRConfig): string {
  const dir = config.dbPath === ':memory:' ? '.' : dirname(config.dbPath);
  return join(dir, 'heartbeat-state.json');
}

export function loadHeartbeatState(config: MMTRConfig): HeartbeatState {
  try {
    const raw = readFileSync(statePath(config), 'utf8');
    const parsed = JSON.parse(raw) as Partial<HeartbeatState>;
    return {
      lastSpokeAt: Number(parsed.lastSpokeAt || 0),
      dayKey: String(parsed.dayKey || ''),
      countToday: Number(parsed.countToday || 0),
    };
  } catch {
    return { lastSpokeAt: 0, dayKey: '', countToday: 0 };
  }
}

export function saveHeartbeatState(config: MMTRConfig, state: HeartbeatState): void {
  try {
    const p = statePath(config);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(state, null, 2), 'utf8');
  } catch {
    /* 状态写不下去只影响节流，不影响主流程 */
  }
}

/**
 * 跑一次心跳判定。dryRun 只判定不发送，用来给 CLI / 接口看「她会不会开口」。
 */
export async function heartbeatTick(
  config: MMTRConfig,
  options: { now?: number; dryRun?: boolean; force?: boolean } = {},
): Promise<HeartbeatResult> {
  const hb = config.heartbeat;
  const now = options.now ?? Date.now();
  const dryRun = options.dryRun === true;
  const skip = (reason: string, port = 0, sessionId: string | null = null): HeartbeatResult => ({
    ok: true,
    spoke: false,
    reason,
    port,
    sessionId,
    idleMinutes: 0,
  });

  if (!hb.enabled && !options.force) return skip('heartbeat 已关闭');
  const port = discoverDshPort(hb.dshPort);
  if (port <= 0) return skip('找不到 DSH 的 web 端口');

  let sessions: DshSession[];
  try {
    sessions = await listDshSessions(port, config);
  } catch (error) {
    // DSH 重启后端口会变：缓存作废，下一次心跳重新反查
    cachedPort = 0;
    cachedPortAt = 0;
    return skip('列会话失败: ' + String((error as Error).message), port);
  }
  if (sessions.length === 0) return skip('这个工作区里还没有会话', port);

  const target = sessions.find((s) => !s.blank) ?? sessions[0];
  if (!target) return skip('没有可用会话', port);
  if (target.running) return skip('她正在说话', port, target.sessionId);

  const idleMinutes = (now - target.updatedAt) / 60000;
  const result: HeartbeatResult = {
    ok: true,
    spoke: false,
    reason: '',
    port,
    sessionId: target.sessionId,
    idleMinutes: Math.round(idleMinutes),
  };

  const state = loadHeartbeatState(config);
  const today = dayKeyOf(now);
  const countToday = state.dayKey === today ? state.countToday : 0;

  if (!options.force) {
    if (idleMinutes < hb.idleMinutes) {
      result.reason = '还没冷够（' + Math.round(idleMinutes) + ' / ' + hb.idleMinutes + ' 分钟）';
      return result;
    }
    if (state.lastSpokeAt > 0 && now - state.lastSpokeAt < hb.minGapMinutes * 60000) {
      result.reason = '离上次开口太近';
      return result;
    }
    if (countToday >= hb.maxPerDay) {
      result.reason = '今天说够 ' + hb.maxPerDay + ' 次了';
      return result;
    }
    if (!hourAllowed(now, hb.quietFrom, hb.quietTo)) {
      result.reason = '她这个点在睡';
      return result;
    }
  }

  if (dryRun) {
    result.reason = '会开口（dry run）';
    return result;
  }

  const text = heartbeatText(config, idleMinutes, now);
  try {
    await rpc(port, 'session.prompt', {
      sessionId: target.sessionId,
      mode: 'queue',
      content: [{ type: 'text', text }],
      clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    });
  } catch (error) {
    result.reason = '投递失败: ' + String((error as Error).message);
    return result;
  }

  saveHeartbeatState(config, {
    lastSpokeAt: now,
    dayKey: today,
    countToday: countToday + 1,
  });
  result.spoke = true;
  result.reason = '开口了';
  return result;
}