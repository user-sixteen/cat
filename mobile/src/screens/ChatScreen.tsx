import { Ionicons, MaterialCommunityIcons } from '@expo/vector-icons';
import { RecordingPresets, requestRecordingPermissionsAsync, setAudioModeAsync, useAudioRecorder } from 'expo-audio';
import { EncodingType, readAsStringAsync } from 'expo-file-system/legacy';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Alert,
  Animated,
  FlatList,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { deleteMemories, deleteServerSessions, fetchMemories, resumeChat, streamChat, type ClientToolResult, type MemoryItem, type ServerEvent, type ToolCallInfo } from '../api';
import { transcribeAudio } from '../asr';
import { executeDeviceTool } from '../calendar';
import { getDeviceId } from '../device';
import {
  loadConversations,
  makeConversation,
  saveConversations,
  titleFromItems,
  type ChatItem,
  type Conversation,
  type ToolStep,
} from '../chat-store';
import { colors } from '../theme';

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

const MEMORY_KIND_LABELS: Record<string, string> = {
  fact: '事实',
  preference: '偏好',
  event: '事件',
  task: '待办',
};

let seq = 0;
const nextId = (prefix: string) => `${prefix}_${Date.now()}_${seq++}`;

function formatConvTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

/** 欢迎页「每日一句」：日期由本地时间生成，寄语先用固定文案 */
function formatDailyLine(d: Date = new Date()): string {
  return `今天是${d.getMonth() + 1}月${d.getDate()}日，星期${WEEKDAYS[d.getDay()]}，新的一天，愿你心里有光，眼里有景，忙有所值，闲有所趣，所求皆如愿，所行皆坦途。`;
}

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
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState('');
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [webSearchOn, setWebSearchOn] = useState(true);
  const [hydrated, setHydrated] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerSearch, setDrawerSearch] = useState('');
  const [selectMode, setSelectMode] = useState(false);
  const [recordsCollapsed, setRecordsCollapsed] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [memoryVisible, setMemoryVisible] = useState(false);
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memoryError, setMemoryError] = useState('');
  const [memoryEnabled, setMemoryEnabled] = useState(true);
  const [memoryReady, setMemoryReady] = useState(true);
  const [inputMode, setInputMode] = useState<'text' | 'voice'>('text');
  const [holding, setHolding] = useState(false);
  const [voiceHint, setVoiceHint] = useState('');
  const activeIdRef = useRef('');
  const deviceIdRef = useRef('');
  const holdingRef = useRef(false);
  const holdStartRef = useRef(0);
  const voiceHintTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingStartRef = useRef<Promise<boolean> | null>(null);
  const recordingStartedRef = useRef(false);
  const voiceRecorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);
  const { width: winWidth } = useWindowDimensions();
  const drawerWidth = Math.min(320, Math.round(winWidth * 0.82));
  const drawerAnim = useRef(new Animated.Value(0)).current;
  const listRef = useRef<FlatList<ChatItem>>(null);
  /** 用户当前是否在列表底部附近：只有接近底部时才自动滚到底，避免阅读/展开工具卡片时被拽走 */
  const nearBottomRef = useRef(true);

  const activeConversation = conversations.find((c) => c.id === activeId);
  const items = activeConversation?.items ?? [];
  const filteredConversations = useMemo(() => {
    const q = drawerSearch.trim().toLowerCase();
    if (!q) return conversations;
    return conversations.filter((c) => {
      if ((c.title || '').toLowerCase().includes(q)) return true;
      return c.items.some((it) => it.text.toLowerCase().includes(q));
    });
  }, [conversations, drawerSearch]);

  // 启动时从本地恢复全部对话记录和当前会话
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const loaded = await loadConversations();
      if (cancelled) return;
      activeIdRef.current = loaded.activeId;
      setConversations(loaded.conversations);
      setActiveId(loaded.activeId);
      setHydrated(true);
    })();
    // 设备标识：长期记忆按设备隔离
    void getDeviceId()
      .then((id) => {
        deviceIdRef.current = id;
      })
      .catch(() => {
        // 读取失败时发送前会再试一次
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 对话记录变化时防抖写入本地（流式输出时不会每个字都写盘）
  useEffect(() => {
    if (!hydrated) return;
    const timer = setTimeout(() => {
      void saveConversations(conversations, activeId);
    }, 300);
    return () => clearTimeout(timer);
  }, [conversations, activeId, hydrated]);

  const scrollToEnd = useCallback((force = false) => {
    if (!force && !nearBottomRef.current) return;
    requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));
  }, []);

  /** 更新某个对话的消息列表并刷新标题/更新时间 */
  const updateConversation = useCallback((convId: string, updater: (prev: ChatItem[]) => ChatItem[]) => {
    setConversations((convs) =>
      convs.map((c) => {
        if (c.id !== convId) return c;
        const next = updater(c.items);
        return { ...c, items: next, title: titleFromItems(next), updatedAt: Date.now() };
      }),
    );
  }, []);

  const openDrawer = useCallback(() => {
    setDrawerSearch('');
    setSelectMode(false);
    setRecordsCollapsed(false);
    setSelectedIds(new Set());
    drawerAnim.setValue(0);
    setDrawerOpen(true);
    Animated.timing(drawerAnim, { toValue: 1, duration: 200, useNativeDriver: true }).start();
  }, [drawerAnim]);

  const closeDrawer = useCallback(() => {
    Animated.timing(drawerAnim, { toValue: 0, duration: 180, useNativeDriver: true }).start(({ finished }) => {
      if (finished) setDrawerOpen(false);
    });
  }, [drawerAnim]);

  const startNewConversation = useCallback(() => {
    const conv = makeConversation();
    activeIdRef.current = conv.id;
    setConversations((prev) => [conv, ...prev]);
    setActiveId(conv.id);
    closeDrawer();
    setSelectMode(false);
    setSelectedIds(new Set());
    nearBottomRef.current = true;
  }, [closeDrawer]);

  const openConversation = useCallback(
    (id: string) => {
      activeIdRef.current = id;
      setActiveId(id);
      closeDrawer();
      setSelectMode(false);
      setSelectedIds(new Set());
      nearBottomRef.current = true;
    },
    [closeDrawer],
  );

  const enterSelectMode = useCallback(() => {
    setDrawerSearch('');
    setSelectedIds(new Set());
    setSelectMode(true);
    setRecordsCollapsed(false);
  }, []);

  const exitSelectMode = useCallback(() => {
    setSelectMode(false);
    setSelectedIds(new Set());
  }, []);

  const toggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleSelectAll = useCallback(() => {
    setSelectedIds((prev) =>
      prev.size === conversations.length ? new Set() : new Set(conversations.map((c) => c.id)),
    );
  }, [conversations]);

  const deleteSelected = useCallback(() => {
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    Alert.alert('删除对话', `确定删除选中的 ${ids.length} 条对话记录吗？删除后不可恢复。`, [
      { text: '取消', style: 'cancel' },
      {
        text: '删除',
        style: 'destructive',
        onPress: () => {
          const idSet = new Set(ids);
          let remaining = conversations.filter((c) => !idSet.has(c.id));
          let nextActive = activeIdRef.current;
          if (remaining.length === 0) {
            const fresh = makeConversation();
            remaining = [fresh];
            nextActive = fresh.id;
          } else if (idSet.has(nextActive)) {
            nextActive = remaining[0].id;
          }
          activeIdRef.current = nextActive;
          setConversations(remaining);
          setActiveId(nextActive);
          setSelectedIds(new Set());
          setSelectMode(false);
          void deleteServerSessions(ids).catch(() => {
            // 服务端删除失败（离线等）不影响本地删除
          });
        },
      },
    ]);
  }, [selectedIds, conversations]);

  const loadMemories = useCallback(async () => {
    setMemoryLoading(true);
    setMemoryError('');
    try {
      const deviceId = deviceIdRef.current || (await getDeviceId());
      deviceIdRef.current = deviceId;
      const res = await fetchMemories(deviceId);
      setMemories(res.memories);
      setMemoryEnabled(res.enabled);
      setMemoryReady(res.ready);
    } catch (err) {
      setMemoryError(err instanceof Error ? err.message : '读取记忆失败');
    } finally {
      setMemoryLoading(false);
    }
  }, []);

  const openMemory = useCallback(() => {
    setMemoryVisible(true);
    void loadMemories();
  }, [loadMemories]);

  const openMemoryFromDrawer = useCallback(() => {
    closeDrawer();
    setTimeout(() => openMemory(), 220);
  }, [closeDrawer, openMemory]);

  const removeMemory = useCallback((id: string) => {
    Alert.alert('删除记忆', '确定删除这条长期记忆吗？删除后模型不会再记得它。', [
      { text: '取消', style: 'cancel' },
      {
        text: '删除',
        style: 'destructive',
        onPress: () => {
          void (async () => {
            try {
              const deviceId = deviceIdRef.current || (await getDeviceId());
              deviceIdRef.current = deviceId;
              await deleteMemories(deviceId, [id]);
              setMemories((prev) => prev.filter((m) => m.id !== id));
            } catch (err) {
              Alert.alert('删除失败', err instanceof Error ? err.message : '请检查网络或后端');
            }
          })();
        },
      },
    ]);
  }, []);

  const clearAllMemories = useCallback(() => {
    if (memories.length === 0) return;
    Alert.alert('清空长期记忆', `确定清空全部 ${memories.length} 条长期记忆吗？清空后不可恢复。`, [
      { text: '取消', style: 'cancel' },
      {
        text: '清空',
        style: 'destructive',
        onPress: () => {
          void (async () => {
            try {
              const deviceId = deviceIdRef.current || (await getDeviceId());
              deviceIdRef.current = deviceId;
              await deleteMemories(deviceId);
              setMemories([]);
            } catch (err) {
              Alert.alert('清空失败', err instanceof Error ? err.message : '请检查网络或后端');
            }
          })();
        },
      },
    ]);
  }, [memories.length]);

  const send = useCallback(
    async (raw?: string) => {
      const message = (raw ?? input).trim();
      if (!message || sending) return;
      const convId = activeIdRef.current;
      if (!convId) return;
      let deviceId = deviceIdRef.current;
      if (!deviceId) {
        deviceId = await getDeviceId();
        deviceIdRef.current = deviceId;
      }
      setInput('');
      setSending(true);

      const assistantId = nextId('a');
      const patchAssistant = (targetId: string, patch: (item: ChatItem) => ChatItem) => {
        updateConversation(convId, (prev) => prev.map((it) => (it.id === targetId ? patch(it) : it)));
      };
      updateConversation(convId, (prev) => [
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
        await streamChat({ sessionId: convId, message, deviceId, webSearch: webSearchOn, onEvent });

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
    [input, sending, webSearchOn, updateConversation, scrollToEnd, onScheduleChanged],
  );

  const showVoiceHint = useCallback((text: string, autoClearMs = 0) => {
    if (voiceHintTimer.current) {
      clearTimeout(voiceHintTimer.current);
      voiceHintTimer.current = null;
    }
    setVoiceHint(text);
    if (autoClearMs > 0) {
      voiceHintTimer.current = setTimeout(() => {
        setVoiceHint('');
        voiceHintTimer.current = null;
      }, autoClearMs);
    }
  }, []);

  useEffect(
    () => () => {
      if (voiceHintTimer.current) clearTimeout(voiceHintTimer.current);
      if (voiceRecorder.isRecording) void voiceRecorder.stop().catch(() => {});
    },
    [voiceRecorder],
  );

  const switchInputMode = useCallback(
    (mode: 'text' | 'voice') => {
      holdingRef.current = false;
      pendingStartRef.current = null;
      setHolding(false);
      setVoiceHint('');
      if (recordingStartedRef.current || voiceRecorder.isRecording) {
        recordingStartedRef.current = false;
        void voiceRecorder.stop().catch(() => {});
      }
      setInputMode(mode);
    },
    [voiceRecorder],
  );

  const startHold = useCallback(() => {
    if (sending) return;
    if (Platform.OS === 'web') {
      showVoiceHint('语音输入请在手机 App 上使用', 3000);
      return;
    }
    holdingRef.current = true;
    holdStartRef.current = Date.now();
    setHolding(true);
    showVoiceHint('');
    const resetRecorder = async () => {
      try {
        await voiceRecorder.stop();
      } catch {
        // 未开始录音时 stop 可能报错，忽略
      }
    };
    const task = (async (): Promise<boolean> => {
      try {
        const perm = await requestRecordingPermissionsAsync();
        if (!perm.granted) {
          showVoiceHint('需要麦克风权限才能语音输入，请在系统设置里允许', 5000);
          return false;
        }
        // 等权限弹窗期间用户可能已经松手：此时不要再 prepare，避免留下已 prepare 的会话
        if (!holdingRef.current) return false;
        await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
        if (!holdingRef.current) return false;
        try {
          await voiceRecorder.prepareToRecordAsync();
        } catch (prepErr) {
          // 上一次会话未释放（如权限弹窗/快速松手）时先 stop 释放，再重试一次
          if (!/already been prepared/i.test(String((prepErr as Error)?.message ?? ''))) throw prepErr;
          await resetRecorder();
          if (!holdingRef.current) return false;
          await voiceRecorder.prepareToRecordAsync();
        }
        if (!holdingRef.current) {
          await resetRecorder();
          return false;
        }
        voiceRecorder.record();
        recordingStartedRef.current = true;
        return true;
      } catch (err) {
        showVoiceHint(err instanceof Error ? `录音启动失败：${err.message}` : '录音启动失败', 5000);
        return false;
      }
    })();
    pendingStartRef.current = task;
    void task.then((ok) => {
      if (!ok && pendingStartRef.current === task) {
        pendingStartRef.current = null;
        if (holdingRef.current) {
          holdingRef.current = false;
          setHolding(false);
        }
      }
    });
  }, [sending, showVoiceHint, voiceRecorder]);

  const finishHold = useCallback(async () => {
    if (!holdingRef.current) return;
    holdingRef.current = false;
    setHolding(false);
    const ms = Date.now() - holdStartRef.current;
    const startTask = pendingStartRef.current;
    pendingStartRef.current = null;
    const started = startTask ? await startTask.catch(() => false) : recordingStartedRef.current;
    recordingStartedRef.current = false;

    const stopRecorder = async () => {
      try {
        await voiceRecorder.stop();
      } catch {
        // 忽略停止异常
      }
      try {
        await setAudioModeAsync({ allowsRecording: false, playsInSilentMode: true });
      } catch {
        // 忽略
      }
    };

    if (!started) {
      if (ms < 400) showVoiceHint('按住说话，松开结束', 2000);
      return;
    }
    if (sending || ms < 400) {
      await stopRecorder();
      if (ms < 400 && !sending) showVoiceHint('按住说话，松开结束', 2000);
      return;
    }

    try {
      await stopRecorder();
      const uri = voiceRecorder.uri;
      if (!uri) {
        showVoiceHint('没有录到音频，请再试一次', 3000);
        return;
      }
      showVoiceHint('识别中…');
      const base64 = await readAsStringAsync(uri, { encoding: EncodingType.Base64 });
      const ext = (uri.split('.').pop() ?? 'm4a').toLowerCase();
      const format = ['m4a', 'mp4', 'aac'].includes(ext) ? 'm4a' : ext;
      // 交给后端 /api/asr/transcribe 代理阿里云 qwen3-asr-flash（Key 只放服务端）
      const result = await transcribeAudio({ audio: base64, format, language: 'zh' });
      if (result.ok) {
        const text = result.text.trim();
        if (!text) {
          showVoiceHint('没听清，请再说一次', 2500);
          return;
        }
        setVoiceHint('');
        void send(text);
      } else {
        showVoiceHint(result.message, 6000);
      }
    } catch (err) {
      showVoiceHint(err instanceof Error ? `语音识别失败：${err.message}` : '语音识别失败', 5000);
    }
  }, [sending, showVoiceHint, send, voiceRecorder]);

  return (
    <KeyboardAvoidingView
      style={styles.flex}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={Platform.OS === 'ios' ? 96 : 0}
    >
      <View style={styles.chatToolbar}>
        <Pressable
          style={({ pressed }) => [styles.toolbarIconBtn, pressed && styles.pressed]}
          onPress={openDrawer}
          accessibilityRole="button"
          accessibilityLabel="打开侧栏（对话记录与长期记忆）"
        >
          <Ionicons name="menu" size={20} color={colors.text} />
        </Pressable>
        <Pressable
          style={({ pressed }) => [styles.toolbarBtn, pressed && styles.pressed]}
          onPress={startNewConversation}
        >
          <Text style={styles.toolbarBtnText}>＋ 新对话</Text>
        </Pressable>
      </View>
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
              🌐 联网搜索{webSearchOn ? '（开启）' : '（关闭）'}
            </Text>
          </Pressable>
        </View>
        {inputMode === 'text' ? (
          <View style={styles.inputRow}>
            <TextInput
              style={styles.input}
              value={input}
              onChangeText={setInput}
              placeholder="例如：明天下午三点开会"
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
                <Ionicons name="arrow-up" size={22} color="#FFFFFF" />
              )}
            </Pressable>
            <Pressable
              style={({ pressed }) => [styles.modeBtn, pressed && styles.pressed]}
              onPress={() => switchInputMode('voice')}
              accessibilityRole="button"
              accessibilityLabel="切换到语音输入"
            >
              <Ionicons name="volume-medium-outline" size={22} color={colors.text} />
            </Pressable>
          </View>
        ) : (
          <View style={styles.inputRow}>
            <Pressable
              style={({ pressed }) => [
                styles.holdBtn,
                holding && styles.holdBtnActive,
                sending && styles.holdBtnDisabled,
                pressed && !holding && styles.pressed,
              ]}
              onPressIn={startHold}
              onPressOut={() => void finishHold()}
              disabled={sending}
              accessibilityRole="button"
              accessibilityLabel="按住说话"
            >
              <Text style={[styles.holdBtnText, holding && styles.holdBtnTextActive]}>
                {holding ? '松开 结束' : '按住 说话'}
              </Text>
            </Pressable>
            <Pressable
              style={({ pressed }) => [styles.modeBtn, pressed && styles.pressed]}
              onPress={() => switchInputMode('text')}
              accessibilityRole="button"
              accessibilityLabel="切换到文字输入"
            >
              <MaterialCommunityIcons name="keyboard-outline" size={24} color={colors.text} />
            </Pressable>
          </View>
        )}
        {voiceHint ? <Text style={styles.voiceHint}>{voiceHint}</Text> : null}
      </View>

      <Modal visible={drawerOpen} transparent animationType="none" statusBarTranslucent onRequestClose={closeDrawer}>
        <View style={styles.drawerRoot}>
          <Pressable style={styles.drawerMask} onPress={closeDrawer} />
          <Animated.View
            style={[
              styles.drawerPanel,
              {
                width: drawerWidth,
                transform: [
                  {
                    translateX: drawerAnim.interpolate({
                      inputRange: [0, 1],
                      outputRange: [-drawerWidth, 0],
                    }),
                  },
                ],
              },
            ]}
          >
            {!selectMode && recordsCollapsed ? (
              <View style={styles.drawerCollapsedRow}>
                <Pressable
                  style={({ pressed }) => [styles.drawerCard, pressed && styles.pressed]}
                  onPress={() => setRecordsCollapsed(false)}
                  accessibilityRole="button"
                  accessibilityLabel="展开对话记录"
                >
                  <Text style={styles.drawerMemoryText}>对话记录（{conversations.length}）</Text>
                  <Ionicons name="chevron-down" size={18} color={colors.faint} />
                </Pressable>
                <Pressable
                  onPress={closeDrawer}
                  hitSlop={10}
                  style={({ pressed }) => [styles.drawerCollapseIconBtn, pressed && styles.pressed]}
                  accessibilityRole="button"
                  accessibilityLabel="收起侧栏"
                >
                  <View style={styles.collapseLineLong} />
                  <View style={styles.collapseLineShort} />
                </Pressable>
              </View>
            ) : (
              <View style={styles.drawerHeader}>
                <Pressable
                  style={({ pressed }) => [styles.drawerTitleRow, pressed && styles.pressed]}
                  onPress={() => {
                    if (!selectMode) setRecordsCollapsed((v) => !v);
                  }}
                  disabled={selectMode}
                  accessibilityRole="button"
                  accessibilityLabel="收起对话记录"
                >
                  <Text style={styles.drawerTitle}>
                    {selectMode ? '选择对话' : `对话记录（${conversations.length}）`}
                  </Text>
                  {!selectMode && <Ionicons name="chevron-up" size={16} color={colors.subtext} />}
                </Pressable>
                {selectMode ? (
                  <Pressable
                    onPress={exitSelectMode}
                    hitSlop={8}
                    style={({ pressed }) => [styles.drawerCloseIconBtn, pressed && styles.pressed]}
                    accessibilityRole="button"
                    accessibilityLabel="退出选择"
                  >
                    <Ionicons name="close" size={18} color={colors.text} />
                  </Pressable>
                ) : (
                  <Pressable
                    onPress={closeDrawer}
                    hitSlop={10}
                    style={({ pressed }) => [styles.drawerCollapseIconBtn, pressed && styles.pressed]}
                    accessibilityRole="button"
                    accessibilityLabel="收起侧栏"
                  >
                    <View style={styles.collapseLineLong} />
                    <View style={styles.collapseLineShort} />
                  </Pressable>
                )}
              </View>
            )}

            {!recordsCollapsed && !selectMode && (
              <View style={styles.drawerSearchBox}>
                <Ionicons name="search" size={16} color={colors.faint} />
                <TextInput
                  style={styles.drawerSearchInput}
                  value={drawerSearch}
                  onChangeText={setDrawerSearch}
                  placeholder="搜索对话内容…"
                  placeholderTextColor={colors.faint}
                  returnKeyType="search"
                  autoCorrect={false}
                />
                {drawerSearch.length > 0 && (
                  <Pressable onPress={() => setDrawerSearch('')} hitSlop={8}>
                    <Ionicons name="close-circle" size={16} color={colors.faint} />
                  </Pressable>
                )}
              </View>
            )}

            {!recordsCollapsed && !selectMode && (
              <View style={styles.drawerActionsRow}>
                <Pressable
                  style={({ pressed }) => [styles.drawerNewBtn, pressed && styles.pressed]}
                  onPress={startNewConversation}
                >
                  <Ionicons name="add" size={18} color={colors.primary} />
                  <Text style={styles.drawerNewBtnText}>新对话</Text>
                </Pressable>
                <Pressable
                  style={({ pressed }) => [styles.drawerSelectBtn, pressed && styles.pressed]}
                  onPress={enterSelectMode}
                  accessibilityRole="button"
                  accessibilityLabel="选择对话"
                >
                  <Ionicons name="list-outline" size={20} color={colors.text} />
                </Pressable>
              </View>
            )}

            {!recordsCollapsed && (
              <FlatList
                data={filteredConversations}
                keyExtractor={(c) => c.id}
                style={styles.drawerList}
                keyboardShouldPersistTaps="handled"
                ListEmptyComponent={
                  <Text style={styles.modalEmpty}>
                    {drawerSearch.trim() ? '没有找到相关对话' : '还没有对话记录'}
                  </Text>
                }
                renderItem={({ item }) => {
                  const checked = selectedIds.has(item.id);
                  const isActive = item.id === activeId;
                  if (selectMode) {
                    return (
                      <Pressable
                        style={({ pressed }) => [styles.convRow, pressed && styles.pressed]}
                        onPress={() => toggleSelect(item.id)}
                      >
                        <View style={[styles.checkbox, checked && styles.checkboxOn]}>
                          {checked && <Text style={styles.checkboxTick}>✓</Text>}
                        </View>
                        <View style={styles.convBody}>
                          <Text style={styles.convTitle} numberOfLines={1}>
                            {item.title || '新对话'}
                          </Text>
                          <Text style={styles.convSub}>
                            {formatConvTime(item.updatedAt)} · {item.items.length} 条消息
                          </Text>
                        </View>
                      </Pressable>
                    );
                  }
                  return (
                    <View style={styles.convRow}>
                      <View style={styles.convBody}>
                        <Text style={styles.convTitle} numberOfLines={1}>
                          {item.title || '新对话'}
                        </Text>
                        <Text style={styles.convSub}>
                          {formatConvTime(item.updatedAt)} · {item.items.length} 条消息
                        </Text>
                      </View>
                      {isActive ? (
                        <View style={styles.convCurrent}>
                          <Text style={styles.convCurrentText}>当前</Text>
                        </View>
                      ) : (
                        <Pressable
                          style={({ pressed }) => [styles.convSwitchBtn, pressed && styles.pressed]}
                          onPress={() => openConversation(item.id)}
                          hitSlop={6}
                        >
                          <Text style={styles.convSwitchText}>切换</Text>
                        </Pressable>
                      )}
                    </View>
                  );
                }}
              />
            )}

            {!recordsCollapsed && !selectMode && (
              <View style={styles.drawerListHintRow}>
                <Text style={styles.modalHint}>
                  {drawerSearch.trim() ? `找到 ${filteredConversations.length} 条对话` : `共 ${conversations.length} 条对话`}
                </Text>
              </View>
            )}

            {selectMode && (
              <View style={styles.drawerSelectBar}>
                <Pressable
                  onPress={toggleSelectAll}
                  hitSlop={8}
                  style={({ pressed }) => [styles.drawerSelectAllBtn, pressed && styles.pressed]}
                >
                  <Text style={styles.modalAction}>
                    {selectedIds.size === conversations.length ? '取消全选' : '全选'}
                  </Text>
                </Pressable>
                <Pressable
                  style={({ pressed }) => [
                    styles.drawerDeleteBtn,
                    selectedIds.size === 0 && styles.deleteSelectedDisabled,
                    pressed && styles.pressed,
                  ]}
                  disabled={selectedIds.size === 0}
                  onPress={deleteSelected}
                >
                  <Ionicons name="trash-outline" size={16} color="#FFFFFF" />
                  <Text style={styles.deleteSelectedText}>
                    删除{selectedIds.size > 0 ? `（${selectedIds.size}）` : ''}
                  </Text>
                </Pressable>
              </View>
            )}

            {!selectMode && (
              <Pressable
                style={({ pressed }) => [styles.drawerMemoryRow, pressed && styles.pressed]}
                onPress={openMemoryFromDrawer}
                accessibilityRole="button"
                accessibilityLabel="长期记忆"
              >
                <Text style={styles.drawerMemoryText}>🧠 长期记忆</Text>
                <Ionicons name="chevron-forward" size={18} color={colors.faint} />
              </Pressable>
            )}
          </Animated.View>
        </View>
      </Modal>

      <Modal
        visible={memoryVisible}
        transparent
        animationType="slide"
        onRequestClose={() => setMemoryVisible(false)}
      >
        <View style={styles.modalMask}>
          <View style={styles.modalSheet}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>长期记忆{memories.length > 0 ? `（${memories.length}）` : ''}</Text>
              <Pressable onPress={() => setMemoryVisible(false)} hitSlop={8}>
                <Text style={styles.modalClose}>关闭</Text>
              </Pressable>
            </View>
            <View style={styles.modalToolbar}>
              <Text style={styles.modalHint}>从对话中自动记住的长期信息，按设备隔离；点右侧「删除」可让模型忘掉</Text>
            </View>
            {memoryLoading ? (
              <ActivityIndicator style={styles.memoryLoading} color={colors.primary} />
            ) : memoryError ? (
              <View style={styles.memoryErrorBox}>
                <Text style={styles.memoryErrorText}>读取失败：{memoryError}</Text>
                <Pressable onPress={() => void loadMemories()} hitSlop={8}>
                  <Text style={styles.modalAction}>重试</Text>
                </Pressable>
              </View>
            ) : !memoryEnabled || !memoryReady ? (
              <Text style={styles.modalEmpty}>后端未启用长期记忆（未连接 PostgreSQL + pgvector）</Text>
            ) : (
              <FlatList
                data={memories}
                keyExtractor={(m) => m.id}
                style={styles.modalList}
                ListEmptyComponent={
                  <Text style={styles.modalEmpty}>还没有长期记忆。聊聊“我叫…”“我不吃辣”“我住在…”试试。</Text>
                }
                renderItem={({ item }) => (
                  <View style={styles.memoryRow}>
                    <View style={styles.memoryMain}>
                      <Text style={styles.memoryContent}>{item.content}</Text>
                      <Text style={styles.memorySub}>
                        {MEMORY_KIND_LABELS[item.kind] ?? item.kind} · {formatConvTime(Date.parse(item.updatedAt) || Date.now())}
                      </Text>
                    </View>
                    <Pressable
                      style={({ pressed }) => [styles.memoryDeleteHit, pressed && styles.pressed]}
                      onPress={() => removeMemory(item.id)}
                      hitSlop={8}
                    >
                      <Text style={styles.memoryDeleteText}>删除</Text>
                    </Pressable>
                  </View>
                )}
              />
            )}
            {memories.length > 0 && (
              <View style={styles.modalFooter}>
                <Pressable style={({ pressed }) => [styles.deleteSelectedBtn, pressed && styles.pressed]} onPress={clearAllMemories}>
                  <Text style={styles.deleteSelectedText}>清空全部（{memories.length}）</Text>
                </Pressable>
              </View>
            )}
          </View>
        </View>
      </Modal>
    </KeyboardAvoidingView>
  );
}

function EmptyState({ onPick }: { onPick: (text: string) => void }) {
  return (
    <View style={styles.empty}>
      <Text style={styles.emptyTitle}>你好，我是 Cat</Text>
      <View style={styles.dailyQuote}>
        <Text style={styles.dailyQuoteText}>{formatDailyLine()}</Text>
      </View>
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

/** 把回答末尾的“参考来源”段落从正文里拆出来，交给可折叠的 SourcesBlock 渲染 */
function splitSources(text: string): { body: string; sources: string; sourceCount: number } {
  const headingRe =
    /(?:^|\n)\s*(?:\*\*)?\s*(?:参考来源|参考资料|参考链接|资料来源|信息来源)\s*(?:\*\*)?\s*[:：]?[ \t]*/;
  const m = text.match(headingRe);
  if (!m || m.index === undefined) return { body: text, sources: '', sourceCount: 0 };
  const body = text.slice(0, m.index).trimEnd();
  const sources = text.slice(m.index + m[0].length).trim();
  if (!sources || !/(https?:\/\/|amapuri:\/\/)/.test(sources)) return { body: text, sources: '', sourceCount: 0 };
  const sourceCount = Math.max(
    1,
    sources.split('\n').filter((line) => /(https?:\/\/|amapuri:\/\/)/.test(line)).length,
  );
  return { body, sources, sourceCount };
}

/** 参考来源折叠块：默认收起，点击展开/收起 */
function SourcesBlock({ text, count }: { text: string; count: number }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <View style={styles.sourcesBlock}>
      <Pressable
        style={({ pressed }) => [styles.sourcesHeader, pressed && styles.pressed]}
        onPress={() => setExpanded((v) => !v)}
      >
        <Text style={styles.sourcesTitle}>参考来源 · {count} 条</Text>
        <Text style={styles.sourcesToggle}>{expanded ? '收起 ▲' : '展开 ▼'}</Text>
      </Pressable>
      {expanded && (
        <View style={styles.sourcesBody}>
          <Text style={styles.sourcesText}>{renderInline(text)}</Text>
        </View>
      )}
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
  const { body, sources, sourceCount } = splitSources(item.text);

  return (
    <View style={[styles.row, styles.rowAssistant]}>
      <View style={styles.assistantBubble}>
        <ToolGroup tools={item.tools} />
        {body.length > 0 && (
          <Text style={[styles.assistantText, item.status === 'error' && styles.errorText]}>
            {renderInline(body)}
          </Text>
        )}
        {sources.length > 0 && <SourcesBlock text={sources} count={sourceCount} />}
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
  emptyTitle: { fontSize: 22, fontWeight: '700', color: colors.text, marginBottom: 12 },
  dailyQuote: {
    backgroundColor: colors.primarySoft,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 9,
    marginBottom: 10,
  },
  dailyQuoteText: { fontSize: 13, lineHeight: 19, fontWeight: '600', color: colors.primary },
  suggestions: { gap: 6 },
  suggestion: {
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 9,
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
  sourcesBlock: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    backgroundColor: colors.toolBg,
    overflow: 'hidden',
  },
  sourcesHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  sourcesTitle: { fontSize: 12, fontWeight: '600', color: colors.text },
  sourcesToggle: { fontSize: 11, fontWeight: '700', color: colors.primary },
  sourcesBody: { paddingHorizontal: 10, paddingBottom: 8 },
  sourcesText: { fontSize: 12, lineHeight: 19, color: colors.subtext },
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
  toggleRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },

  chatToolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 6,
    gap: 8,
  },
  toolbarIconBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
  },
  toolbarBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
  },
  toolbarBtnText: { fontSize: 12, fontWeight: '600', color: colors.text },
  drawerRoot: { flex: 1, flexDirection: 'row', backgroundColor: 'rgba(0,0,0,0.35)' },
  drawerMask: { flex: 1 },
  drawerPanel: {
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    backgroundColor: colors.card,
    borderTopRightRadius: 16,
    borderBottomRightRadius: 16,
    paddingTop: 44,
    paddingBottom: 16,
    elevation: 8,
    shadowColor: '#000',
    shadowOpacity: 0.15,
    shadowRadius: 8,
    shadowOffset: { width: 2, height: 0 },
  },
  drawerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    marginBottom: 10,
  },
  drawerTitle: { fontSize: 17, fontWeight: '700', color: colors.text },
  drawerCollapseBtn: { flexDirection: 'row', alignItems: 'center', gap: 2, paddingVertical: 4, paddingHorizontal: 4 },
  drawerTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  drawerCollapsedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 14,
    paddingRight: 16,
  },
  drawerCard: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginRight: 8,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 12,
    backgroundColor: colors.bg,
  },
  drawerCollapseIconBtn: {
    paddingHorizontal: 8,
    paddingVertical: 6,
    alignItems: 'flex-start',
    justifyContent: 'center',
    gap: 5,
  },
  collapseLineLong: { width: 20, height: 2.5, borderRadius: 2, backgroundColor: colors.subtext },
  collapseLineShort: { width: 11, height: 2.5, borderRadius: 2, backgroundColor: colors.subtext },
  drawerCloseIconBtn: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.bg,
  },
  drawerSearchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: 14,
    marginBottom: 10,
    paddingHorizontal: 12,
    height: 38,
    borderRadius: 999,
    backgroundColor: colors.bg,
  },
  drawerSearchInput: { flex: 1, fontSize: 14, color: colors.text, paddingVertical: 0 },
  drawerActionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    marginBottom: 10,
  },
  drawerNewBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    paddingVertical: 10,
    borderRadius: 12,
    backgroundColor: colors.primarySoft,
  },
  drawerNewBtnText: { fontSize: 14, fontWeight: '700', color: colors.primary },
  drawerSelectBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.card,
    borderWidth: 1.5,
    borderColor: '#D1D5DB',
  },
  drawerListHintRow: { paddingHorizontal: 16, paddingVertical: 6, alignItems: 'flex-end' },
  drawerSelectBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  drawerSelectAllBtn: { paddingVertical: 10, paddingHorizontal: 4 },
  drawerDeleteBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 44,
    borderRadius: 12,
    backgroundColor: colors.danger,
  },
  drawerToolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingBottom: 6,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  drawerList: { flex: 1, paddingHorizontal: 4 },
  drawerMemoryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginHorizontal: 14,
    marginTop: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 12,
    backgroundColor: colors.bg,
  },
  drawerMemoryText: { fontSize: 14, fontWeight: '600', color: colors.text },

  modalMask: { flex: 1, backgroundColor: 'rgba(0,0,0,0.35)', justifyContent: 'flex-end' },
  modalSheet: {
    backgroundColor: colors.card,
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    paddingTop: 14,
    paddingBottom: 18,
    maxHeight: '72%',
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    marginBottom: 10,
  },
  modalTitle: { fontSize: 17, fontWeight: '700', color: colors.text },
  modalClose: { fontSize: 14, color: colors.subtext, fontWeight: '600' },
  modalToolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingBottom: 8,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  modalAction: { fontSize: 13, fontWeight: '600', color: colors.primary },
  modalHint: { fontSize: 11, color: colors.faint },
  modalList: { paddingHorizontal: 8 },
  modalEmpty: { textAlign: 'center', color: colors.subtext, paddingVertical: 28 },
  memoryLoading: { paddingVertical: 28 },
  memoryErrorBox: { paddingHorizontal: 18, paddingVertical: 20, gap: 8 },
  memoryErrorText: { fontSize: 13, lineHeight: 19, color: colors.danger },
  memoryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 10,
    paddingHorizontal: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  memoryMain: { flex: 1, gap: 3 },
  memoryContent: { fontSize: 14, lineHeight: 20, fontWeight: '600', color: colors.text },
  memorySub: { fontSize: 11, color: colors.subtext },
  memoryDeleteHit: { paddingHorizontal: 8, paddingVertical: 4 },
  memoryDeleteText: { fontSize: 12, fontWeight: '700', color: colors.danger },
  convRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 10, paddingHorizontal: 8, gap: 10 },
  convCheckHit: { padding: 4 },
  checkbox: {
    width: 20,
    height: 20,
    borderRadius: 5,
    borderWidth: 1.5,
    borderColor: colors.faint,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.card,
  },
  checkboxOn: { backgroundColor: colors.primary, borderColor: colors.primary },
  checkboxTick: { color: '#FFFFFF', fontSize: 13, fontWeight: '800', lineHeight: 16 },
  convBody: { flex: 1, gap: 2 },
  convTitle: { fontSize: 14, fontWeight: '600', color: colors.text },
  convSub: { fontSize: 11, color: colors.subtext },
  convCurrent: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    backgroundColor: colors.primarySoft,
  },
  convCurrentText: { fontSize: 12, fontWeight: '700', color: colors.primary },
  convSwitchBtn: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.primary,
    backgroundColor: '#FFFFFF',
  },
  convSwitchText: { fontSize: 12, fontWeight: '700', color: colors.primary },
  modalFooter: { paddingHorizontal: 18, paddingTop: 10, borderTopWidth: 1, borderTopColor: colors.border },
  deleteSelectedBtn: {
    height: 44,
    borderRadius: 12,
    backgroundColor: colors.danger,
    alignItems: 'center',
    justifyContent: 'center',
  },
  deleteSelectedDisabled: { backgroundColor: '#E5C4C4' },
  deleteSelectedText: { color: '#FFFFFF', fontSize: 15, fontWeight: '700' },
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
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendBtnDisabled: { backgroundColor: '#A9BEEB' },
  modeBtn: {
    width: 42,
    height: 42,
    borderRadius: 21,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.card,
    borderWidth: 1.5,
    borderColor: '#D1D5DB',
  },
  holdBtn: {
    flex: 1,
    height: 42,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.bg,
    borderWidth: 1,
    borderColor: colors.border,
  },
  holdBtnActive: { backgroundColor: colors.primarySoft, borderColor: colors.primary },
  holdBtnDisabled: { opacity: 0.5 },
  holdBtnText: { fontSize: 15, fontWeight: '600', color: colors.text },
  holdBtnTextActive: { color: colors.primary },
  voiceHint: { fontSize: 12, color: colors.subtext, textAlign: 'center' },
});
