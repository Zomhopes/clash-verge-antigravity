import type { App as McpApp } from '@modelcontextprotocol/ext-apps';
import { I18nProvider, useI18n } from './i18n/index.js';

function PlaceholderShell() {
  const { t } = useI18n();
  return (
    <div className="cv-shell">
      <div className="cv-content">{t('app.loading')}</div>
    </div>
  );
}

export function AppRoot({
  hostLocale
}: {
  mcpApp: McpApp;
  hostLocale?: string;
}) {
  return (
    <I18nProvider preference="auto" hostLocale={hostLocale}>
      <PlaceholderShell />
    </I18nProvider>
  );
}
