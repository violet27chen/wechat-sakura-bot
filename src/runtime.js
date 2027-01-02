/** 每个扫码机器人一个独立运行时：独立令牌、长轮询、会话队列、历史与游标，互不共享可变状态 */
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  ILINK_BASE, getUpdates, parseIlinkJson, sendText, sendTyping, notifyStart, notifyStop, sleepInterruptible,
} from './ilink.js';
import { generateRoleplayReply } from './roleplay.js';

const MAX_TURNS = 20;
const MAX_SESSIONS = 100;
const REPLY_TIMEOUT_MS = 120_000;
const LONG_POLL_TIMEOUT_MS = 35_000;
const STALE_TOKEN_ERRCODE = -14;
const SESSION_PAUSE_MS = 60 * 60 * 1000;
const MEDIA_LABELS = { 2: '[图片]', 3: '[语音]', 4: '[文件]', 5: '[视频]' };

export function createRuntimes(store, modelConfig) {
  const runtimes = new Map();

  function buildInfo(row) {
    const rt = runtimes.get(row.id);
    const running = Boolean(rt && !rt.stopped);
    const online = Boolean(rt && !rt.stopped && !rt.lastError && rt.lastPollAt && Date.now() - rt.lastPollAt < 90_000);
    return {
      id: row.id,
      botId: row.botId,
      name: row.name || '间桐樱',
      enabled: row.enabled,
      running,
      online,
      startupMs: rt?.startupMs ?? null,
      readyMs: rt?.connectedAt != null ? Math.max(0, rt.connectedAt - rt.startedAt) : null,
      messagesHandled: rt?.messagesHandled ?? 0,
      promptScope: store.effectivePrompt(row.id, row.ownerHash).scope,
      lastError: rt?.lastError ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  function list(ownerHash) {
    return store.all().filter((b) => b.ownerHash === ownerHash).map(buildInfo);
  }

  function summary(ownerHash) {
    const listRows = store.all().filter((b) => b.ownerHash === ownerHash && b.enabled);
    let runningCount = 0;
    let onlineCount = 0;
    for (const row of listRows) {
      const rt = runtimes.get(row.id);
      if (!rt || rt.stopped) continue;
      runningCount++;
      const info = buildInfo(row);
      if (info.online) onlineCount++;
    }
    return { botCount: listRows.length, runningCount, onlineCount };
  }

  function persistSyncBuf(rt) {
    const now = Date.now();
    if (now - rt.lastSyncPersist < 3000) return;
    rt.lastSyncPersist = now;
    store.upsert({ id: rt.id, syncBuf: rt.syncBuf });
  }

  function extractInboundText(msg) {
    const items = Array.isArray(msg.item_list) ? msg.item_list : [];
    let media = false;
    for (const item of items) {
      if (item?.type === 1 && item.text_item?.text != null) {
        const text = String(item.text_item.text).trim();
        if (text) return { text, onlyMedia: false };
      }
      if (item?.type === 3 && item.voice_item?.text) {
        const text = String(item.voice_item.text).trim();
        if (text) return { text, onlyMedia: false };
      }
      if (item?.type && MEDIA_LABELS[item.type]) media = true;
    }
    return { text: '', onlyMedia: media };
  }

  async function replyText(rt, to, contextToken, text) {
    const chunks = String(text).replace(/\n{3,}/g, '\n\n').trim().match(/[\s\S]{1,1800}/g) ?? [];
    for (const chunk of chunks.slice(0, 4)) {
      if (rt.stopped) return;
      try {
        await sendText(rt, to, contextToken, chunk);
      } catch (err) {
        rt.lastError = String(err?.message ?? err).slice(0, 300);
        console.warn(`[sakura] 容器 #${rt.id} 发送失败: ${rt.lastError}`);
        return;
      }
    }
  }

  async function runRoleplayTurn(rt, session, promptText) {
    const ac = new AbortController();
    rt.inflight.add(ac);
    rt.activeReplies++;
    const timer = setTimeout(() => ac.abort(), REPLY_TIMEOUT_MS);
    timer.unref?.();
    let answer = null;
    let failure = null;
    try {
      const prompt = store.effectivePrompt(rt.id, rt.ownerHash);
      answer = await generateRoleplayReply(session.history, promptText, {
        ...modelConfig,
        signal: ac.signal,
        systemPrompt: prompt.system,
      });
    } catch (err) {
      if (!ac.signal.aborted) failure = String(err?.message ?? err);
    } finally {
      clearTimeout(timer);
      rt.inflight.delete(ac);
      rt.activeReplies--;
    }
    if (ac.signal.aborted) return null;
    if (!answer) {
      rt.lastError = (failure ?? '模型未返回干净正文').slice(0, 300);
      console.warn(`[sakura] 容器 #${rt.id} 回复失败: ${rt.lastError}`);
      // 失败不写入历史，避免污染角色；给一句角色内兜底
      return '（樱轻轻晃了晃你的手臂，小声说）……前辈，我刚刚好像走神了一下，没太听清。你再说一遍给我听，好不好？';
    }
    session.history.push({ role: 'user', content: promptText }, { role: 'assistant', content: answer });
    if (session.history.length > MAX_TURNS * 2) session.history.splice(0, session.history.length - MAX_TURNS * 2);
    rt.messagesHandled++;
    return answer;
  }

  function handleInboundMessage(rt, msg) {
    if (rt.stopped || msg.message_type === 2) return;
    const from = String(msg.from_user_id ?? '').trim();
    if (!from) return;
    const contextToken = String(msg.context_token ?? '').trim();
    if (contextToken) rt.contextTokens.set(from, contextToken);
    const { text, onlyMedia } = extractInboundText(msg);
    if (!text) {
      if (onlyMedia) void replyText(rt, from, contextToken, '（歪了歪头）前辈发来的这个，我先用眼睛记下来啦……不过现在只能回文字哦，直接跟我说说话嘛。');
      return;
    }

    let session = rt.sessions.get(from);
    if (!session) {
      if (rt.sessions.size >= MAX_SESSIONS) {
        const oldest = rt.sessions.keys().next().value;
        if (oldest !== undefined) rt.sessions.delete(oldest);
      }
      session = { history: [], queue: Promise.resolve() };
      rt.sessions.set(from, session);
    }
    const current = session;
    const token = contextToken;
    current.queue = current.queue
      .catch(() => {})
      .then(async () => {
        if (rt.stopped) return;
        rt.lastMessageAt = Date.now();
        try {
          if (['/clear', '/new', '/reset', '/start'].includes(text.toLowerCase()) || ['清空上下文', '重置对话', '新对话'].includes(text)) {
            current.history = [];
            await replyText(rt, from, token, '（樱眨了眨眼，轻轻拉住你的袖口）……刚才聊过的，就当作只有风听见了吧。现在只有我和前辈在这里哦。');
            return;
          }
          void sendTyping(rt, from, token, true);
          const answer = await runRoleplayTurn(rt, current, text);
          void sendTyping(rt, from, token, false);
          if (!rt.stopped && answer) await replyText(rt, from, token, answer);
        } catch (err) {
          rt.lastError = String(err?.message ?? err).slice(0, 300);
          console.warn(`[sakura] 容器 #${rt.id} 处理失败: ${rt.lastError}`);
        }
      });
    rt.sessions.delete(from);
    rt.sessions.set(from, current); // LRU
  }

  async function pollLoop(rt) {
    let failures = 0;
    let timeoutMs = LONG_POLL_TIMEOUT_MS;
    while (!rt.stopped && !rt.abort.signal.aborted) {
      if (rt.pausedUntil && Date.now() < rt.pausedUntil) {
        await sleepInterruptible(Math.min(rt.pausedUntil - Date.now(), 60_000), rt.abort.signal);
        continue;
      }
      let resp;
      try {
        const raw = await getUpdates(rt, rt.syncBuf, timeoutMs, rt.abort.signal);
        resp = parseIlinkJson(raw);
        if (resp.longpolling_timeout_ms > 0) timeoutMs = resp.longpolling_timeout_ms;
      } catch (err) {
        if (rt.stopped || rt.abort.signal.aborted) break;
        failures++;
        rt.lastError = String(err?.message ?? err).slice(0, 300);
        await sleepInterruptible(failures >= 3 ? 30_000 : 2_000, rt.abort.signal);
        if (failures >= 3) failures = 0;
        continue;
      }
      if (rt.stopped || rt.abort.signal.aborted) break;
      const isError = (resp.ret !== undefined && resp.ret !== 0) || (resp.errcode !== undefined && resp.errcode !== 0);
      if (isError) {
        if (resp.ret === STALE_TOKEN_ERRCODE || resp.errcode === STALE_TOKEN_ERRCODE) {
          rt.pausedUntil = Date.now() + SESSION_PAUSE_MS;
          rt.lastError = '机器人令牌已失效（-14），请重新扫码接入';
          continue;
        }
        failures++;
        rt.lastError = `getUpdates ret=${resp.ret ?? ''} errcode=${resp.errcode ?? ''} errmsg=${resp.errmsg ?? ''}`.trim();
        await sleepInterruptible(failures >= 3 ? 30_000 : 2_000, rt.abort.signal);
        if (failures >= 3) failures = 0;
        continue;
      }
      failures = 0;
      rt.lastError = null;
      rt.connectedAt ??= Date.now();
      rt.lastPollAt = Date.now();
      if (resp.get_updates_buf) {
        rt.syncBuf = resp.get_updates_buf;
        persistSyncBuf(rt);
      }
      for (const msg of resp.msgs ?? []) handleInboundMessage(rt, msg);
    }
  }

  function stop(id) {
    const rt = runtimes.get(id);
    if (!rt) return;
    rt.stopped = true;
    rt.abort.abort();
    for (const ac of rt.inflight) ac.abort();
    rt.inflight.clear();
    runtimes.delete(id);
    void notifyStop(rt);
  }

  function launch(row) {
    stop(row.id);
    const t0 = performance.now();
    const rt = {
      id: row.id,
      botId: row.botId,
      ownerHash: row.ownerHash,
      token: row.token,
      baseUrl: row.baseUrl || ILINK_BASE,
      startedAt: Date.now(),
      startupMs: 0,
      connectedAt: null,
      lastPollAt: null,
      lastError: null,
      messagesHandled: 0,
      inflight: new Set(),
      activeReplies: 0,
      abort: new AbortController(),
      stopped: false,
      syncBuf: row.syncBuf || '',
      lastSyncPersist: 0,
      pausedUntil: 0,
      typingTickets: new Map(),
      contextTokens: new Map(),
      sessions: new Map(),
    };
    runtimes.set(row.id, rt);
    void notifyStart(rt);
    void pollLoop(rt);
    rt.startupMs = Number((performance.now() - t0).toFixed(2));
    return rt.startupMs;
  }

  function bind(row) {
    const saved = store.upsert({ ...row, enabled: true });
    const startupMs = launch(saved);
    store.upsert({ id: saved.id, lastStartupMs: startupMs });
    return { id: saved.id, botId: saved.botId, startupMs };
  }

  function restore() {
    for (const row of store.all()) {
      if (row.enabled) {
        try {
          launch(row);
        } catch (err) {
          console.warn(`[sakura] 恢复容器 #${row.id} 失败:`, err?.message ?? err);
        }
      }
    }
  }

  function stopAll() {
    for (const id of [...runtimes.keys()]) stop(id);
  }

  return { list, summary, bind, launch, stop, restore, stopAll, buildInfo };
}
