import { API_BASE } from './config';

/**
 * 语音识别（ASR）接口预留
 *
 * 计划接入：阿里云百炼 qwen3-asr-flash（HTTP 非实时识别，适合“按住说话、松开识别”）
 * - 北京：https://dashscope.aliyuncs.com
 * - 新加坡：https://dashscope-intl.aliyuncs.com
 * - 也可用 OpenAI 兼容接口（compatible-mode），具体路径与请求体以百炼 API 参考为准
 *
 * 安全约定：DASHSCOPE_API_KEY 只能放服务端（server/.env），不能打进 App。
 * 正式接入时：客户端按住录音 → 松开后 POST 音频（base64 或 multipart）到后端
 * `/api/asr/transcribe` → 后端带 Key 调百炼 → 返回识别文本。
 */
export const ALIYUN_ASR_CONFIG = {
  provider: 'aliyun-bailian',
  model: 'qwen3-asr-flash',
  apiBaseCN: 'https://dashscope.aliyuncs.com',
  apiBaseIntl: 'https://dashscope-intl.aliyuncs.com',
  /** 预留：后端代理入口（Key 只放服务端） */
  backendProxyPath: '/api/asr/transcribe',
} as const;

export const ASR_PROXY_URL = `${API_BASE}${ALIYUN_ASR_CONFIG.backendProxyPath}`;

export type AsrResult =
  | { ok: true; text: string }
  | { ok: false; code: 'not_configured' | 'error'; message: string };

/**
 * 语音转文字（预留实现）
 * TODO 接入阿里云 ASR：
 *  1. 按住说话时录音（后续引入 expo-audio/expo-av），松开后拿到音频文件（wav/pcm 最稳）；
 *  2. POST 音频到 ASR_PROXY_URL，由后端携带 DASHSCOPE_API_KEY 调 qwen3-asr-flash；
 *  3. 返回识别文本。
 * 目前未接入录音与识别，返回 not_configured 让 UI 给出明确提示。
 */
export async function recognizeSpeech(_input: { durationMs: number }): Promise<AsrResult> {
  return {
    ok: false,
    code: 'not_configured',
    message: '语音识别暂未接入（已预留阿里云 qwen3-asr-flash 接口位置）',
  };
}
