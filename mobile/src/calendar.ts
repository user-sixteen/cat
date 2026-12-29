import * as Calendar from 'expo-calendar/legacy';
import { Platform } from 'react-native';
import type { ClientToolResult } from './api';
import { getCurrentLocation } from './location';

const REMINDER_MARK = '[Cat:提醒]';
const LEGACY_REMINDER_MARK = '[Muse:提醒]';

export interface DeviceEvent {
  id: string;
  title: string;
  startAt: string;
  endAt: string;
  location?: string;
  notes?: string;
  isReminder: boolean;
}

const pad = (n: number) => String(n).padStart(2, '0');

export function localDateString(d: Date = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function formatTimeHuman(iso: string): string {
  const d = new Date(iso);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatDateHuman(date: string): string {
  const parts = date.split('-');
  if (parts.length !== 3) return date;
  return `${Number(parts[1])}月${Number(parts[2])}日`;
}

export function formatDateTimeHuman(iso: string): string {
  const d = new Date(iso);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${formatTimeHuman(iso)}`;
}

function assertNotWeb() {
  if (Platform.OS === 'web') {
    throw new Error('Web 端不支持系统日历，请在 Android / iOS 上运行');
  }
}

async function requestPermission() {
  assertNotWeb();
  const perm = await Calendar.requestCalendarPermissionsAsync();
  if (!perm.granted) throw new Error('没有日历权限，请在系统设置中允许 Cat 访问日历');
}

/** 找一台可写的系统日历；没有就创建一个本地日历 */
async function ensureCalendarId(): Promise<string> {
  await requestPermission();
  const calendars = await Calendar.getCalendarsAsync(Calendar.EntityTypes.EVENT);
  const owned = calendars.filter(
    (c) => c.allowsModifications && c.accessLevel === Calendar.CalendarAccessLevel.OWNER,
  );
  const modifiable = owned.length > 0 ? owned : calendars.filter((c) => c.allowsModifications);
  const preferred =
    modifiable.find((c) => c.isVisible !== false && c.isSynced !== false) ?? modifiable[0];
  if (preferred) {
    // 有些日历（比如 expo-calendar 早先创建的）VISIBLE / SYNC_EVENTS 没置 1，其他日历 App 看不到
    if (preferred.isVisible === false || preferred.isSynced === false) {
      try {
        await Calendar.updateCalendarAsync(preferred.id, { isVisible: true, isSynced: true });
      } catch {
        // 忽略：部分系统日历不允许改这些标志
      }
    }
    return preferred.id;
  }

  if (Platform.OS === 'android') {
    return Calendar.createCalendarAsync({
      title: 'Cat',
      color: '#2563EB',
      entityType: Calendar.EntityTypes.EVENT,
      source: { isLocalAccount: true, name: 'Cat', type: 'LOCAL' },
      name: 'Cat',
      ownerAccount: 'Cat',
      accessLevel: Calendar.CalendarAccessLevel.OWNER,
      isVisible: true,
      isSynced: true,
      timeZone: 'Asia/Shanghai',
    });
  }

  const sources = await Calendar.getSourcesAsync();
  const source = sources.find((s) => String(s.type) === 'LOCAL') ?? sources[0];
  return Calendar.createCalendarAsync({
    title: 'Cat',
    color: '#2563EB',
    entityType: Calendar.EntityTypes.EVENT,
    source,
    name: 'Cat',
    ownerAccount: 'Cat',
    accessLevel: Calendar.CalendarAccessLevel.OWNER,
    isVisible: true,
    isSynced: true,
    timeZone: 'Asia/Shanghai',
  });
}

export async function createDeviceEvent(input: {
  title: string;
  startAt: string;
  endAt?: string;
  location?: string;
  note?: string;
  isReminder?: boolean;
}): Promise<DeviceEvent> {
  const calendarId = await ensureCalendarId();
  const start = new Date(input.startAt);
  if (Number.isNaN(start.getTime())) throw new Error('时间格式不正确');
  const defaultMs = input.isReminder ? 15 * 60_000 : 60 * 60_000;
  let end = input.endAt ? new Date(input.endAt) : new Date(start.getTime() + defaultMs);
  if (Number.isNaN(end.getTime()) || end.getTime() <= start.getTime()) {
    end = new Date(start.getTime() + defaultMs);
  }

  const notes = [input.isReminder ? REMINDER_MARK : '', input.note?.trim() ?? ''].filter(Boolean).join('\n');
  const base = {
    title: input.title,
    startDate: start,
    endDate: end,
    location: input.location?.trim() || undefined,
    notes: notes || undefined,
    timeZone: 'Asia/Shanghai',
  };

  let id: string;
  if (input.isReminder) {
    try {
      id = await Calendar.createEventAsync(calendarId, { ...base, alarms: [{ relativeOffset: 0 }] });
    } catch {
      id = await Calendar.createEventAsync(calendarId, base);
    }
  } else {
    id = await Calendar.createEventAsync(calendarId, base);
  }

  return {
    id,
    title: input.title,
    startAt: start.toISOString(),
    endAt: end.toISOString(),
    location: base.location,
    notes: input.note?.trim() || undefined,
    isReminder: !!input.isReminder,
  };
}

function mapEvent(e: Calendar.Event): DeviceEvent {
  const rawNotes = e.notes ?? '';
  const isReminder = rawNotes.includes(REMINDER_MARK) || rawNotes.includes(LEGACY_REMINDER_MARK);
  const notes = rawNotes.replace(REMINDER_MARK, '').replace(LEGACY_REMINDER_MARK, '').trim() || undefined;
  return {
    id: e.id,
    title: e.title || '（无标题）',
    startAt: new Date(e.startDate as string | Date).toISOString(),
    endAt: new Date(e.endDate as string | Date).toISOString(),
    location: e.location ?? undefined,
    notes,
    isReminder,
  };
}

export async function listDeviceEvents(dateStr?: string): Promise<{ date: string; events: DeviceEvent[] }> {
  await requestPermission();
  const date = dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? dateStr : localDateString();
  const [y, m, d] = date.split('-').map(Number);
  const start = new Date(y, m - 1, d, 0, 0, 0, 0);
  const end = new Date(y, m - 1, d + 1, 0, 0, 0, 0);

  const calendars = await Calendar.getCalendarsAsync(Calendar.EntityTypes.EVENT);
  if (calendars.length === 0) return { date, events: [] };

  const raw = await Calendar.getEventsAsync(
    calendars.map((c) => c.id),
    start,
    end,
  );
  const events = raw.map(mapEvent).sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
  return { date, events };
}

export async function deleteDeviceEvent(id: string): Promise<void> {
  assertNotWeb();
  await Calendar.deleteEventAsync(id);
}

function describeItem(ev: DeviceEvent): string {
  const time = ev.isReminder
    ? formatDateTimeHuman(ev.startAt)
    : `${formatDateTimeHuman(ev.startAt)}–${formatTimeHuman(ev.endAt)}`;
  const extra = [
    ev.location ? `地点：${ev.location}` : '',
    ev.notes ? `备注：${ev.notes}` : '',
  ]
    .filter(Boolean)
    .join('，');
  return `- [${ev.isReminder ? '提醒' : '日程'}] ${time} ${ev.title}${extra ? `（${extra}）` : ''}`;
}

/** 手机端工具执行器：把模型要求的工具调用落到系统日历上 */
export async function executeDeviceTool(
  id: string,
  name: string,
  args: Record<string, unknown>,
): Promise<ClientToolResult> {
  try {
    switch (name) {
      case 'create_reminder': {
        const title = typeof args.title === 'string' ? args.title.trim() : '';
        const remindAt = typeof args.remind_at === 'string' ? args.remind_at : '';
        if (!title) throw new Error('缺少提醒标题');
        if (Number.isNaN(Date.parse(remindAt))) throw new Error('提醒时间格式不正确');
        const ev = await createDeviceEvent({ title, startAt: remindAt, isReminder: true });
        const summary = `已创建提醒：${title}（${formatDateTimeHuman(ev.startAt)}）`;
        return { id, ok: true, summary, message: summary, data: ev };
      }
      case 'create_calendar_event': {
        const title = typeof args.title === 'string' ? args.title.trim() : '';
        const startAt = typeof args.start_at === 'string' ? args.start_at : '';
        if (!title) throw new Error('缺少日程标题');
        if (Number.isNaN(Date.parse(startAt))) throw new Error('日程开始时间格式不正确');
        const ev = await createDeviceEvent({
          title,
          startAt,
          endAt: typeof args.end_at === 'string' ? args.end_at : undefined,
          location: typeof args.location === 'string' ? args.location : undefined,
          note: typeof args.note === 'string' ? args.note : undefined,
        });
        const summary = `已创建日程：${title}（${formatDateTimeHuman(ev.startAt)}–${formatTimeHuman(ev.endAt)}）`;
        return { id, ok: true, summary, message: summary, data: ev };
      }
      case 'list_today_schedule': {
        const date = typeof args.date === 'string' && args.date.trim() ? args.date.trim() : undefined;
        const { date: d, events } = await listDeviceEvents(date);
        if (events.length === 0) {
          const message = `${d} 没有日程或提醒。`;
          return { id, ok: true, summary: message, message, data: { date: d, events } };
        }
        const message = `${d} 共 ${events.length} 项：\n${events.map(describeItem).join('\n')}`;
        return { id, ok: true, summary: message, message, data: { date: d, events } };
      }
      case 'get_current_location': {
        const loc = await getCurrentLocation();
        const coord = `${loc.lng},${loc.lat}`;
        const acc = loc.accuracy ? `（精度约 ${Math.round(loc.accuracy)} 米）` : '';
        const summary = `当前位置：${coord}${acc}`;
        const message = `用户手机当前位置（GCJ-02 坐标，可直接作为地图工具的 origin/location 参数）：经度 ${loc.lng}，纬度 ${loc.lat}${acc}。`;
        return { id, ok: true, summary, message, data: { ...loc, coordType: 'gcj02' } };
      }
      default:
        return { id, ok: false, summary: `未知工具：${name}`, message: `未知工具：${name}` };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : '工具执行失败';
    return { id, ok: false, summary: msg, message: `工具执行失败：${msg}` };
  }
}
