/** 本地 JSON 持久化：只保存扫码得到的机器人令牌与断点游标，无需数据库 */
import fs from 'node:fs';
import path from 'node:path';

export function createStore(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'bots.json');
  let state = { bots: [] };
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed.bots)) state = parsed;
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
  };
}
