/** 扫码会话状态机：wait / scaned / need_verifycode / binding / success / failed / cancelled */
import { randomUUID } from 'node:crypto';
import { renderSVG } from 'uqr';
import { ILINK_BASE, fetchBotQr, pollQrStatus, sleepInterruptible } from './ilink.js';

const QR_TTL_MS = 10 * 60_000;
const QR_MAX_REFRESH = 3;
const VERIFY_CODE_WAIT_MS = 180_000;

export function createQrManager(runtimes) {
  const sessions = new Map();

  function cleanup() {
    const now = Date.now();
    for (const [id, s] of sessions) {
      if (now - s.createdAt > QR_TTL_MS || (s.finishedAt != null && now - s.finishedAt > 5 * 60_000)) {
        s.ac.abort();
        for (const w of s.verifyWaiters) w(null);
        sessions.delete(id);
      }
    }
  }

  const toPublic = (s) => ({
    sessionId: s.id,
    status: s.status,
    qrUrl: s.qrUrl,
    qrSvg: s.qrSvg,
    qrVersion: s.qrVersion,
    error: s.error,
    verifyError: s.verifyError,
    needVerifyCode: s.status === 'need_verifycode',
    bound: s.bound,
  });

  function fail(s, message) {
    s.status = 'failed';
    s.error = message;
    s.finishedAt = Date.now();
    for (const w of s.verifyWaiters) w(null);
    s.verifyWaiters = [];
  }

  function waitVerifyCode(s, timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        s.verifyWaiters = s.verifyWaiters.filter((w) => w !== finish);
        resolve(code);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      timer.unref?.();
      s.verifyWaiters.push(finish);
    });
  }

  async function refresh(s) {
    const qr = await fetchBotQr(s.apiBaseUrl);
    s.qrcode = qr.qrcode;
    s.qrUrl = qr.imgContent;
    s.qrSvg = renderSVG(qr.imgContent, { pixelSize: 6, whiteColor: '#ffffff', blackColor: '#111827' });
    s.qrVersion++;
    s.pendingVerifyCode = null;
    s.verifyError = null;
    s.status = 'waiting';
  }

  function bind(s, res) {
    const botId = String(res.ilink_bot_id ?? '').trim();
    const token = String(res.bot_token ?? '').trim();
    if (!botId || !token) return fail(s, '扫码未返回有效的机器人凭据');
    const baseUrl = (String(res.baseurl ?? '').trim() || s.apiBaseUrl || ILINK_BASE).replace(/\/+$/, '');
    const info = runtimes.bind({
      id: randomUUID(),
      botId,
      token,
      baseUrl,
      ownerHash: s.ownerHash,
      ownerIlinkUserId: res.ilink_user_id ? String(res.ilink_user_id) : null,
      name: '间桐樱',
      syncBuf: '',
    });
    s.bound.push(info);
    s.status = 'success';
    s.finishedAt = Date.now();
  }

  async function runLoop(s) {
    let refreshCount = 1;
    while (!s.ac.signal.aborted && s.finishedAt == null) {
      let res;
      try {
        res = await pollQrStatus(s.apiBaseUrl, s.qrcode, s.pendingVerifyCode, s.ac.signal);
      } catch (err) {
        if (s.ac.signal.aborted) break;
        fail(s, String(err?.message ?? err));
        break;
      }
      if (s.ac.signal.aborted) break;
      switch (res.status) {
        case 'wait':
          break;
        case 'scaned':
          s.pendingVerifyCode = null;
          s.verifyError = null;
          s.status = 'scaned';
          break;
        case 'need_verifycode': {
          s.status = 'need_verifycode';
          s.verifyError = s.pendingVerifyCode ? '配对码不正确，请重新输入手机微信上显示的数字' : null;
          s.pendingVerifyCode = null;
          const code = await waitVerifyCode(s, VERIFY_CODE_WAIT_MS);
          if (code == null) {
            if (s.ac.signal.aborted) return;
            fail(s, '等待配对码超时，请重新扫码');
            return;
          }
          s.pendingVerifyCode = code;
          s.status = 'scaned';
          continue;
        }
        case 'expired':
        case 'verify_code_blocked': {
          refreshCount++;
          if (refreshCount > QR_MAX_REFRESH) {
            fail(s, res.status === 'expired' ? '二维码多次失效，请重新发起接入' : '配对码多次输入错误，请稍后再试');
            return;
          }
          try {
            await refresh(s);
          } catch (err) {
            fail(s, String(err?.message ?? err));
            return;
          }
          if (res.status === 'verify_code_blocked') s.verifyError = '配对码多次输入错误，已刷新二维码，请重新扫码';
          break;
        }
        case 'scaned_but_redirect': {
          const host = String(res.redirect_host ?? '').trim();
          if (host) s.apiBaseUrl = `https://${host.replace(/^https?:\/\//, '').replace(/\/+$/, '')}`;
          break;
        }
        case 'binded_redirect':
          fail(s, '该微信已连接过此机器人，无需重复接入');
          return;
        case 'confirmed':
          s.status = 'binding';
          try {
            bind(s, res);
          } catch (err) {
            fail(s, String(err?.message ?? err));
          }
          return;
        default:
          break;
      }
      await sleepInterruptible(600, s.ac.signal);
    }
  }

  async function create(ownerHash) {
    cleanup();
    const id = randomUUID();
    const s = {
      id, ownerHash, status: 'waiting', qrUrl: '', qrSvg: '', qrVersion: 0, qrcode: '',
      apiBaseUrl: ILINK_BASE, pendingVerifyCode: null, verifyError: null, error: null,
      bound: [], createdAt: Date.now(), finishedAt: null, ac: new AbortController(), verifyWaiters: [],
    };
    sessions.set(id, s);
    try {
      const qr = await fetchBotQr();
      s.qrcode = qr.qrcode;
      s.qrUrl = qr.imgContent;
      s.qrSvg = renderSVG(qr.imgContent, { pixelSize: 6, whiteColor: '#ffffff', blackColor: '#111827' });
      s.qrVersion = 1;
    } catch (err) {
      sessions.delete(id);
      throw new Error(`获取微信二维码失败：${err?.message ?? err}`);
    }
    void runLoop(s);
    return toPublic(s);
  }

  function get(id, ownerHash) {
    cleanup();
    const s = sessions.get(id);
    return s && s.ownerHash === ownerHash ? toPublic(s) : null;
  }

  function verifyCode(id, ownerHash, code) {
    const s = sessions.get(id);
    if (!s || s.ownerHash !== ownerHash) return null;
    if (s.status !== 'need_verifycode') return toPublic(s);
    const clean = String(code ?? '').replace(/\D/g, '').slice(0, 12);
    if (!clean) throw new Error('请输入手机微信上显示的数字配对码');
    s.status = 'scaned';
    const waiters = [...s.verifyWaiters];
    s.verifyWaiters = [];
    for (const w of waiters) w(clean);
    return toPublic(s);
  }

  function cancel(id, ownerHash) {
    const s = sessions.get(id);
    if (!s || s.ownerHash !== ownerHash) return null;
    s.ac.abort();
    for (const w of s.verifyWaiters) w(null);
    s.verifyWaiters = [];
    if (['waiting', 'scaned', 'need_verifycode', 'binding'].includes(s.status)) {
      s.status = 'cancelled';
      s.finishedAt = Date.now();
    }
    return { ok: true };
  }

  function stopAll() {
    for (const s of sessions.values()) s.ac.abort();
    sessions.clear();
  }

  return { create, get, verifyCode, cancel, stopAll };
}
