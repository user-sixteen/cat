const TZ_OFFSET_MS = 8 * 60 * 60 * 1000;
const pad = (n: number) => String(n).padStart(2, '0');

export function shanghaiDateString(ms: number = Date.now()): string {
  return new Date(ms + TZ_OFFSET_MS).toISOString().slice(0, 10);
}

export function addDays(dateStr: string, days: number): string {
  const ms = new Date(`${dateStr}T12:00:00+08:00`).getTime();
  return shanghaiDateString(ms + days * 86_400_000);
}

export function formatNowForPrompt(ms: number = Date.now()): string {
  const d = new Date(ms + TZ_OFFSET_MS);
  const week = '日一二三四五六'[d.getUTCDay()];
  return `${shanghaiDateString(ms)} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}（周${week}）`;
}
