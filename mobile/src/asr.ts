import { Platform } from 'react-native';
import { fetch as expoFetch } from 'expo/fetch';
import { API_BASE } from './config';

const nativeFetch = expoFetch as unknown as typeof fetch;
const httpFetch: typeof fetch = Platform.OS === 'web' ? fetch : nativeFetch;

/**
 * 语音识别（ASR）
 *
 * 已接入：阿里云百炼 qwen3-asr-flash（HTTP 非实时识别，适合“按住说话、松开识别”）
 * - 由后端代理调用（`POST /api/asr/transcribe`），DASHSCOPE_API_KEY 只放服务端，不进 App
 * - 北京：https://dashscope.aliyuncs.com；新加坡：https://dashscope-intl.aliyuncs.com
 * - 客户端用 expo-audio 录音（m4a/aac），松手后读成 base64 调 `transcribeAudio()`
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
 * 把音频发给后端转文字（后端已接入 qwen3-asr-flash）
 * @param input.audio base64 或 data:audio/...;base64,... 字符串
 * @param input.format 音频格式，默认 m4a（expo-audio HIGH_QUALITY 在 Android 产出 .m4a / AAC）
 */
export async function transcribeAudio(input: {
  audio: string;
  format?: string;
  language?: string;
}): Promise<AsrResult> {
  try {
    const res = await httpFetch(ASR_PROXY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        audio: input.audio,
        format: input.format ?? 'm4a',
        language: input.language ?? 'zh',
      }),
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
