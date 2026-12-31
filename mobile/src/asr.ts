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
 * - 客户端录音（expo-audio/expo-av）尚未接入，`recognizeSpeech()` 目前返回提示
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
  | { ok: false; code: 'not_configured' | 'error'; message: string };

/**
 * 把音频发给后端转文字（后端已接入 qwen3-asr-flash）
 * @param input.audio base64 或 data:audio/wav;base64,... 字符串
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
        format: input.format ?? 'wav',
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

/**
 * 按住说话松开后的入口（待接录音）
 * TODO 接入录音（expo-audio/expo-av）：按住时录音（wav/pcm 单声道），松开后把音频 base64 传给 `transcribeAudio()`。
 * 目前在未接入录音前返回 not_configured，让 UI 给出提示而不发送空消息。
 */
export async function recognizeSpeech(_input: { durationMs: number }): Promise<AsrResult> {
  return {
    ok: false,
    code: 'not_configured',
    message: '录音功能尚未接入（后端已就绪：阿里云 qwen3-asr-flash）',
  };
}
