/** 本地 JSON 持久化：机器人令牌、断点游标与网页编辑的提示词，无需数据库 */
import fs from 'node:fs';
import path from 'node:path';
import { ROLEPLAY_SYSTEM_PROMPT } from './roleplay.js';

export function createStore(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'bots.json');
  let state = { bots: [], prompts: {} };
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed.bots)) state = { ...state, ...parsed };
    if (!state.prompts || typeof state.prompts !== 'object') state.prompts = {};
  } catch {
    // 首次运行
  }

  function save() {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  return {
    all() {
      return state.bots;
    },
    findById(id) {
      return state.bots.find((b) => b.id === id) ?? null;
    },
    findByBotId(botId) {
      return state.bots.find((b) => b.botId === botId) ?? null;
    },
    upsert(bot) {
      const i = state.bots.findIndex((b) => b.id === bot.id);
      if (i >= 0) state.bots[i] = { ...state.bots[i], ...bot, updatedAt: new Date().toISOString() };
      else state.bots.push({ ...bot, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      save();
      return state.bots.find((b) => b.id === bot.id);
    },
    remove(id) {
      state.bots = state.bots.filter((b) => b.id !== id);
      save();
    },

    /** 当前 owner 的全局自定义提示词；未设置返回 null */
    getGlobalPrompt(ownerHash) {
      return state.prompts[ownerHash] ?? null;
    },
    /** 保存（传空字符串/null 即恢复默认） */
    setGlobalPrompt(ownerHash, system) {
      const text = typeof system === 'string' ? system.trim() : '';
      if (text) state.prompts[ownerHash] = { system: text, updatedAt: new Date().toISOString() };
      else delete state.prompts[ownerHash];
      save();
      return this.getGlobalPrompt(ownerHash);
    },
    /** 返回最终生效的提示词及来源：bot（容器专属）/ global（全局自定义）/ default（内置默认） */
    effectivePrompt(id, ownerHash) {
      const row = this.findById(id);
      if (row?.prompt && typeof row.prompt === 'string' && row.prompt.trim()) {
        return { system: row.prompt, scope: 'bot', updatedAt: row.updatedAt ?? null };
      }
      const global = ownerHash ? this.getGlobalPrompt(ownerHash) : null;
      if (global) return { system: global.system, scope: 'global', updatedAt: global.updatedAt };
      return { system: ROLEPLAY_SYSTEM_PROMPT, scope: 'default', updatedAt: null };
    },
    /** 保存单个容器的专属提示词；传空字符串/null 即清除覆盖、跟随全局 */
    setBotPrompt(id, system) {
      const text = typeof system === 'string' ? system.trim() : '';
      return this.upsert({ id, prompt: text || null });
    },
  };
}
