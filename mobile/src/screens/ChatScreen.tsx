import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { resumeChat, streamChat, type ClientToolResult, type ServerEvent, type ToolCallInfo } from '../api';
import { executeDeviceTool } from '../calendar';
import { colors } from '../theme';

interface ToolStep {
  id: string;
  name: string;
  args?: Record<string, unknown>;
  ok?: boolean;
  summary?: string;
}

interface ChatItem {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  tools: ToolStep[];
  status: 'streaming' | 'done' | 'error';
  error?: string;
  latencyMs?: number;
  steps?: number;
  llm?: string;
}

const TOOL_LABELS: Record<string, string> = {
  create_reminder: '创建提醒',
  create_calendar_event: '创建日程',
  list_today_schedule: '查询日程',
  web_search: '联网搜索',
  get_current_location: '获取当前位置',
  maps_geo: '地图·地址解析',
  maps_text_search: '地图·地点搜索',
  maps_around_search: '地图·周边搜索',
  maps_direction_driving: '地图·驾车路线',
  maps_direction_transit_integrated: '地图·公交路线',
  maps_direction_walking: '地图·步行路线',
  maps_direction_bicycling: '地图·骑行路线',
  maps_weather: '地图·天气查询',
  maps_schema_navi: '地图·导航链接',
};

const SUGGESTIONS = ['今天有什么安排', '明天下午三点和张总开会', '今天深圳天气怎么样', '去宝安机场怎么走'];

const CHAT_SESSION_KEY = 'cat.chat.sessionId.v1';
const CHAT_ITEMS_KEY = 'cat.chat.items.v1';

let seq = 0;
const nextId = (prefix: string) => `${prefix}_${Date.now()}_${seq++}`;
const newSessionId = () => `sess_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;

/**
 * 轻量 Markdown 渲染：模型偶尔仍会输出 **加粗**、[标题](链接)、# 标题，
 * 这里转成 RN 文本节点，避免把 ** 原样显示出来。
 */
function renderInline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re =
    /(\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\s]+\)|`[^`\n]+`|https?:\/\/[A-Za-z0-9\-._~:/?#@!$&'*+,;=%]+|amapuri:\/\/[A-Za-z0-9\-._~:/?#@!$&'*+,;=%]+)/g;
  let last = 0;
  let key = 0;
  const openUrl = (url: string) => {
    void Linking.openURL(url).catch(() => {});
  };
  const pushPlain = (s: string) => {
    if (!s) return;
    const cleaned = s.replace(/(^|\n)\s*#{1,6}\s+/g, '$1').replace(/\*\*/g, '');
    out.push(<Text key={`t${key++}`}>{cleaned}</Text>);
  };
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    pushPlain(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('**')) {
      out.push(
        <Text key={`b${key++}`} style={styles.mdBold}>
          {tok.slice(2, -2)}
        </Text>,
      );
    } else if (tok.startsWith('[')) {
      const lm = tok.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/);
      if (lm) {
        const [, label, url] = lm;
        out.push(
          <Text key={`l${key++}`} style={styles.mdLink} onPress={() => openUrl(url)}>
            {label}
          </Text>,
        );
        if (!label.includes(url) && !label.includes('http')) {
          out.push(<Text key={`u${key++}`}>{` (${url})`}</Text>);
        }
      }
    } else if (tok.startsWith('http') || tok.startsWith('amapuri://')) {
      // 普通 URL / 高德导航 URI：直接可点（amapuri:// 会唤起高德地图 App）
      out.push(
        <Text key={`u${key++}`} style={styles.mdLink} onPress={() => openUrl(tok)}>
          {tok.startsWith('amapuri://') ? '打开高德地图导航' : tok}
        </Text>,
      );
    } else {
      out.push(
        <Text key={`c${key++}`} style={styles.mdCode}>
          {tok.slice(1, -1)}
        </Text>,
      );
    }
    last = m.index + tok.length;
  }
  pushPlain(text.slice(last));
  return out;
}

export function ChatScreen({ onScheduleChanged }: { onScheduleChanged: () => void }) {
  const [items, setItems] = useState<ChatItem[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [webSearchOn, setWebSearchOn] = useState(true);
  const [hydrated, setHydrated] = useState(false);
  const sessionIdRef = useRef('');
  const listRef = useRef<FlatList<ChatItem>>(null);

  // 启动时从本地恢复 sessionId 和上次的聊天记录（重开 App 对话还在，服务端也能接上历史）
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [savedSession, savedItems] = await Promise.all([
          AsyncStorage.getItem(CHAT_SESSION_KEY),
          AsyncStorage.getItem(CHAT_ITEMS_KEY),
        ]);
        let sid = savedSession;
        if (!sid) {
          sid = newSessionId();
          await AsyncStorage.setItem(CHAT_SESSION_KEY, sid);
        }
        if (cancelled) return;
        sessionIdRef.current = sid;
        if (savedItems) {
          const parsed = JSON.parse(savedItems) as ChatItem[];
          if (Array.isArray(parsed) && parsed.length > 0) {
            // 上次没跑完就退出 App 的回复，标记为中断
            const restored = parsed.map((it) =>
              it.role === 'assistant' && it.status === 'streaming'
                ? { ...it, status: 'error' as const, error: '上次回复被中断了' }
                : it,
            );
            setItems(restored);
          }
        }
      } catch {
        // 本地存储不可用时退回纯内存状态
      } finally {
        if (!cancelled) setHydrated(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // 聊天记录变化时防抖写入本地（流式输出时不会每个字都写盘）
  useEffect(() => {
    if (!hydrated) return;
    const timer = setTimeout(() => {
      void AsyncStorage.setItem(CHAT_ITEMS_KEY, JSON.stringify(items));
    }, 300);
    return () => clearTimeout(timer);
  }, [items, hydrated]);
  /** 用户当前是否在列表底部附近：只有接近底部时才自动滚到底，避免阅读/展开工具卡片时被拽走 */
  const nearBottomRef = useRef(true);

  const scrollToEnd = useCallback((force = false) => {
    if (!force && !nearBottomRef.current) return;
    requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));
  }, []);

  const patchAssistant = useCallback((assistantId: string, patch: (item: ChatItem) => ChatItem) => {
    setItems((prev) => prev.map((it) => (it.id === assistantId ? patch(it) : it)));
  }, []);

  const send = useCallback(
    async (raw?: string) => {
      const message = (raw ?? input).trim();
      if (!message || sending) return;
      setInput('');
      setSending(true);

      if (!sessionIdRef.current) {
        sessionIdRef.current = newSessionId();
        void AsyncStorage.setItem(CHAT_SESSION_KEY, sessionIdRef.current);
      }

      const assistantId = nextId('a');
      setItems((prev) => [
        ...prev,
        { id: nextId('u'), role: 'user', text: message, tools: [], status: 'done' },
        { id: assistantId, role: 'assistant', text: '', tools: [], status: 'streaming' },
      ]);
      nearBottomRef.current = true;
      scrollToEnd();

      let toolUsed = false;
      let pendingRunId: string | null = null;
      let pendingCalls: ToolCallInfo[] = [];

      const onEvent = (ev: ServerEvent) => {
        switch (ev.type) {
          case 'meta':
            patchAssistant(assistantId, (it) => ({ ...it, llm: ev.llm }));
            break;
          case 'delta':
            patchAssistant(assistantId, (it) => ({ ...it, text: it.text + ev.text }));
            scrollToEnd();
            break;
          case 'tool_call':
            toolUsed = true;
            patchAssistant(assistantId, (it) => ({
              ...it,
              tools: [...it.tools, { id: ev.id, name: ev.name, args: ev.arguments }],
            }));
            scrollToEnd();
            break;
          case 'tool_pending':
            pendingRunId = ev.runId;
            pendingCalls = ev.calls;
            break;
          case 'tool_result':
            patchAssistant(assistantId, (it) => ({
              ...it,
              tools: it.tools.map((t) => (t.id === ev.id ? { ...t, ok: ev.ok, summary: ev.summary } : t)),
            }));
            break;
          case 'done':
            patchAssistant(assistantId, (it) => ({
              ...it,
              status: 'done',
              latencyMs: ev.latencyMs,
              steps: ev.steps,
            }));
            break;
          case 'error':
            patchAssistant(assistantId, (it) => ({ ...it, status: 'error', error: ev.message }));
            break;
        }
      };

      try {
        await streamChat({ sessionId: sessionIdRef.current, message, webSearch: webSearchOn, onEvent });

        // 工具在手机端执行（读写系统日历）；执行完把结果回传，让服务端继续本轮 Agent 循环
        let guard = 0;
        while (pendingRunId && pendingCalls.length > 0 && guard < 5) {
          guard += 1;
          const runId = pendingRunId;
          const calls = pendingCalls;
          pendingRunId = null;
          pendingCalls = [];
          const results: ClientToolResult[] = [];
          for (const call of calls) {
            const result = await executeDeviceTool(call.id, call.name, call.arguments);
            results.push(result);
            patchAssistant(assistantId, (it) => ({
              ...it,
              tools: it.tools.map((t) => (t.id === call.id ? { ...t, ok: result.ok, summary: result.summary } : t)),
            }));
            if (result.ok) onScheduleChanged();
          }
          await resumeChat({ runId, results, onEvent });
        }

        patchAssistant(assistantId, (it) => (it.status === 'streaming' ? { ...it, status: 'done' } : it));
        if (toolUsed) onScheduleChanged();
      } catch (err) {
        const msg = err instanceof Error ? err.message : '请求失败，请检查网络或后端是否已启动';
        patchAssistant(assistantId, (it) => {
          const partial = it.text || (it.tools.length > 0 ? it.tools.map((t) => t.summary).filter(Boolean).join('\n') : '');
          return {
            ...it,
            status: 'error',
            error: msg,
            text: partial ? `${partial}\n\n（请求中断：${msg}）` : '',
          };
        });
      } finally {
        setSending(false);
        scrollToEnd();
      }
    },
    [input, sending, webSearchOn, patchAssistant, scrollToEnd, onScheduleChanged],
  );

  return (
    <KeyboardAvoidingView
      style={styles.flex}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={Platform.OS === 'ios' ? 96 : 0}
    >
      <FlatList
        ref={listRef}
        data={items}
        keyExtractor={(it) => it.id}
        style={styles.flex}
        contentContainerStyle={[styles.listContent, items.length === 0 && styles.listContentEmpty]}
        onScroll={(e) => {
          const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
          const distanceToBottom = contentSize.height - (contentOffset.y + layoutMeasurement.height);
          nearBottomRef.current = distanceToBottom < 80;
        }}
        scrollEventThrottle={16}
        keyboardShouldPersistTaps="handled"
        ListEmptyComponent={<EmptyState onPick={(s) => void send(s)} />}
        renderItem={({ item }) => <MessageBubble item={item} />}
      />

      <View style={styles.inputBar}>
        <View style={styles.inputRow}>
          <TextInput
            style={styles.input}
            value={input}
            onChangeText={setInput}
            placeholder="例如：明天下午三点和张总开会"
            placeholderTextColor={colors.faint}
            multiline
            maxLength={500}
            editable={!sending}
            returnKeyType="send"
            onSubmitEditing={() => void send()}
          />
          <Pressable
            style={({ pressed }) => [
              styles.sendBtn,
              (sending || !input.trim()) && styles.sendBtnDisabled,
              pressed && styles.pressed,
            ]}
            onPress={() => void send()}
            disabled={sending || !input.trim()}
          >
            {sending ? (
              <ActivityIndicator size="small" color="#FFFFFF" />
            ) : (
              <Text style={styles.sendText}>发送</Text>
            )}
          </Pressable>
        </View>
        <View style={styles.toggleRow}>
          <Pressable
            style={({ pressed }) => [
              styles.searchToggle,
              webSearchOn && styles.searchToggleOn,
              pressed && styles.pressed,
            ]}
            onPress={() => setWebSearchOn((v) => !v)}
            accessibilityRole="switch"
            accessibilityState={{ checked: webSearchOn }}
          >
            <Text style={[styles.searchToggleText, webSearchOn && styles.searchToggleTextOn]}>
              🌐 联网搜索{webSearchOn ? '' : '（已关闭）'}
            </Text>
          </Pressable>
        </View>
      </View>
    </KeyboardAvoidingView>
  );
}

function EmptyState({ onPick }: { onPick: (text: string) => void }) {
  return (
    <View style={styles.empty}>
      <Text style={styles.emptyTitle}>你好，我是 Cat</Text>
      <Text style={styles.emptyDesc}>
        我可以帮你管理日程与提醒：说一句话，我会调用工具把事情落到日程里。
      </Text>
      <View style={styles.suggestions}>
        {SUGGESTIONS.map((s) => (
          <Pressable
            key={s}
            style={({ pressed }) => [styles.suggestion, pressed && styles.pressed]}
            onPress={() => onPick(s)}
          >
            <Text style={styles.suggestionText}>{s}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

function MessageBubble({ item }: { item: ChatItem }) {
  if (item.role === 'user') {
    return (
      <View style={[styles.row, styles.rowUser]}>
        <View style={styles.userBubble}>
          <Text style={styles.userText}>{item.text}</Text>
        </View>
      </View>
    );
  }

  const waiting =
    item.status === 'streaming' && item.text.length === 0 && item.tools.every((t) => t.ok !== undefined);

  return (
    <View style={[styles.row, styles.rowAssistant]}>
      <View style={styles.assistantBubble}>
        <ToolGroup tools={item.tools} />
        {item.text.length > 0 && (
          <Text style={[styles.assistantText, item.status === 'error' && styles.errorText]}>
            {renderInline(item.text)}
          </Text>
        )}
        {item.status === 'error' && item.error && item.text.length === 0 && (
          <Text style={styles.errorText}>{item.error}</Text>
        )}
        {waiting && (
          <View style={styles.waitingRow}>
            <ActivityIndicator size="small" color={colors.primary} />
            <Text style={styles.waitingText}>
              {item.tools.length > 0 ? '正在整理结果…' : '思考中…'}
            </Text>
          </View>
        )}
        {item.status === 'done' && item.latencyMs != null && (
          <Text style={styles.metaText}>
            {item.steps && item.steps > 1 ? `Agent ${item.steps} 步 · ` : ''}
            {(item.latencyMs / 1000).toFixed(1)}s
          </Text>
        )}
      </View>
    </View>
  );
}

function summarizeToolNames(tools: ToolStep[]): string {
  const counts = new Map<string, number>();
  for (const t of tools) {
    const label = TOOL_LABELS[t.name] ?? t.name;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts.entries()].map(([label, n]) => (n > 1 ? `${label}×${n}` : label)).join('、');
}

/** 多个工具调用合成一个折叠组：执行中自动展开，完成后收起成一行；单个工具保持原样 */
function ToolGroup({ tools }: { tools: ToolStep[] }) {
  const [expanded, setExpanded] = useState(false);
  if (tools.length === 0) return null;
  if (tools.length === 1) return <ToolCard step={tools[0]} />;

  const running = tools.some((t) => t.ok === undefined);
  const failed = tools.filter((t) => t.ok === false).length;
  const stateText = running ? '执行中…' : failed > 0 ? `${tools.length - failed} 完成 · ${failed} 失败` : '全部完成';
  const showDetail = running || expanded;

  return (
    <View style={styles.toolGroup}>
      <Pressable
        style={({ pressed }) => [styles.toolGroupHeader, pressed && styles.pressed]}
        onPress={() => {
          if (!running) setExpanded((v) => !v);
        }}
        disabled={running}
      >
        <View style={styles.toolGroupHeaderLeft}>
          <Text style={styles.toolGroupTitle}>工具调用 · {tools.length} 个</Text>
          <Text style={styles.toolGroupSub} numberOfLines={1}>
            {summarizeToolNames(tools)}
          </Text>
        </View>
        <View style={styles.toolGroupRight}>
          <Text
            style={[
              styles.toolState,
              running ? styles.toolPending : failed > 0 ? styles.toolFail : styles.toolOk,
            ]}
          >
            {stateText}
          </Text>
          {!running && <Text style={styles.toolToggle}>{expanded ? '收起 ▲' : '展开 ▼'}</Text>}
        </View>
      </Pressable>
      {showDetail && (
        <View style={styles.toolGroupBody}>
          {tools.map((t) => (
            <ToolCard key={t.id} step={t} />
          ))}
        </View>
      )}
    </View>
  );
}

function ToolCard({ step }: { step: ToolStep }) {
  const label = TOOL_LABELS[step.name] ?? step.name;
  const done = step.ok !== undefined;
  return (
    <View style={styles.toolCard}>
      <View style={styles.toolHeader}>
        <Text style={styles.toolName}>工具调用 · {label}</Text>
        <Text
          style={[
            styles.toolState,
            done ? (step.ok ? styles.toolOk : styles.toolFail) : styles.toolPending,
          ]}
        >
          {done ? (step.ok ? '完成' : '失败') : '执行中'}
        </Text>
      </View>
      {step.summary ? (
        <Text style={styles.toolSummary}>{step.summary}</Text>
      ) : step.args && Object.keys(step.args).length > 0 ? (
        <Text style={styles.toolArgs} numberOfLines={3}>
          {JSON.stringify(step.args)}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  pressed: { opacity: 0.7 },
  listContent: { paddingHorizontal: 14, paddingVertical: 12, gap: 10 },
  listContentEmpty: { flexGrow: 1, justifyContent: 'center' },

  empty: { paddingHorizontal: 16, paddingBottom: 24 },
  emptyTitle: { fontSize: 22, fontWeight: '700', color: colors.text, marginBottom: 8 },
  emptyDesc: { fontSize: 14, lineHeight: 21, color: colors.subtext, marginBottom: 16 },
  suggestions: { gap: 8 },
  suggestion: {
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 11,
  },
  suggestionText: { fontSize: 14, color: colors.text },

  row: { flexDirection: 'row' },
  rowUser: { justifyContent: 'flex-end' },
  rowAssistant: { justifyContent: 'flex-start' },
  userBubble: {
    maxWidth: '82%',
    backgroundColor: colors.userBubble,
    borderRadius: 16,
    borderBottomRightRadius: 4,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  userText: { color: colors.userText, fontSize: 15, lineHeight: 22 },
  assistantBubble: {
    maxWidth: '92%',
    backgroundColor: colors.card,
    borderRadius: 16,
    borderBottomLeftRadius: 4,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderWidth: 1,
    borderColor: colors.border,
    gap: 8,
  },
  assistantText: { fontSize: 15, lineHeight: 23, color: colors.text },
  mdBold: { fontWeight: '700' },
  mdLink: { color: colors.primary, textDecorationLine: 'underline' },
  mdCode: { fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' }), fontSize: 13 },
  errorText: { color: colors.danger, fontSize: 14, lineHeight: 21 },
  waitingRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  waitingText: { fontSize: 13, color: colors.subtext },
  metaText: { fontSize: 11, color: colors.faint },

  toolGroup: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    backgroundColor: colors.toolBg,
    overflow: 'hidden',
  },
  toolGroupHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  toolGroupHeaderLeft: { flex: 1, gap: 2 },
  toolGroupRight: { alignItems: 'flex-end', gap: 3 },
  toolToggle: { fontSize: 11, fontWeight: '700', color: colors.primary },
  toolGroupTitle: { fontSize: 12, fontWeight: '600', color: colors.text },
  toolGroupSub: { fontSize: 11, color: colors.subtext },
  toolGroupBody: {
    gap: 6,
    marginLeft: 12,
    marginRight: 8,
    marginBottom: 8,
    paddingLeft: 10,
    borderLeftWidth: 2,
    borderLeftColor: colors.border,
  },
  toolCard: {
    backgroundColor: colors.toolBg,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 4,
  },
  toolHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  toolName: { fontSize: 12, fontWeight: '600', color: colors.text },
  toolState: { fontSize: 11, fontWeight: '600' },
  toolOk: { color: colors.success },
  toolFail: { color: colors.danger },
  toolPending: { color: colors.primary },
  toolSummary: { fontSize: 12, lineHeight: 18, color: colors.subtext },
  toolArgs: { fontSize: 11, lineHeight: 16, color: colors.faint },

  inputBar: {
    gap: 8,
    paddingHorizontal: 12,
    paddingTop: 8,
    paddingBottom: 10,
    backgroundColor: colors.card,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  inputRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 8 },
  toggleRow: { flexDirection: 'row', alignItems: 'center' },
  searchToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.bg,
  },
  searchToggleOn: { backgroundColor: colors.primarySoft, borderColor: colors.primary },
  searchToggleText: { fontSize: 12, fontWeight: '600', color: colors.subtext },
  searchToggleTextOn: { color: colors.primary },
  input: {
    flex: 1,
    minHeight: 42,
    maxHeight: 110,
    backgroundColor: colors.bg,
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingTop: 10,
    paddingBottom: 10,
    fontSize: 15,
    color: colors.text,
  },
  sendBtn: {
    minWidth: 64,
    height: 42,
    borderRadius: 14,
    backgroundColor: colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 14,
  },
  sendBtnDisabled: { backgroundColor: '#A9BEEB' },
  sendText: { color: '#FFFFFF', fontSize: 15, fontWeight: '600' },
});
