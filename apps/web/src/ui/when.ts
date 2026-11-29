/**
 * "什么时候"写成给人看的话：一分钟以内是"现在"，一小时以内"5 分钟前"，一天以内"3 小时前"，
 * 一周以内"昨天""3 天前"，更早的写日期。用浏览器自带的 Intl，跟着界面语言走，不用语言包
 */
export function formatWhen(at: number, now: number, locale: string): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  if (seconds < 60) return relative.format(0, 'second');
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return relative.format(-minutes, 'minute');
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return relative.format(-hours, 'hour');
  const days = Math.floor(hours / 24);
  if (days < 7) return relative.format(-days, 'day');
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(at);
}
