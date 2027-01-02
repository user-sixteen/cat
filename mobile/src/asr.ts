import { Platform } from 'react-native';
import { fetch as expoFetch } from 'expo/fetch';
import { File } from 'expo-file-system';
import { API_BASE } from './config';

const nativeFetch = expoFetch as unknown as typeof fetch;
const httpFetch: typeof fetch = Platform.OS === 'web' ? fetch : nativeFetch;

/**
 * 语音识别（ASR）
 *
 * 已接入：阿里云百炼 qwen3-asr-flash（HTTP 非实时识别，适合“按住说话、松开识别”）
 * - 由后端代理调用（`POST /api/asr/transcribe`），DASHSCOPE_API_KEY 只放服务端，不进 App
 * - 客户端用 expo-audio 录音（16kHz 单声道 m4a/AAC，见 recording.ts），松手后把音频文件直接
 *   以 multipart/form-data 二进制上传（不再读 base64 / JSON，省掉 base64 膨胀与 JS 字符串拷贝）
 */
export const ALIYUN_ASR_CONFIG = {
  provider: 'aliyun-bailian',
  model: 'qwen3-asr-flash',
  apiBaseCN: 'https://dashscope.aliyuncs.com',
  apiBaseIntl: 'https://dashscope-intl.aliyuncs.com',
  /** 后端代理入口（Key 只放服务端） */
  backendProxyPath: '/api/asr/transcribe',
} as const;

export const ASR_PROXY_URL = `${API_BASE}${ALIYUN_ASR_CONFIG.backendProxyPath}`;

export type AsrResult =
  | { ok: true; text: string }
  | { ok: false; code: 'error'; message: string };

/**
 * 预热到后端的 HTTPS 连接（切到语音模式 / 按下说话时调用）
 * 提前完成 TCP + TLS 握手，松手后上传音频时复用同一条连接；失败静默忽略
 */
export function warmupAsrConnection(): void {
  if (Platform.OS === 'web') return;
  void httpFetch(`${API_BASE}/health`, { method: 'GET' }).catch(() => undefined);
}

/**
 * 把录音文件发给后端转文字（后端代理 qwen3-asr-flash）
 * @param input.uri 本地录音文件 uri（m4a）
 * @param input.format 音频格式，默认 m4a（expo-audio 在 Android 产出 .m4a / AAC）
 */
export async function transcribeAudio(input: {
  uri: string;
  format?: string;
  language?: string;
}): Promise<AsrResult> {
  try {
    const format = input.format ?? 'm4a';
    const form = new FormData();
    // expo/fetch 的 FormData 支持 expo-file-system 的 File（按字节读取上传，不经过 base64）
    const file = new File(input.uri);
    form.append('audio', file as unknown as Blob, `voice.${format}`);
    form.append('format', format);
    form.append('language', input.language ?? 'zh');
    const res = await httpFetch(ASR_PROXY_URL, {
      method: 'POST',
      body: form,
    });
    const data = (await res.json().catch(() => null)) as { ok?: boolean; text?: string; error?: string } | null;
    if (!res.ok || !data?.ok || typeof data.text !== 'string') {
      return { ok: false, code: 'error', message: data?.error || `语音识别失败 (${res.status})` };
    }
    return { ok: true, text: data.text };
  } catch (err) {
    return { ok: false, code: 'error', message: err instanceof Error ? err.message : '语音识别请求失败' };
  }
}
