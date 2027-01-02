import { AudioQuality, IOSOutputFormat, type RecordingOptions } from 'expo-audio';

/**
 * 语音输入录音参数
 *
 * 语音识别只需要清晰的人声，16kHz 单声道 AAC 32kbps 足够；
 * 相比 RecordingPresets.HIGH_QUALITY（44.1kHz / 双声道 / 128kbps）体积约为 1/4，
 * 松手后读 base64、上传到后端 /api/asr/transcribe 都更快。
 */
export const VOICE_RECORDING_OPTIONS: RecordingOptions = {
  extension: '.m4a',
  sampleRate: 16000,
  numberOfChannels: 1,
  bitRate: 32000,
  android: {
    outputFormat: 'mpeg4',
    audioEncoder: 'aac',
  },
  ios: {
    outputFormat: IOSOutputFormat.MPEG4AAC,
    audioQuality: AudioQuality.MEDIUM,
    linearPCMBitDepth: 16,
    linearPCMIsBigEndian: false,
    linearPCMIsFloat: false,
  },
  web: {
    mimeType: 'audio/webm',
    bitsPerSecond: 32000,
  },
};
