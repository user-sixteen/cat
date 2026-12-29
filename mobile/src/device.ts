import AsyncStorage from '@react-native-async-storage/async-storage';

const DEVICE_ID_KEY = 'cat.deviceId.v1';

let cached: string | null = null;
let pending: Promise<string> | null = null;

function makeDeviceId(): string {
  return `dev_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}

/** 当前设备的稳定标识：首次生成后存 AsyncStorage，长期记忆按它隔离用户 */
export async function getDeviceId(): Promise<string> {
  if (cached) return cached;
  if (pending) return pending;
  pending = (async () => {
    try {
      const saved = await AsyncStorage.getItem(DEVICE_ID_KEY);
      if (saved && /^[A-Za-z0-9_-]{1,64}$/.test(saved)) {
        cached = saved;
        return saved;
      }
    } catch {
      // 读取失败则重新生成
    }
    const id = makeDeviceId();
    cached = id;
    try {
      await AsyncStorage.setItem(DEVICE_ID_KEY, id);
    } catch {
      // 写入失败也先用内存里的
    }
    return id;
  })();
  try {
    return await pending;
  } finally {
    pending = null;
  }
}
