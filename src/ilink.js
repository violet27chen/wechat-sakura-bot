/**
 * 微信官方 ClawBot 插件（iLink 协议）底层客户端。
 * 对齐 @tencent-weixin/openclaw-weixin 2.4.10：
 * get_bot_qrcode / get_qrcode_status / getupdates / sendmessage / getconfig / sendtyping / notifystart / notifystop
 */
import { randomBytes } from 'node:crypto';

export const ILINK_BASE = 'https://ilinkai.weixin.qq.com';
const APP_ID = 'bot';
const CHANNEL_VERSION = '2.4.10';
const CLIENT_VERSION = ((2 & 0xff) << 16) | ((4 & 0xff) << 8) | (10 & 0xff);
const BOT_TYPE = '3';
export const BASE_INFO = { channel_version: CHANNEL_VERSION, bot_agent: 'wechat-sakura-bot/1.0.0' };
export const API_TIMEOUT_MS = 15_000;
export const CONFIG_TIMEOUT_MS = 10_000;
export const QR_POLL_TIMEOUT_MS = 35_000;

const commonHeaders = () => ({ 'iLink-App-Id': APP_ID, 'iLink-App-ClientVersion': String(CLIENT_VERSION) });

function postHeaders(token) {
  const uint32 = randomBytes(4).readUInt32BE(0);
  return {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': Buffer.from(String(uint32), 'utf-8').toString('base64'),
    ...commonHeaders(),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

const LOSSLESS_ID_FIELDS = new Set(['message_id', 'msg_id', 'svr_id']);

/** 大整数 uint64 消息 id 转字符串，避免 JSON.parse 丢精度 */
export function parseIlinkJson(rawText) {
  let output = '';
  let index = 0;
  while (index < rawText.length) {
    if (rawText[index] !== '"') {
      output += rawText[index++];
      continue;
    }
    const stringStart = index;
    index++;
    let escaped = false;
    while (index < rawText.length) {
      const char = rawText[index++];
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') break;
    }
    const stringToken = rawText.slice(stringStart, index);
    output += stringToken;
    let cursor = index;
    while (/\s/.test(rawText[cursor] ?? '')) cursor++;
    if (rawText[cursor] !== ':') continue;
    let key;
    try {
      key = JSON.parse(stringToken);
    } catch {
      continue;
    }
    if (typeof key !== 'string' || !LOSSLESS_ID_FIELDS.has(key)) continue;
    output += rawText.slice(index, cursor + 1);
    cursor++;
    while (/\s/.test(rawText[cursor] ?? '')) output += rawText[cursor++];
    const numberStart = cursor;
    if (rawText[cursor] === '-') cursor++;
    while (/\d/.test(rawText[cursor] ?? '')) cursor++;
    if (cursor > numberStart && !(cursor === numberStart + 1 && rawText[numberStart] === '-')) {
      output += `"${rawText.slice(numberStart, cursor)}"`;
      index = cursor;
    } else {
      index = numberStart;
    }
  }
  return JSON.parse(output);
}

const slash = (url) => (url.endsWith('/') ? url : `${url}/`);

export async function ilinkGet(baseUrl, endpoint, timeoutMs, external) {
  const url = new URL(endpoint, slash(baseUrl)).toString();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  timer.unref?.();
  const signal = external ? AbortSignal.any([ac.signal, external]) : ac.signal;
  try {
    const res = await fetch(url, { method: 'GET', headers: commonHeaders(), signal });
    const text = await res.text();
    if (!res.ok) throw new Error(`${endpoint} ${res.status}: ${text.slice(0, 200)}`);
    return text;
  } finally {
    clearTimeout(timer);
  }
}

export async function ilinkPost(baseUrl, endpoint, body, { token, timeoutMs, external } = {}) {
  const url = new URL(endpoint, slash(baseUrl)).toString();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs ?? API_TIMEOUT_MS);
  timer.unref?.();
  const signal = external ? AbortSignal.any([ac.signal, external]) : ac.signal;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: postHeaders(token),
      body: JSON.stringify(body),
      signal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${endpoint} ${res.status}: ${text.slice(0, 200)}`);
    return text;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchBotQr(baseUrl = ILINK_BASE) {
  const raw = await ilinkPost(baseUrl, `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(BOT_TYPE)}`, { local_token_list: [] });
  const data = JSON.parse(raw);
  if (!data.qrcode || !data.qrcode_img_content) throw new Error('微信未返回有效的二维码');
  return { qrcode: data.qrcode, imgContent: data.qrcode_img_content };
}

export async function pollQrStatus(baseUrl, qrcode, verifyCode, external) {
  let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
  if (verifyCode) endpoint += `&verify_code=${encodeURIComponent(verifyCode)}`;
  try {
    return JSON.parse(await ilinkGet(baseUrl, endpoint, QR_POLL_TIMEOUT_MS, external));
  } catch (err) {
    if (err?.name === 'AbortError' && external?.aborted) throw err;
    return { status: 'wait' };
  }
}

export function sleepInterruptible(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function sendText(rt, to, contextToken, text) {
  const clientId = `sakura-bot:${Date.now()}-${randomBytes(4).toString('hex')}`;
  return ilinkPost(
    rt.baseUrl,
    'ilink/bot/sendmessage',
    {
      msg: {
        from_user_id: '',
        to_user_id: to,
        client_id: clientId,
        message_type: 2,
        message_state: 2,
        item_list: [{ type: 1, text_item: { text } }],
        context_token: contextToken || undefined,
      },
      base_info: BASE_INFO,
    },
    { token: rt.token },
  ).then((raw) => {
    const resp = parseIlinkJson(raw);
    if (resp.ret && resp.ret !== 0) throw new Error(`sendmessage ret=${resp.ret} errmsg=${resp.errmsg ?? ''}`);
  });
}

export async function getTypingTicket(rt, userId, contextToken) {
  const now = Date.now();
  const cached = rt.typingTickets.get(userId);
  if (cached && now < cached.nextFetchAt) return cached.ticket;
  try {
    const raw = await ilinkPost(
      rt.baseUrl,
      'ilink/bot/getconfig',
      { ilink_user_id: userId, context_token: contextToken, base_info: BASE_INFO },
      { token: rt.token, timeoutMs: CONFIG_TIMEOUT_MS },
    );
    const resp = JSON.parse(raw);
    if (resp.ret === 0) {
      const ticket = String(resp.typing_ticket ?? '');
      rt.typingTickets.set(userId, { ticket, nextFetchAt: now + 12 * 3600_000 + Math.random() * 12 * 3600_000 });
      return ticket;
    }
  } catch {
    // 忽略
  }
  return cached?.ticket ?? '';
}

export async function sendTyping(rt, userId, contextToken, typing) {
  try {
    const ticket = await getTypingTicket(rt, userId, contextToken);
    if (!ticket) return;
    await ilinkPost(
      rt.baseUrl,
      'ilink/bot/sendtyping',
      { ilink_user_id: userId, typing_ticket: ticket, status: typing ? 1 : 2, base_info: BASE_INFO },
      { token: rt.token, timeoutMs: CONFIG_TIMEOUT_MS },
    );
  } catch {
    // 忽略「正在输入」失败
  }
}

export const notifyStart = (rt) =>
  ilinkPost(rt.baseUrl, 'ilink/bot/msg/notifystart', { base_info: BASE_INFO }, { token: rt.token, timeoutMs: 5_000 }).catch(() => {});

export const notifyStop = (rt) =>
  ilinkPost(rt.baseUrl, 'ilink/bot/msg/notifystop', { base_info: BASE_INFO }, { token: rt.token, timeoutMs: 5_000 }).catch(() => {});

export const getUpdates = (rt, buf, timeoutMs, external) =>
  ilinkPost(
    rt.baseUrl,
    'ilink/bot/getupdates',
    { get_updates_buf: buf, base_info: BASE_INFO },
    { token: rt.token, timeoutMs, external },
  );
