import React, { createContext, useContext, useMemo } from 'react';
import type { UiLanguage } from '@clash-verge/shared';
import { zhCN, type TranslationKey } from './zh-CN.js';
import { enUS } from './en-US.js';

export type ResolvedLocale = 'zh-CN' | 'en-US';

export function resolveLocale(preference: UiLanguage, hostLocale?: string): ResolvedLocale {
  if (preference === 'zh-CN' || preference === 'en-US') return preference;
  const candidate = (hostLocale || navigator.language || 'en-US').toLowerCase();
  return candidate.startsWith('zh') ? 'zh-CN' : 'en-US';
}

interface I18nContextValue {
  locale: ResolvedLocale;
  preference: UiLanguage;
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue>({
  locale: 'en-US',
  preference: 'auto',
  t: (key) => enUS[key]
});

export function I18nProvider({
  preference,
  hostLocale,
  children
}: {
  preference: UiLanguage;
  hostLocale?: string;
  children: React.ReactNode;
}) {
  const value = useMemo<I18nContextValue>(() => {
    const locale = resolveLocale(preference, hostLocale);
    const dict = locale === 'zh-CN' ? zhCN : enUS;
    return {
      locale,
      preference,
      t: (key, vars) => {
        let text: string = dict[key] ?? enUS[key] ?? key;
        if (vars) {
          for (const [k, v] of Object.entries(vars)) {
            text = text.replaceAll(`{${k}}`, String(v));
          }
        }
        return text;
      }
    };
  }, [preference, hostLocale]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n() {
  return useContext(I18nContext);
}

export type { TranslationKey };
