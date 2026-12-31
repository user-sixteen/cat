import { API_BASE } from './config';

/**
 * 语音识别（ASR）接口预留
 *
 * 计划接入：阿里云百炼 qwen3-asr-flash-realtime（公网 WebSocket）
 * - 北京：wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime
 * - 新加坡：wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime
 *
 * 安全约定：DASHSCOPE_API_KEY 只能放服务端（server/.env），不能打进 App。
 * 正式接入时客户端把录音（PCM 16kHz 单声道）发给后端预留接口 `/api/asr/transcribe`
 * （或由后端做 WebSocket 代理实时转发到上面的 wss 地址），后端返回识别文本。
 */
export const ALIYUN_ASR_CONFIG = {
  provider: 'aliyun-bailian',
  model: 'qwen3-asr-flash-realtime',
  wsUrlCN: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime',
  wsUrlIntl: 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime',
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
 *  1. 按住说话时录音（后续引入 expo-audio/expo-av），松开后拿到音频数据；
 *  2. POST 到 ASR_PROXY_URL（或由后端 WebSocket 代理实时转发到阿里云 wss）；
 *  3. 返回识别文本。
 * 目前未接入录音与识别，返回 not_configured 让 UI 给出明确提示。
 */
export async function recognizeSpeech(_input: { durationMs: number }): Promise<AsrResult> {
  return {
    ok: false,
    code: 'not_configured',
    message: '语音识别暂未接入（已预留阿里云 qwen3-asr-flash-realtime 接口位置）',
  };
}
