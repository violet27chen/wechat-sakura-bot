/** 独立 HTTP 服务：扫码页面 + 免登录接入接口（浏览器本地生成 ownerKey 隔离各自机器人） */
import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from './store.js';
import { createRuntimes } from './runtime.js';
import { ROLEPLAY_SYSTEM_PROMPT } from './roleplay.js';
import { createQrManager } from './qr.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const PORT = Number(process.env.PORT || 8788);
const MODEL_BASE_URL = process.env.MODEL_BASE_URL || 'http://172.16.221.102/v1';
const MODEL_NAME = process.env.MODEL_NAME || 'GLM-4.7-Flash-Uncensored';
const DATA_DIR = path.resolve(ROOT, process.env.DATA_DIR || './data');
const FIXED_OWNER_KEY = process.env.OWNER_KEY || '';

const store = createStore(DATA_DIR);
const runtimes = createRuntimes(store, { baseUrl: MODEL_BASE_URL, model: MODEL_NAME });
const qr = createQrManager(runtimes);
runtimes.restore();

const hash = (s) => createHash('sha256').update(s).digest('hex');
const FIXED_OWNER_HASH = FIXED_OWNER_KEY ? hash(FIXED_OWNER_KEY) : null;

function ownerOf(req) {
  const key = String(req.headers['x-bot-owner'] || req.headers['x-wechatbot-owner'] || '').trim();
  if (!key) return null;
  const h = hash(key);
  if (FIXED_OWNER_HASH) {
    const a = Buffer.from(h, 'hex');
    const b = Buffer.from(FIXED_OWNER_HASH, 'hex');
    return timingSafeEqual(a, b) ? h : null;
  }
  return h;
}

function send(res, status, body, isJson = true) {
  res.writeHead(status, {
    'content-type': isJson ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': '*',
    'access-control-allow-methods': 'GET,POST,PATCH,OPTIONS',
  });
  res.end(isJson ? JSON.stringify(body) : body);
}

async function readJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const server = import('node:http').then(({ createServer }) =>
  createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const p = url.pathname;
    if (req.method === 'OPTIONS') return send(res, 204, '');
    try {
      if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
        const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
        return send(res, 200, html, false);
      }
      if (p === '/api/health') return send(res, 200, { ok: true });
      const owner = ownerOf(req);
      if (!owner) return send(res, 401, { error: '缺少接入凭证' });

      if (req.method === 'POST' && p === '/api/qr') return send(res, 200, await qr.create(owner));
      if (p.startsWith('/api/qr/')) {
        const parts = p.split('/');
        const id = parts[3];
        if (parts[4] === 'cancel' && req.method === 'POST') return send(res, 200, qr.cancel(id, owner) ?? { error: '会话不存在' });
        if (parts[4] === 'verifycode' && req.method === 'POST') {
          const body = await readJson(req);
          return send(res, 200, qr.verifyCode(id, owner, body.code) ?? { error: '会话不存在' });
        }
        if (req.method === 'GET' && !parts[4]) return send(res, 200, qr.get(id, owner) ?? { error: '会话不存在' });
      }
      if (req.method === 'GET' && p === '/api/summary') return send(res, 200, runtimes.summary(owner));
      if (req.method === 'GET' && p === '/api/connections') return send(res, 200, { containers: runtimes.list(owner) });

      // 网页提示词管理：全局自定义 + 单容器覆盖，按 owner 隔离
      const globalPromptView = () => {
        const custom = store.getGlobalPrompt(owner);
        return {
          system: custom?.system ?? ROLEPLAY_SYSTEM_PROMPT,
          defaultSystem: ROLEPLAY_SYSTEM_PROMPT,
          custom: Boolean(custom),
          updatedAt: custom?.updatedAt ?? null,
        };
      };
      const MAX_PROMPT_LEN = 8000;
      const parsePrompt = (body) => {
        const raw = body?.system;
        if (raw !== undefined && raw !== null && typeof raw !== 'string') throw new Error('提示词必须是文本');
        const text = typeof raw === 'string' ? raw.trim() : '';
        if (text.length > MAX_PROMPT_LEN) throw new Error(`提示词不能超过 ${MAX_PROMPT_LEN} 字`);
        return text;
      };
      if (p === '/api/prompt') {
        if (req.method === 'GET') return send(res, 200, globalPromptView());
        if (req.method === 'POST') {
          const body = await readJson(req);
          store.setGlobalPrompt(owner, parsePrompt(body));
          return send(res, 200, globalPromptView());
        }
      }

      if (p.startsWith('/api/connections/')) {
        const parts = p.split('/');
        const id = parts[3];
        const action = parts[4];
        const row = store.findById(id);
        if (!row || row.ownerHash !== owner) return send(res, 404, { error: '机器人不存在' });
        if (req.method === 'POST' && action === 'start') {
          const startupMs = runtimes.launch(store.upsert({ id, enabled: true }));
          return send(res, 200, { ok: true, startupMs });
        }
        if (req.method === 'POST' && action === 'stop') {
          runtimes.stop(id);
          store.upsert({ id, enabled: false });
          return send(res, 200, { ok: true });
        }
        if (req.method === 'DELETE' && !action) {
          runtimes.stop(id);
          store.remove(id);
          return send(res, 200, { ok: true });
        }
        if (req.method === 'PATCH' && !action) {
          const body = await readJson(req);
          store.upsert({ id, name: String(body.name ?? '').trim().slice(0, 60) || '间桐樱' });
          return send(res, 200, { ok: true });
        }
        if (action === 'prompt') {
          const view = () => {
            const eff = store.effectivePrompt(id, owner);
            return { ...eff, custom: eff.scope !== 'default', defaultSystem: ROLEPLAY_SYSTEM_PROMPT };
          };
          if (req.method === 'GET') return send(res, 200, view());
          if (req.method === 'POST') {
            const body = await readJson(req);
            store.setBotPrompt(id, parsePrompt(body));
            return send(res, 200, view());
          }
        }
      }
      return send(res, 404, { error: 'Not Found' });
    } catch (err) {
      console.error('[sakura] 请求失败:', err);
      return send(res, 500, { error: err?.message ?? 'Internal error' });
    }
  }),
);

function shutdown() {
  qr.stopAll();
  runtimes.stopAll();
  server.then((s) => s.close(() => process.exit(0)));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.then((s) => {
  s.listen(PORT, '0.0.0.0', () => {
    console.log(`[sakura] 独立纯聊天微信机器人已启动: http://localhost:${PORT}`);
    console.log(`[sakura] 模型: ${MODEL_NAME} @ ${MODEL_BASE_URL}`);
    console.log(`[sakura] 数据目录: ${DATA_DIR}`);
  });
});
