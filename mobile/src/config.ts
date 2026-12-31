import { Platform } from 'react-native';

declare const process: { env: { EXPO_PUBLIC_API_BASE?: string } };

// 默认值：iOS 模拟器 / Web 用 localhost；Android 模拟器用 10.0.2.2 访问宿主机
// MuMu 模拟器：用 127.0.0.1 + adb reverse；真机：用电脑局域网 IP（EXPO_PUBLIC_API_BASE）
const fallback = Platform.select({
  android: 'http://10.0.2.2:8787',
  default: 'http://localhost:8787',
}) as string;

// 真机调试时在 mobile/.env 里设置 EXPO_PUBLIC_API_BASE=http://<电脑局域网IP>:8787
// 部署到阿里云后改成 https://<你的域名> 或 http://<服务器公网IP>:8787
export const API_BASE = (process.env.EXPO_PUBLIC_API_BASE || fallback).replace(/\/+$/, '');
