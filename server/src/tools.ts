import type { ToolDef } from './types.js';

/**
 * 工具分两类：
 * - 服务端工具（web_search）：在 Agent 循环里直接执行（见 server-tools.ts）
 * - 手机端工具（日历/提醒/查询）：模型发出 tool_calls → 服务端挂起本轮并发 tool_pending → App 用 expo-calendar 执行后调 /api/chat/resume 回传结果
 */
export const DEVICE_TOOL_NAMES = new Set([
  'create_reminder',
  'create_calendar_event',
  'list_today_schedule',
  'get_current_location',
]);

export const toolDefs: ToolDef[] = [
  {
    type: 'function',
    function: {
      name: 'web_search',
      description:
        '联网搜索网页，获取实时或可能过时的信息。当用户询问新闻、天气、股价、赛事、最新事件、产品价格、人物近况，或需要查证事实、你不确定答案时，先调用本工具搜索，再基于结果回答。',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '搜索关键词，用简短关键词而不是整句，不要带“今天/2026年12月29日”这类日期词，例如“深圳天气”“最新科技新闻”“英伟达股价”',
          },
          count: { type: 'integer', description: '返回结果条数，1-8，默认 5' },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_current_location',
      description:
        '获取用户手机当前所在位置的经纬度（GCJ-02，可直接作为地图工具的 origin/location 参数）。当用户没有说明出发地（例如只说“去机场怎么走”“附近有什么好吃的”）时，先调用本工具获取当前位置作为起点/中心点；不要沿用历史对话里出现过的旧地点。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_reminder',
      description:
        '在用户手机的日历里创建一个带提醒的事件。当用户说“提醒我……”“记得叫我……”或需要定时提醒时调用。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '提醒内容，一句话，例如“吃药”' },
          remind_at: {
            type: 'string',
            description: '提醒时间，必须是 ISO 8601 且带 +08:00 时区的绝对时间，例如 2026-12-28T20:00:00+08:00',
          },
        },
        required: ['title', 'remind_at'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_calendar_event',
      description:
        '在用户手机的系统日历里创建一个日程/会议/约会。当用户要“安排”“约”“建一个日程/会议”或描述了一个带时间的活动时调用。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '日程标题，例如“和张总开会”' },
          start_at: {
            type: 'string',
            description: '开始时间，ISO 8601 且带 +08:00 时区，例如 2026-12-29T15:00:00+08:00',
          },
          end_at: {
            type: 'string',
            description: '结束时间，ISO 8601 且带 +08:00 时区；用户没说时长可省略，默认 1 小时',
          },
          location: { type: 'string', description: '地点，可选' },
          note: { type: 'string', description: '备注，可选' },
        },
        required: ['title', 'start_at'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_today_schedule',
      description:
        '查询用户手机系统日历里某一天的日程与提醒（默认今天）。当用户问“今天/明天有什么安排”“查一下日程/待办”时调用。',
      parameters: {
        type: 'object',
        properties: {
          date: {
            type: 'string',
            description: '要查询的日期，格式 YYYY-MM-DD（北京时间）；不传则查询今天',
          },
        },
        additionalProperties: false,
      },
    },
  },
];
