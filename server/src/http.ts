import { Agent, setGlobalDispatcher } from 'undici';
import { config } from './config.js';

/**
 * 全局 HTTP 连接池（供 fetch 使用）
 *
 * 上游（DashScope / DeepSeek / 高德 MCP / 搜索）默认 keep-alive 只有几秒，
 * 闲置后再请求要重新做 DNS + TLS 握手（实测后端调 DashScope：冷连接约 2s，热连接约 0.8s）。
 * 这里把 keep-alive 调长，让上游连接在多次调用之间复用。
 */
setGlobalDispatcher(
  new Agent({
    keepAliveTimeout: 300_000,
    keepAliveMaxTimeout: 600_000,
    connections: 64,
    connect: { timeout: 10_000 },
  }),
);

async function ping(url: string): Promise<void> {
  try {
    await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(5000) });
  } catch {
    // 预热失败不影响服务启动
  }
}

/** 启动时预热上游连接：提前完成 DNS 解析与 TLS 握手，第一个真实请求不用再付握手耗时 */
export function warmupUpstreams(): void {
  const targets: string[] = [];
  if (config.dashscopeApiKey) targets.push(`${config.dashscopeBaseUrl}/`);
  if (config.deepseekApiKey) targets.push(`${config.deepseekBaseUrl}/`);
  if (targets.length === 0) return;
  void Promise.all(targets.map(ping)).then(() => console.log(`[http] 上游连接预热完成（${targets.join(' / ')}）`));
}
