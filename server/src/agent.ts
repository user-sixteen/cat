import { randomUUID } from 'node:crypto';
import { provider } from './llm/index.js';
import { executeServerTool, getAllToolDefs } from './server-tools.js';
import { appendMessages, recentMessages } from './session-store.js';
import { buildMemoryPrompt, scheduleMemoryIngest } from './memory.js';
import { DEVICE_TOOL_NAMES } from './tools.js';
import { formatNowForPrompt } from './time.js';
import type { AgentEvent, ChatMessage, ClientToolResult, ToolCall, Usage } from './types.js';

const MAX_STEPS = 10;
/** 发给模型的最近消息窗口（完整历史落盘在 data/sessions/<id>.json） */
const MAX_HISTORY = 40;
const RUN_TTL_MS = 10 * 60 * 1000;

interface PendingRun {
  id: string;
  sessionId: string;
  /** 长期记忆的用户键（客户端 deviceId） */
  userId: string;
  messages: ChatMessage[];
  /** run.messages 里从哪个下标开始是本轮新增的消息（结束时追加落盘） */
  historyStartIndex: number;
  /** 本轮是否启用联网搜索（客户端输入框上方的「联网搜索」按钮，默认开启） */
  webSearch: boolean;
  steps: number;
  startedAt: number;
  usage?: Usage;
  pendingCalls: ToolCall[];
  touchedAt: number;
}

/** 已向手机端发出 tool_pending、等待执行结果回传的轮次 */
const pendingRuns = new Map<string, PendingRun>();

function sweepRuns() {
  const now = Date.now();
  for (const [id, run] of pendingRuns) {
    if (now - run.touchedAt > RUN_TTL_MS) pendingRuns.delete(id);
  }
}

function buildSystemPrompt(webSearchEnabled = true, memorySection = ''): string {
  const lines = [
    '你是 Cat，一个运行在手机上的个人助理 Agent，擅长日程与提醒管理。',
    `当前时间：${formatNowForPrompt()}（Asia/Shanghai，UTC+08:00）。`,
    '',
    '行为规则：',
    '1. 用户要求创建提醒、创建日程/会议、查询某天安排时，必须调用对应工具，不要凭空编造结果。',
    '2. 所有时间必须换算成绝对时间，使用 ISO 8601 且带 +08:00 时区，例如 2026-12-29T15:00:00+08:00；“明天下午三点”这类相对时间要基于当前时间换算。',
    '3. 日历类工具在用户手机的系统日历上执行，结果会以 tool 消息返回。成功后用简洁的中文向用户确认，适合手机阅读，不要输出大段 JSON 或原始数据，也不要使用 **加粗**、# 标题这类 Markdown 标记，链接直接写完整 URL。',
    '4. 查询“明天/后天”的安排时，把日期换算成 YYYY-MM-DD 传给 list_today_schedule 的 date 参数。',
    '5. 如果工具返回失败（例如用户没给日历权限），向用户说明原因并给出解决办法，不要假装成功。',
    webSearchEnabled
      ? '6. 联网搜索已开启：无论用户问什么（任何场景、任何问题，包括闲聊、问候、计算、翻译、知识问答、日程等），本轮都必须先调用 web_search 至少一次，再基于搜索结果回答；回答末尾列出参考来源（标题 + 完整链接）；搜索失败或没有结果时如实说明，不要编造。与日程无关的问题正常用中文回答。'
      : '6. 本轮联网搜索已关闭（没有 web_search 工具）：不要调用也不要说已调用 web_search；遇到实时信息或用户要求搜索时，如实说明“联网搜索已关闭”，并提示用户点击输入框上方的「联网搜索」按钮开启后再试。与日程无关的问题正常用中文回答。',
    '7. 用户问路、附近有什么、地点在哪、距离、导航、城市天气等地理位置相关问题时，优先用地图工具（maps_geo、maps_text_search、maps_around_search、maps_direction_driving、maps_direction_transit_integrated、maps_direction_walking、maps_direction_bicycling、maps_weather）。路线规划先用 maps_geo 把地名转成“经度,纬度”坐标，再传给 maps_direction_*（公交用 maps_direction_transit_integrated，骑行用 maps_direction_bicycling）。回答里的导航链接直接原样使用路线规划工具结果里给出的「高德路线规划链接」（amapuri://route/plan/?...&t=0 驾车/1 公交/2 步行/3 骑行/4 火车/10 飞机），不要自己拼链接或改参数；工具结果里附带「高德火车票查询链接」（t=4）或「高德飞机票查询链接」（t=10）时也原样给出。',
    '8. 用户没有说明出发地（例如只说“去机场怎么走”“附近有什么好吃的”）时，绝不要沿用之前对话里出现过的地点当起点，先用 get_current_location 获取手机当前位置作为起点/中心点（把返回的“经度,纬度”直接作为 maps_direction_* 的 origin 或 maps_around_search 的 location），并告诉用户“按你当前位置计算”；如果获取定位失败，再询问用户从哪里出发。',
    '9. 路线推荐必须按距离给出合理组合，不要只查一种方式：① 全程 ≤3 公里：优先查并推荐步行（maps_direction_walking）和骑行（maps_direction_bicycling），可再补一个公交或驾车作对比；② 3–15 公里：查骑行、公交、驾车中合理的 2–3 种并给出首选与理由；③ 15–100 公里：查公交和驾车，并说明步行/骑行是否合适；④ 超过约 100 公里或驾车需 2 小时以上（跨城/长途）：除驾车/公交外必须补充火车/飞机方案——用 web_search 查“出发地 到 目的地 高铁 动车 车次”“出发地 到 目的地 机票 航班”给出大致耗时与票价，并附上工具结果里的「高德火车票查询链接」（t=4）和「高德飞机票查询链接」（t=10）。回答开头先用一两句话给出「推荐方案 + 理由（按距离、时间、费用）」，再分出行方式列出耗时/距离和对应的可点链接。',
  ];
  if (memorySection) lines.push('', memorySection);
  return lines.join('\n');
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * 推进一轮 Agent 循环：
 * - 服务端工具（web_search）当场执行并把结果回填，然后继续循环
 * - 手机端工具（日历类）→ 记到 pendingRuns 并发出 tool_pending，挂起等待客户端执行
 * - 模型给出最终回答 → 保存会话历史并发出 done
 */
async function drive(
  run: PendingRun,
  emit: (event: AgentEvent) => void | Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  while (run.steps < MAX_STEPS) {
    run.steps += 1;
    let assistantText = '';
    let toolCalls: ToolCall[] = [];

    const tools = await getAllToolDefs({ webSearch: run.webSearch });
    // 联网搜索开启时：本轮第一步强制模型必须调用 web_search（不分场景），之后恢复正常 auto
    const toolChoice =
      run.webSearch && run.steps === 1
        ? ({ type: 'function', function: { name: 'web_search' } } as const)
        : undefined;
    for await (const ev of provider.streamChat({ messages: run.messages, tools, toolChoice, signal })) {
      if (ev.type === 'text') {
        assistantText += ev.delta;
        await emit({ type: 'delta', text: ev.delta });
      } else if (ev.type === 'tool_calls') {
        toolCalls = ev.toolCalls;
      } else if (ev.type === 'usage') {
        run.usage = ev.usage;
      }
    }

    if (toolCalls.length > 0) {
      run.messages.push({ role: 'assistant', content: assistantText || null, tool_calls: toolCalls });

      // 服务端工具当场执行；手机端工具收集起来，挂起等 App 回传
      const deviceCalls: ToolCall[] = [];
      for (const tc of toolCalls) {
        const name = tc.function.name;
        const args = parseArgs(tc.function.arguments);
        if (DEVICE_TOOL_NAMES.has(name)) {
          deviceCalls.push(tc);
          continue;
        }
        await emit({ type: 'tool_call', id: tc.id, name, arguments: args });
        // 用户原始问题：作为 DeepSeek Search API 的 ori_question，帮助理解搜索意图
        const userQuestion = [...run.messages]
          .reverse()
          .find((m) => m.role === 'user' && typeof m.content === 'string' && m.content.trim())?.content;
        let outcome: Awaited<ReturnType<typeof executeServerTool>>;
        try {
          outcome = await executeServerTool(name, args, signal, { userQuestion: userQuestion ?? undefined });
        } catch (err) {
          const msg = err instanceof Error ? err.message : '工具执行失败';
          outcome = { ok: false, summary: msg, message: `工具执行失败：${msg}` };
        }
        await emit({ type: 'tool_result', id: tc.id, name, ok: outcome.ok, summary: outcome.summary });
        run.messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          name,
          content: JSON.stringify({ ok: outcome.ok, message: outcome.message, data: outcome.data }),
        });
      }

      if (deviceCalls.length === 0) continue; // 全是服务端工具，直接拿结果进下一步模型调用

      const calls = deviceCalls.map((tc) => ({
        id: tc.id,
        name: tc.function.name,
        arguments: parseArgs(tc.function.arguments),
      }));
      for (const call of calls) {
        await emit({ type: 'tool_call', id: call.id, name: call.name, arguments: call.arguments });
      }
      run.pendingCalls = deviceCalls;
      run.touchedAt = Date.now();
      pendingRuns.set(run.id, run);
      await emit({ type: 'tool_pending', runId: run.id, calls });
      return;
    }

    run.messages.push({ role: 'assistant', content: assistantText });
    appendMessages(run.sessionId, run.messages.slice(run.historyStartIndex));
    pendingRuns.delete(run.id);
    await emit({ type: 'done', latencyMs: Date.now() - run.startedAt, steps: run.steps, usage: run.usage });
    // 本轮结束后异步抽取长期记忆（不阻塞回复，失败静默）
    const lastUser = [...run.messages]
      .reverse()
      .find((m) => m.role === 'user' && typeof m.content === 'string' && m.content.trim());
    scheduleMemoryIngest({
      userId: run.userId,
      sessionId: run.sessionId,
      userText: typeof lastUser?.content === 'string' ? lastUser.content : '',
      assistantText,
    });
    return;
  }

  appendMessages(run.sessionId, run.messages.slice(run.historyStartIndex));
  pendingRuns.delete(run.id);
  await emit({ type: 'delta', text: '（本轮工具调用次数已达上限，先停在这里。）' });
  await emit({ type: 'done', latencyMs: Date.now() - run.startedAt, steps: run.steps, usage: run.usage });
}

export interface StartRunOptions {
  sessionId: string;
  message: string;
  /** 长期记忆的用户键（客户端 deviceId）；不传则用 default */
  userId?: string;
  /** 是否启用联网搜索（默认 true；客户端输入框上方的「联网搜索」按钮可关闭） */
  webSearch?: boolean;
  emit: (event: AgentEvent) => void | Promise<void>;
  signal?: AbortSignal;
}

/** 第一段：收到用户消息，开始一轮（可能挂起等待手机端执行工具） */
export async function startRun({ sessionId, message, userId = 'default', webSearch = true, emit, signal }: StartRunOptions): Promise<void> {
  sweepRuns();
  // 最近 MAX_HISTORY 条作为模型上下文；完整历史已落盘在 data/sessions/<id>.json
  const history = recentMessages(sessionId, MAX_HISTORY);
  // 长期记忆注入（结构化 profile + Qwen3-Embedding 语义召回）；未启用/失败时为空串
  const memorySection = await buildMemoryPrompt(userId, message);
  const run: PendingRun = {
    id: randomUUID(),
    sessionId,
    userId,
    messages: [
      { role: 'system', content: buildSystemPrompt(webSearch, memorySection) },
      ...history,
      { role: 'user', content: message },
    ],
    historyStartIndex: 1 + history.length,
    webSearch,
    steps: 0,
    startedAt: Date.now(),
    pendingCalls: [],
    touchedAt: Date.now(),
  };
  await emit({ type: 'meta', sessionId, llm: provider.name });
  try {
    await drive(run, emit, signal);
  } catch (err) {
    pendingRuns.delete(run.id);
    throw err;
  }
}

export interface ResumeRunOptions {
  runId: string;
  results: ClientToolResult[];
  emit: (event: AgentEvent) => void | Promise<void>;
  signal?: AbortSignal;
}

/** 第二段：手机端执行完工具，把结果回填并继续循环（可能再次挂起或完成） */
export async function resumeRun({ runId, results, emit, signal }: ResumeRunOptions): Promise<void> {
  sweepRuns();
  const run = pendingRuns.get(runId);
  if (!run) throw new Error('会话已过期或不存在，请重新发送消息');

  const byId = new Map(results.map((r) => [r.id, r]));
  for (const tc of run.pendingCalls) {
    const res = byId.get(tc.id);
    if (!res) throw new Error(`缺少工具 ${tc.function.name} 的执行结果`);
    await emit({ type: 'tool_result', id: tc.id, name: tc.function.name, ok: res.ok, summary: res.summary });
    run.messages.push({
      role: 'tool',
      tool_call_id: tc.id,
      name: tc.function.name,
      content: JSON.stringify({ ok: res.ok, message: res.message ?? res.summary, data: res.data }),
    });
  }
  run.pendingCalls = [];
  run.touchedAt = Date.now();
  try {
    await drive(run, emit, signal);
  } catch (err) {
    pendingRuns.delete(run.id);
    throw err;
  }
}
