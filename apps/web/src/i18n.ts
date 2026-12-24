import { english } from './locales/en';
import { chinese } from './locales/zh-CN';

export { english, chinese };
export type Locale = 'en' | 'zh-CN';
type ReadStorage = Pick<Storage, 'getItem'>;
type WriteStorage = Pick<Storage, 'setItem'>;

export function resolveLocale(value: unknown): Locale {
  return value === 'zh-CN' ? 'zh-CN' : 'en';
}

export function translate(locale: unknown, key: string, values: Record<string, string | number> = {}, fallback: Record<string, string> = english): string {
  const defaults: Record<string, string> = fallback;
  const translations: Record<string, string> = chinese;
  const message = resolveLocale(locale) === 'zh-CN' && Object.hasOwn(translations, key) ? translations[key]
    : Object.hasOwn(defaults, key) ? defaults[key] : english['message.unavailable'];
  return (message ?? english['message.unavailable']).replace(/\{(\w+)\}/g, (placeholder, name: string) => Object.hasOwn(values, name) ? String(values[name]) : placeholder);
}

function preferenceKey(userId: string): string {
  return `ganyx.locale.${encodeURIComponent(userId)}`;
}

export function readLocale(storage: ReadStorage, userId: string): Locale {
  try { return resolveLocale(storage.getItem(preferenceKey(userId))); }
  catch { return 'en'; }
}

export function writeLocale(storage: WriteStorage, userId: string, locale: Locale): void {
  try { storage.setItem(preferenceKey(userId), locale); } catch { /* Storage may be unavailable. */ }
}

export function formatNumber(locale: Locale, value: number, options?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(locale, options).format(value);
}

export class LocalizedError extends Error {
  constructor(readonly translationKey: string, readonly translationValues: Record<string, string | number> = {}) {
    super(translate('en', translationKey, translationValues));
  }
}
