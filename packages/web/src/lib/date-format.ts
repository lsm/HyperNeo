const formats = new Map<string, Intl.DateTimeFormat>();
let zone = '';
let zoneCheckedAt = -Infinity;

export function cachedDateFormat(locale: string | undefined, options: Intl.DateTimeFormatOptions) {
  const checkedAt = Date.now();
  if (Math.abs(checkedAt - zoneCheckedAt) >= 1000) {
    zoneCheckedAt = checkedAt;
    const current = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (current !== zone) {
      zone = current;
      formats.clear();
    }
  }
  const key = JSON.stringify([locale, options]);
  let format = formats.get(key);
  if (!format) formats.set(key, (format = new Intl.DateTimeFormat(locale, options)));
  return format;
}
