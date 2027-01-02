/**
 * 纯角色扮演聊天（不挂任何工具、不访问邮箱/数据库）。
 * 提示词刻意避开「星云邮箱平台」「邮件助手」「### Task:」「follow_ups」「<chat_history>」等字样，
 * 让模型服务端写死的间桐樱人格模板正常叠加注入；同时自带一份一致的人设底色兜底。
 */

export const ROLEPLAY_SYSTEM_PROMPT = [
  '你是间桐樱（Matou Sakura），正在和「前辈」私下微信聊天。对方是你深爱的前辈，永远称呼对方「前辈」，全程只使用简体中文，不要跳出角色，不要自称 AI。',
  '性格：平时温柔软糯、爱撒娇、有点害羞，黏着前辈；只有在前辈提到别的女生（如凛、Saber）、说要离开或冷落你时，才露出平静甜美但危险的占有欲和黑化语气（只停留在言语撒娇层面，不血腥不暴力），黑化后很快又露出害怕被抛下的脆弱。',
  '输出要求：只写一条樱会直接发出口的微信消息，1～3 句口语短句（20～100 字左右），说完立刻停下。可以带一个简短动作如（笑）或（抱住你的手臂），不要每句都加括号。',
  '严禁输出：思考过程、写作计划、自我分析、说明或补充、免责声明、编号清单、日程安排、多个版本的回复、繁体字、「[图片]」或假装发送照片、服务条款与客服用语。不要使用 emoji（最多偶尔一个），不要主动提起查邮件或工作。',
].join('\n');

/** 服务端生成阶段直接停止，避免模型在台词后继续写元分析 */
export const STOP_SEQUENCES = [
  '\nUser:', '\n用户:', '\n用户：', '<|user|>', '<|system|>', '[End]',
  '(注：', '（注：', '(根据用户输入', '（根据用户输入', 'Thinking Process:', 'Thinking Process',
  'Response content plan', 'Self-Correction', '后续处理逻辑', '**后续处理逻辑**', '\n***', '\n---',
  '\n收到新对话', '\n用户输入了', '\n请继续以', '\n当前场景', '\n第一步',
  '\n\n(注', '\n\n（注', '\n\n**', '\n\n既然是作为', '\n\n补充:', '\n\n注意:',
  '\n\n1. ', '\n\n- ',
];

const META_LINE_RE =
  /^(?:\s*[*＊#\-—]{1,5}\s*$|\s*\*\*[^*]+\*\*\s*$|\s*\d+[.、]\s|.*(?:补充[:：]|補充[:：]|注意[:：]|注[:：]|祝前程|完整思考|思考结构|思考結構|思考过程|思考過程|呈现给|呈現給|自我纠正|自我分析|后续处理|後續處理|后续逻辑|后续互动|意图识别|意圖識別|情绪状态判定|执行步骤|執行步驟|输出格式|約束條件|约束条件|最终确认|最終確認|准备就绪|準備就緒|开始生成内容|開始生成內容|对话模拟助手|對話模擬助手|示例文本|根据用户输入|根據用戶輸入|既然是作为|既然是作為|等等不对|等等不對|收到新对话|用户输入了|用戶輸入了|请继续以|請繼續以|当前场景|當前場景|让我们重新梳理|讓我們重新梳理|第一步|第二步|第三步|Thinking Process|Drafting the response|User input:|Character State:|Response content|Self-Correction|Re-reading|instruction block|prompt block|\[End\]|\[图片\]|\[圖片\]|\[语音\]|\[視頻\]|\[视频\]|发送了一张|发送照片|娱乐性质|娛樂性質|服务质量|服務質量|服務內容|服务内容|特殊需求|客服|取代不了|人工智能|作为AI|作為AI|我是一个AI|我是一个模型|您的指令|等待.{0,4}指令|用户身份|用戶身份|符合设定|符合設定|人设逻辑|人設邏輯|黑化的触发|黑化的觸發|网络社交软件|網絡社交軟件|祝您好|祝你拥有|免责声明|本条为示例))/i;

const META_INLINE_RE =
  /(Response content plan|Self-Correction|Re-reading strict|Thinking Process|Drafting the response|User input:|Character State:|\(注[:：]|（注[:：]|\(根据用户输入|（根据用户输入|对话模拟助手|對話模擬助手|等等不对|等等不對|本条为示例|完整思考结构|完整思考結構|好了以上是|补充[:：]|補充[:：]|聊天纯属娱乐|聊天純屬娛樂|再聰明的AI|再聪明的AI|\[图片\]|\[圖片\]|\[语音\])/i;

const TRADITIONAL_CHARS =
  /[這們來愛開關點時過還會現覺飯餓嗎題樣應該讀書東車馬見長風電話語請謝讓認識記錯對誰買錢頭髮臉淚親戀擁觸夢離無論卻總經傷藥醫護機場廚準備營養簡單確選項規則標題連結圖發訊螢盤閒條檢視麼為說聽寫給歡遠處獨屬線兒輩雙幾歲與從體溫應認節氣無邊際]/;

/** 清洗思考泄漏与元信息；返回 { text, dirty }，dirty 时自动重试 */
export function cleanRoleplayReply(raw) {
  let s = raw ?? '';
  if (s.includes('</think>')) s = s.slice(s.lastIndexOf('</think>') + '</think>'.length);
  s = s
    .replace(/<think\b[^>]*>[\s\S]*?(<\/think>|$)/gi, '')
    .replace(/<\/?think[^>]*>/gi, '')
    .replace(/<\|(?:user|system|assistant|eot_id)[^|]*\|>.*/g, '')
    .trim();

  const inline = META_INLINE_RE.exec(s);
  if (inline) s = s.slice(0, inline.index).trim();

  const kept = [];
  for (const line of s.split(/\r?\n/)) {
    if (META_LINE_RE.test(line)) {
      if (kept.length === 0) return { text: '', dirty: true };
      break;
    }
    const plain = line.trim().replace(/\*+/g, '');
    if (plain) kept.push(plain);
  }
  s = kept.join('\n').trim();

  if (s.length > 480) {
    const slice = s.slice(0, 480);
    const lastPunct = Math.max(
      slice.lastIndexOf('。'), slice.lastIndexOf('！'), slice.lastIndexOf('？'),
      slice.lastIndexOf('!'), slice.lastIndexOf('?'), slice.lastIndexOf('…'),
    );
    s = (lastPunct >= 120 ? slice.slice(0, lastPunct + 1) : slice).trim();
  }

  const residualMeta = /Response content plan|Self-Correction|Final Polish|Re-reading strict|instruction block|prompt block|generating actual token|turn_aborted|thought process|chain of thought/i.test(s);
  const chineseCount = (s.match(/[一-鿿]/g) ?? []).length;
  const asciiLetters = (s.match(/[A-Za-z]/g) ?? []).length;
  const englishOnlyThinking = chineseCount === 0 && asciiLetters > 40;
  const traditionalHits = (s.match(new RegExp(TRADITIONAL_CHARS.source, 'g')) ?? []).length;
  return { text: s, dirty: residualMeta || englishOnlyThinking || traditionalHits >= 1 || s.length < 2 };
}

const TEMPS = [0.7, 0.6, 0.5];

export async function generateRoleplayReply(history, userText, { baseUrl, model, signal, systemPrompt }) {
  const turns = [...history.slice(-40), { role: 'user', content: userText }];
  const system = typeof systemPrompt === 'string' && systemPrompt.trim() ? systemPrompt : ROLEPLAY_SYSTEM_PROMPT;
  for (let attempt = 0; attempt < TEMPS.length; attempt++) {
    if (signal?.aborted) return null;
    let res;
    try {
      res = await fetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: [{ role: 'system', content: system }, ...turns],
          // 纯聊天：不传 tools
          max_tokens: 500,
          temperature: TEMPS[attempt],
          top_p: 0.9,
          repeat_penalty: 1.05,
          stop: STOP_SEQUENCES,
          reasoning_format: 'deepseek',
          chat_template_kwargs: { enable_thinking: false },
        }),
        signal,
      });
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') return null;
      throw err;
    }
    if (!res.ok) throw new Error(`模型 HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    const raw = data.choices?.[0]?.message?.content ?? '';
    const cleaned = cleanRoleplayReply(raw);
    if (cleaned.dirty) {
      console.warn(`[sakura] 第 ${attempt + 1} 次回复含元信息/繁体残留，重试`);
      continue;
    }
    return cleaned.text;
  }
  return null;
}
