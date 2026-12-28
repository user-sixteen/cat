import type { ToolDef } from './types.js';

/**
 * 工具只在这里定义 Schema，实际执行在手机端（expo-calendar 读写系统日历）。
 * 模型发出 tool_calls → 服务端挂起本轮并发 tool_pending → App 执行后调 /api/chat/resume 回传结果。
 */
export const toolDefs: ToolDef[] = [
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
