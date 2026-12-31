import type { LLMEvent, LLMProvider, LLMRequest } from '../types.js';
import { addDays, shanghaiDateString } from '../time.js';

/** 离线演示 provider：没有 DEEPSEEK_API_KEY 时使用，用简单规则模拟“模型决定调用工具”。 */

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function* streamText(text: string): AsyncGenerator<LLMEvent> {
  for (let i = 0; i < text.length; i += 3) {
    yield { type: 'text', delta: text.slice(i, i + 3) };
    await sleep(8);
  }
}

function parseCnNumber(tok: string): number | null {
  if (/^\d+$/.test(tok)) return Number(tok);
  const digits: Record<string, number> = {
    零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
  };
  if (tok === '十') return 10;
  const tenIdx = tok.indexOf('十');
  if (tenIdx === 0) {
    const rest = tok.length > 1 ? digits[tok[1]] : 0;
    return rest === undefined ? null : 10 + rest;
  }
  if (tenIdx > 0) {
    const tens = digits[tok[0]];
    const ones = tok.length > tenIdx + 1 ? digits[tok[tenIdx + 1]] : 0;
    return tens === undefined || ones === undefined ? null : tens * 10 + ones;
  }
  return digits[tok] ?? null;
}

const TIME_RE =
  /(大后天|后天|明天|明日|今天|今日|明晚|今晚|今早|明早)?\s*(凌晨|早上|早晨|上午|中午|下午|傍晚|晚上)?\s*(\d{1,2}|[零一二两三四五六七八九十]{1,3})\s*[点时]\s*(半|(\d{1,2})\s*分?)?/;

interface ParsedTime {
  iso: string;
  matched: string;
}

function parseChineseTime(text: string): ParsedTime | null {
  let hour: number | null = null;
  let minute = 0;
  let matched = '';
  let period = '';
  let dayOffset = 0;
  let hasDay = false;

  const m = text.match(TIME_RE);
  if (m) {
    hour = parseCnNumber(m[3]);
    if (hour === null) return null;
    if (m[4] === '半') minute = 30;
    else if (m[5]) minute = Number(m[5]);
    matched = m[0].trim();
    period = m[2] ?? '';
    if (m[1]) {
      hasDay = true;
      if (m[1] === '大后天') dayOffset = 3;
      else if (m[1] === '后天') dayOffset = 2;
      else if (m[1] === '明天' || m[1] === '明日' || m[1] === '明晚' || m[1] === '明早') dayOffset = 1;
      if (m[1] === '今晚' || m[1] === '明晚') period = '晚上';
    }
  } else {
    const m2 = text.match(/(\d{1,2})[:：](\d{2})/);
    if (!m2) return null;
    hour = Number(m2[1]);
    minute = Number(m2[2]);
    matched = m2[0];
    if (/大后天/.test(text)) {
      dayOffset = 3;
      hasDay = true;
    } else if (/后天/.test(text)) {
      dayOffset = 2;
      hasDay = true;
    } else if (/明天|明日|明晚|明早/.test(text)) {
      dayOffset = 1;
      hasDay = true;
    } else if (/今天|今日|今晚|今早/.test(text)) {
      hasDay = true;
    }
    if (/明晚|今晚/.test(text)) period = '晚上';
  }

  if (hour === null || hour < 0 || hour > 24 || minute < 0 || minute > 59) return null;

  if (period) {
    if (period === '凌晨') {
      if (hour === 12) hour = 0;
    } else if (period === '下午' || period === '傍晚' || period === '晚上') {
      if (hour < 12) hour += 12;
    } else if (period === '中午') {
      if (hour < 11) hour += 12;
    }
  }

  const pad = (n: number) => String(n).padStart(2, '0');
  let date = addDays(shanghaiDateString(), dayOffset);
  let iso = `${date}T${pad(hour)}:${pad(minute)}:00+08:00`;
  // 没说哪天且时间已经过了 → 默认顺延到明天
  if (!hasDay && Date.parse(iso) <= Date.now()) {
    date = addDays(date, 1);
    iso = `${date}T${pad(hour)}:${pad(minute)}:00+08:00`;
  }
  return { iso, matched };
}

function dayOffsetOf(text: string): number {
  if (/大后天/.test(text)) return 3;
  if (/后天/.test(text)) return 2;
  if (/明天|明日|明晚|明早/.test(text)) return 1;
  return 0;
}

function cleanTitle(text: string, stopWords: string[]): string {
  let t = text;
  for (const w of stopWords) t = t.split(w).join('');
  return t.replace(/[\s，。,.！!？?、：:；;]+/g, ' ').trim();
}

function toolCall(name: string, args: Record<string, unknown>): LLMEvent {
  return {
    type: 'tool_calls',
    toolCalls: [
      {
        id: `call_mock_${Date.now()}`,
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  };
}

const REMINDER_STOP = ['提醒我', '提醒', '帮我', '请', '麻烦', '记得', '到时候', '一下', '要', '去'];
const EVENT_STOP = ['帮我', '请', '麻烦', '安排', '创建', '新建', '添加', '加一个', '加个', '预约', '有一个', '有个'];

export const mockProvider: LLMProvider = {
  name: 'mock',

  async *streamChat({ messages, tools }: LLMRequest): AsyncGenerator<LLMEvent> {
    await sleep(120);
    const hasWebSearch = (tools ?? []).some((t) => t.function?.name === 'web_search');
    const last = messages[messages.length - 1];
    if (!last) return;

    // 工具执行完后，把工具返回的自然语言结果整理成回复
    if (last.role === 'tool') {
      const parts: string[] = [];
      for (let i = messages.length - 1; i >= 0 && messages[i].role === 'tool'; i--) {
        const raw = messages[i].content ?? '';
        try {
          const parsed = JSON.parse(raw) as { message?: string };
          parts.unshift(parsed.message ?? raw);
        } catch {
          parts.unshift(raw);
        }
      }
      yield* streamText(`（离线演示模式）${parts.join('\n')}`);
      return;
    }

    const text = (last.content ?? '').trim();
    const parsedTime = parseChineseTime(text);
    const dayOffset = dayOffsetOf(text);

    const asksList =
      /(有什么|有哪些|有啥|查一下|查询|查查|查看|看看|看一下|列出|多少|哪些)/.test(text) &&
      /(安排|日程|待办|会议|提醒|事)/.test(text);

    if (asksList) {
      const date = addDays(shanghaiDateString(), dayOffset);
      yield toolCall('list_today_schedule', { date });
      return;
    }

    if (/提醒/.test(text)) {
      const iso = parsedTime?.iso ?? nextHourIso();
      const title = cleanTitle(text.replace(parsedTime?.matched ?? '', ''), REMINDER_STOP) || '待办提醒';
      yield toolCall('create_reminder', { title, remind_at: iso });
      return;
    }

    const isEventIntent =
      /(开会|会议|日程|预约|安排|约|评审|面试|体检|聚会|航班|高铁|出发|上课|看病)/.test(text) &&
      (parsedTime !== null || dayOffset > 0);
    if (isEventIntent) {
      let iso: string;
      if (parsedTime) iso = parsedTime.iso;
      else iso = `${addDays(shanghaiDateString(), dayOffset)}T09:00:00+08:00`;
      const title = cleanTitle(text.replace(parsedTime?.matched ?? '', ''), EVENT_STOP) || '新日程';
      const end = new Date(Date.parse(iso) + 3_600_000 + 8 * 3_600_000).toISOString().slice(0, 19) + '+08:00';
      yield toolCall('create_calendar_event', { title, start_at: iso, end_at: end });
      return;
    }

    // 联网搜索开启时：任何非日程文本都先走一次 web_search（与线上“必须调用”的规则一致）
    if (hasWebSearch) {
      yield toolCall('web_search', { query: text });
      return;
    }
    if (/(搜索|搜一下|搜搜|查一下|查查|最新|新闻|天气|股价|比分|热搜|联网)/.test(text)) {
      yield* streamText('（离线演示模式）联网搜索已关闭，点击输入框上方的「联网搜索」按钮开启后再试。');
      return;
    }

    yield* streamText(
      [
        '（离线演示模式）我是 Cat 日程助手，可以试试：',
        '· 创建日程：“明天下午三点和张总开会”',
        '· 创建提醒：“提醒我今晚八点吃药”',
        '· 查询安排：“今天有什么安排”',
        '· 联网搜索：“今天深圳天气怎么样”',
        '在 server/.env 里配置 DEEPSEEK_API_KEY 后，将由 DeepSeek 驱动对话。',
      ].join('\n'),
    );
  },
};

function nextHourIso(): string {
  const d = new Date(Date.now() + 3_600_000 + 8 * 3_600_000);
  return d.toISOString().slice(0, 13) + ':00:00+08:00';
}
