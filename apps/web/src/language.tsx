import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { readLocale, writeLocale, translate, type Locale } from './i18n';

type Language = { locale: Locale; setLocale(value: Locale): void; t(key: string, values?: Record<string, string | number>): string };
const defaultLanguage: Language = { locale: 'en', setLocale: () => {}, t: (key, values) => translate('en', key, values) };
const LanguageContext = createContext<Language>(defaultLanguage);
export const useLanguage = () => useContext(LanguageContext);

export function LanguageProvider({ userId, children }: { userId?: string; children: ReactNode }) {
  const [locale, setLocale] = useState<Locale>(() => {
    if (!userId) return 'en';
    try { return readLocale(window.localStorage, userId); } catch { return 'en'; }
  });
  useEffect(() => {
    document.documentElement.lang = locale;
    return () => { document.documentElement.lang = 'en'; };
  }, [locale]);
  const selectLocale = (value: Locale) => {
    setLocale(value);
    if (!userId) return;
    try { writeLocale(window.localStorage, userId, value); } catch { /* Storage may be unavailable. */ }
  };
  return <LanguageContext.Provider value={{ locale, setLocale: selectLocale, t: (key, values) => translate(locale, key, values) }}>{children}</LanguageContext.Provider>;
}

export function LanguagePicker() {
  const { locale, setLocale, t } = useLanguage();
  return (
    <label className="language-select">
      {t('language.label')}
      <select name="language" value={locale} onChange={(event) => setLocale(event.target.value === 'zh-CN' ? 'zh-CN' : 'en')}>
        <option value="en" lang="en">English</option>
        <option value="zh-CN" lang="zh-CN">{translate('zh-CN', 'language.chinese')}</option>
      </select>
    </label>
  );
}
