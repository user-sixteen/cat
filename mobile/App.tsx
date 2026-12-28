import { StatusBar } from 'expo-status-bar';
import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { getHealth } from './src/api';
import { ChatScreen } from './src/screens/ChatScreen';
import { ScheduleScreen } from './src/screens/ScheduleScreen';
import { colors } from './src/theme';

type Tab = 'chat' | 'schedule';

function CatApp() {
  const [tab, setTab] = useState<Tab>('chat');
  const [llmLabel, setLlmLabel] = useState('连接中…');
  const [llmMock, setLlmMock] = useState(false);
  const [scheduleVersion, setScheduleVersion] = useState(0);

  useEffect(() => {
    getHealth()
      .then((h) => {
        setLlmMock(h.mock);
        setLlmLabel(h.mock ? '离线演示 Mock' : h.llm);
      })
      .catch(() => setLlmLabel('未连接后端'));
  }, []);

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'bottom']}>
      <StatusBar style="dark" />
      <View style={styles.header}>
        <View style={styles.headerLeft}>
          <Text style={styles.title}>Cat</Text>
          <Text style={styles.subtitle}>手机个人助理 · 日程与提醒</Text>
        </View>
        <View style={[styles.badge, llmMock && styles.badgeMock]}>
          <Text style={[styles.badgeText, llmMock && styles.badgeTextMock]} numberOfLines={1}>
            {llmLabel}
          </Text>
        </View>
      </View>

      <View style={styles.tabBar}>
        <TabButton label="对话" active={tab === 'chat'} onPress={() => setTab('chat')} />
        <TabButton
          label="日程"
          active={tab === 'schedule'}
          onPress={() => {
            setTab('schedule');
            setScheduleVersion((v) => v + 1);
          }}
        />
      </View>

      <View style={styles.body}>
        <View style={[styles.page, tab !== 'chat' && styles.hidden]}>
          <ChatScreen onScheduleChanged={() => setScheduleVersion((v) => v + 1)} />
        </View>
        <View style={[styles.page, tab !== 'schedule' && styles.hidden]}>
          <ScheduleScreen refreshKey={scheduleVersion} />
        </View>
      </View>
    </SafeAreaView>
  );
}

function TabButton({ label, active, onPress }: { label: string; active: boolean; onPress: () => void }) {
  return (
    <Pressable style={[styles.tab, active && styles.tabActive]} onPress={onPress}>
      <Text style={[styles.tabText, active && styles.tabTextActive]}>{label}</Text>
    </Pressable>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <CatApp />
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.bg },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 10,
    gap: 12,
  },
  headerLeft: { flexShrink: 1 },
  title: { fontSize: 26, fontWeight: '800', color: colors.text },
  subtitle: { fontSize: 12, color: colors.subtext, marginTop: 2 },
  badge: {
    backgroundColor: colors.primarySoft,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
    maxWidth: 150,
  },
  badgeMock: { backgroundColor: colors.warnBg },
  badgeText: { fontSize: 11, fontWeight: '600', color: colors.primary },
  badgeTextMock: { color: colors.warnText },

  tabBar: {
    flexDirection: 'row',
    marginHorizontal: 16,
    marginBottom: 10,
    backgroundColor: '#E7E9EE',
    borderRadius: 12,
    padding: 4,
  },
  tab: { flex: 1, alignItems: 'center', paddingVertical: 8, borderRadius: 9 },
  tabActive: { backgroundColor: colors.card },
  tabText: { fontSize: 14, fontWeight: '600', color: colors.subtext },
  tabTextActive: { color: colors.text },

  body: { flex: 1 },
  page: { flex: 1 },
  hidden: { display: 'none' },
});
