import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  deleteDeviceEvent,
  formatDateHuman,
  formatTimeHuman,
  listDeviceEvents,
  localDateString,
  type DeviceEvent,
} from '../calendar';
import { colors } from '../theme';

interface UpcomingHint {
  date: string;
  count: number;
  firstTitle: string;
  firstTime: string;
}

function shiftDate(date: string, delta: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return localDateString(new Date(y, m - 1, d + delta, 12, 0, 0));
}

function dateLabel(date: string, today: string): string {
  if (date === today) return '今天';
  if (date === shiftDate(today, 1)) return '明天';
  if (date === shiftDate(today, -1)) return '昨天';
  const [y, m, d] = date.split('-').map(Number);
  const week = '日一二三四五六'[new Date(y, m - 1, d, 12, 0, 0).getDay()];
  return `周${week}`;
}

function timeRange(item: DeviceEvent): string {
  if (!item.isReminder) return `${formatTimeHuman(item.startAt)} – ${formatTimeHuman(item.endAt)}`;
  return formatTimeHuman(item.startAt);
}

export function ScheduleScreen({ refreshKey }: { refreshKey: number }) {
  const today = localDateString();
  const [selectedDate, setSelectedDate] = useState(today);
  const [date, setDate] = useState(today);
  const [items, setItems] = useState<DeviceEvent[]>([]);
  const [upcoming, setUpcoming] = useState<UpcomingHint | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [deletingId, setDeletingId] = useState('');

  const load = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError('');
    try {
      const res = await listDeviceEvents(selectedDate);
      setDate(res.date);
      setItems(res.events);
      // 今天没有安排时，看一眼未来 7 天最近哪天有安排，给个提示
      if (res.date === localDateString() && res.events.length === 0) {
        let hint: UpcomingHint | null = null;
        for (let i = 1; i <= 7; i += 1) {
          const next = shiftDate(res.date, i);
          const r = await listDeviceEvents(next);
          if (r.events.length > 0) {
            hint = {
              date: next,
              count: r.events.length,
              firstTitle: r.events[0].title,
              firstTime: formatTimeHuman(r.events[0].startAt),
            };
            break;
          }
        }
        setUpcoming(hint);
      } else {
        setUpcoming(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取系统日历失败');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [selectedDate]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const remove = async (id: string) => {
    setDeletingId(id);
    try {
      await deleteDeviceEvent(id);
      setItems((prev) => prev.filter((x) => x.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除失败');
    } finally {
      setDeletingId('');
    }
  };

  const events = items.filter((x) => !x.isReminder);
  const reminders = items.filter((x) => x.isReminder);
  const label = dateLabel(date, today);
  const isToday = date === today;

  return (
    <ScrollView
      style={styles.flex}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void load(true)} />}
    >
      <View style={styles.topRow}>
        <View style={styles.dateNav}>
          <Pressable
            style={({ pressed }) => [styles.navBtn, pressed && styles.pressed]}
            onPress={() => setSelectedDate(shiftDate(selectedDate, -1))}
          >
            <Text style={styles.navText}>‹</Text>
          </Pressable>
          <View style={styles.dateNavCenter}>
            <Text style={styles.dateTitle}>
              {formatDateHuman(date)} · {label}
            </Text>
            <Text style={styles.dateSub}>
              {items.length > 0 ? `共 ${items.length} 项安排 · 来自系统日历` : '来自系统日历'}
            </Text>
          </View>
          <Pressable
            style={({ pressed }) => [styles.navBtn, pressed && styles.pressed]}
            onPress={() => setSelectedDate(shiftDate(selectedDate, 1))}
          >
            <Text style={styles.navText}>›</Text>
          </Pressable>
        </View>
        <Pressable
          style={({ pressed }) => [styles.refreshBtn, pressed && styles.pressed]}
          onPress={() => void load(true)}
        >
          <Text style={styles.refreshText}>刷新</Text>
        </Pressable>
      </View>

      {!isToday && (
        <Pressable style={styles.backToday} onPress={() => setSelectedDate(today)}>
          <Text style={styles.backTodayText}>回到今天</Text>
        </Pressable>
      )}

      {error.length > 0 && (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{error}</Text>
          <Text style={styles.errorHint}>
            请确认已允许 Cat 访问日历，并在 Android / iOS 设备或模拟器上运行。
          </Text>
        </View>
      )}

      {!loading && isToday && upcoming && (
        <Pressable style={styles.upcomingBox} onPress={() => setSelectedDate(upcoming.date)}>
          <View style={styles.upcomingBody}>
            <Text style={styles.upcomingText}>
              {dateLabel(upcoming.date, today)}有 {upcoming.count} 项安排：{upcoming.firstTitle}（{upcoming.firstTime}）
              {upcoming.count > 1 ? ' 等' : ''}
            </Text>
            <Text style={styles.upcomingLink}>查看 ›</Text>
          </View>
        </Pressable>
      )}

      {loading ? (
        <View style={styles.centerBox}>
          <ActivityIndicator color={colors.primary} />
          <Text style={styles.hintText}>正在读取系统日历…</Text>
        </View>
      ) : items.length === 0 ? (
        <View style={styles.centerBox}>
          <Text style={styles.emptyTitle}>{label}还没有安排</Text>
          <Text style={styles.hintText}>
            去「对话」页说一句：{'\n'}“明天下午三点和张总开会”{'\n'}“提醒我今晚八点吃药”
          </Text>
        </View>
      ) : (
        <>
          {events.length > 0 && (
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>日程</Text>
              {events.map((item) => (
                <ItemCard
                  key={item.id}
                  item={item}
                  deleting={deletingId === item.id}
                  onDelete={() => void remove(item.id)}
                />
              ))}
            </View>
          )}
          {reminders.length > 0 && (
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>提醒</Text>
              {reminders.map((item) => (
                <ItemCard
                  key={item.id}
                  item={item}
                  deleting={deletingId === item.id}
                  onDelete={() => void remove(item.id)}
                />
              ))}
            </View>
          )}
        </>
      )}
    </ScrollView>
  );
}

function ItemCard({ item, deleting, onDelete }: { item: DeviceEvent; deleting: boolean; onDelete: () => void }) {
  const extra = [item.location, item.notes].filter(Boolean).join(' · ');
  return (
    <View style={styles.card}>
      <View style={styles.accent} />
      <View style={styles.cardBody}>
        <Text style={styles.cardTime}>{timeRange(item)}</Text>
        <Text style={styles.cardTitle}>{item.title}</Text>
        {extra.length > 0 && <Text style={styles.cardExtra}>{extra}</Text>}
      </View>
      <Pressable
        style={({ pressed }) => [styles.deleteBtn, (pressed || deleting) && styles.pressed]}
        onPress={onDelete}
        disabled={deleting}
      >
        {deleting ? <ActivityIndicator size="small" color={colors.danger} /> : <Text style={styles.deleteText}>删除</Text>}
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  pressed: { opacity: 0.6 },
  content: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 28, gap: 12 },

  topRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  dateNav: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 4 },
  dateNavCenter: { flex: 1, alignItems: 'center' },
  navBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  navText: { fontSize: 20, lineHeight: 22, color: colors.text, fontWeight: '600' },
  dateTitle: { fontSize: 17, fontWeight: '700', color: colors.text },
  dateSub: { fontSize: 12, color: colors.subtext, marginTop: 2 },
  refreshBtn: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
  },
  refreshText: { fontSize: 13, color: colors.text, fontWeight: '600' },

  backToday: { alignSelf: 'center', paddingHorizontal: 12, paddingVertical: 5 },
  backTodayText: { fontSize: 13, color: colors.primary, fontWeight: '600' },

  upcomingBox: {
    backgroundColor: colors.primarySoft,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  upcomingBody: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  upcomingText: { flex: 1, fontSize: 13, lineHeight: 19, color: colors.text },
  upcomingLink: { fontSize: 13, color: colors.primary, fontWeight: '700' },

  errorBox: {
    backgroundColor: colors.dangerSoft,
    borderRadius: 12,
    padding: 12,
    gap: 4,
  },
  errorText: { color: colors.danger, fontSize: 13, fontWeight: '600' },
  errorHint: { color: colors.subtext, fontSize: 12, lineHeight: 18 },

  centerBox: { alignItems: 'center', paddingVertical: 40, gap: 10, paddingHorizontal: 16 },
  emptyTitle: { fontSize: 17, fontWeight: '600', color: colors.text },
  hintText: { fontSize: 13, lineHeight: 21, color: colors.subtext, textAlign: 'center' },

  section: { gap: 8 },
  sectionTitle: { fontSize: 13, fontWeight: '600', color: colors.subtext, marginLeft: 2 },

  card: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.card,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: colors.border,
    paddingVertical: 12,
    paddingRight: 10,
    overflow: 'hidden',
  },
  accent: { width: 4, alignSelf: 'stretch', backgroundColor: colors.primary, marginRight: 12 },
  cardBody: { flex: 1, gap: 2 },
  cardTime: { fontSize: 13, fontWeight: '700', color: colors.primary },
  cardTitle: { fontSize: 15, fontWeight: '600', color: colors.text },
  cardExtra: { fontSize: 12, color: colors.subtext },
  deleteBtn: { paddingHorizontal: 10, paddingVertical: 8 },
  deleteText: { fontSize: 13, color: colors.danger, fontWeight: '600' },
});
