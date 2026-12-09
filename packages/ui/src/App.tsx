import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { App as McpApp } from '@modelcontextprotocol/ext-apps';
import type { BootstrapPayload, ProxyMode, UiLanguage } from '@clash-verge/shared';
import {
  Activity, FileCode2, Folder, Gauge, House, Network, RefreshCw, ScrollText, Settings2, Shield, Terminal
} from 'lucide-react';
import { ClashVergeApi } from './api.js';
import { Badge, Button, NoticeBanner, SegmentedControl, Select } from './components/primitives.js';
import { I18nProvider, useI18n, type TranslationKey } from './i18n/index.js';
import { ConnectionsPage } from './pages/ConnectionsPage.js';
import { HomePage } from './pages/HomePage.js';
import { LogsPage } from './pages/LogsPage.js';
import { OverridesPage } from './pages/OverridesPage.js';
import { ProxiesPage } from './pages/ProxiesPage.js';
import { ProfilesPage } from './pages/ProfilesPage.js';
import { RulesPage } from './pages/RulesPage.js';
import { SettingsPage } from './pages/SettingsPage.js';
import { TestPage } from './pages/TestPage.js';

const pages = {
  home: House,
  proxies: Network,
  profiles: Folder,
  overrides: FileCode2,
  connections: Activity,
  rules: ScrollText,
  logs: Terminal,
  test: Gauge,
  settings: Settings2
};
type Page = keyof typeof pages;
type Tone = 'success' | 'danger' | 'info';
type Notify = (tone: Tone, message: string) => void;
export interface PageProps {
  bootstrap: BootstrapPayload;
  api: ClashVergeApi;
  busy: boolean;
  refresh: () => Promise<void>;
  refreshProxies: () => Promise<void>;
  notify: Notify;
  run: (action: () => Promise<unknown>, reload?: boolean) => Promise<boolean>;
}

export const languageOptions: Array<{ value: UiLanguage; key: TranslationKey }> = [
  { value: 'auto', key: 'app.language.auto' }, { value: 'zh-CN', key: 'app.language.zh' },
  { value: 'en-US', key: 'app.language.en' }
];
const modes: ProxyMode[] = ['rule', 'global', 'direct'];

function Shell({ api, bootstrap, refresh, refreshProxies }: {
  api: ClashVergeApi; bootstrap: BootstrapPayload | null; refresh: () => Promise<void>; refreshProxies: () => Promise<void>;
}) {
  const { t } = useI18n();
  const [page, setPage] = useState<Page>('home');
  const [notice, setNotice] = useState<{ tone: Tone; message: string }>();
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const notify: Notify = (tone, message) => setNotice({ tone, message });

  async function run(action: () => Promise<unknown>, reload = true): Promise<boolean> {
    if (locked.current) return false;
    locked.current = true;
    setBusy(true);
    setNotice(undefined);
    try {
      await action();
      if (reload) await refresh();
      return true;
    } catch (error) {
      notify('danger', t('app.error', { detail: error instanceof Error ? error.message : String(error) }));
      return false;
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }

  const load = useRef((reload: () => Promise<void>) => { void run(reload, false); });
  useEffect(() => { load.current(refresh); }, [refresh]);
  const navigate = (compact: boolean) => (Object.entries(pages) as Array<[Page, typeof House]>).map(([id, Icon]) => (
    <Button key={id} variant={compact && page === id ? 'primary' : 'ghost'} size={compact ? 'sm' : 'md'}
      className={compact ? undefined : 'cv-nav-item'} data-active={page === id}
      aria-current={page === id ? 'page' : undefined} onClick={() => setPage(id)}
      style={compact ? { flexShrink: 0, borderRadius: 'var(--cv-radius-pill)' } : { justifyContent: 'flex-start' }}>
      <Icon size={15} aria-hidden />{t(`nav.${id}`)}
    </Button>
  ));
  const core = bootstrap?.core;
  const props = bootstrap && { api, bootstrap, refresh, refreshProxies, notify, run, busy };
  return (
    <div className="cv-shell">
      <aside className="cv-sidebar">
        <div className="cv-brand">
          <Shield size={18} aria-hidden style={{ flexShrink: 0, color: 'var(--cv-text-info)' }} />
          <div style={{ minWidth: 0 }}>
            <div className="cv-brand-title">{t('app.title')}</div>
            {core && <Badge tone={core.running ? 'success' : 'warning'}>{t(core.running ? 'app.running' : 'app.stopped')}</Badge>}
          </div>
        </div>
        <nav className="cv-nav" aria-label={t('app.navigation')}>{navigate(false)}</nav>
        {core && <div className="cv-sidebar-footer">
          {t('app.versionPort', { version: core.version || t('app.unavailable'), port: core.mixedPort })}
        </div>}
      </aside>
      <nav className="cv-compact-nav" aria-label={t('app.navigation')}>{navigate(true)}</nav>
      <main className="cv-main">
        <header className="cv-topbar">
          <h1 className="cv-section-title">{t(`nav.${page}`)}</h1>
          {bootstrap && <div className="cv-row" style={{ minWidth: 0 }}>
            <fieldset disabled={!core?.running || busy} aria-label={t('mode.label')}
              style={{ margin: 0, padding: 0, border: 0, minWidth: 0, opacity: core?.running ? 1 : 0.5 }}>
              <SegmentedControl value={bootstrap.settings.mode}
                options={modes.map((value) => ({ value, label: t(`mode.${value}`) }))}
                onChange={(value) => void run(() => api.setProxyMode(value))} />
            </fieldset>
            <Select aria-label={t('app.language')} disabled={busy} value={bootstrap.settings.language} style={{ width: 'auto', maxWidth: '100%' }}
              onChange={(event) => {
                const language = event.currentTarget.value as UiLanguage;
                void run(() => api.updateSettings({ language }));
              }}>
              {languageOptions.map(({ value, key }) => <option key={value} value={value}>{t(key)}</option>)}
            </Select>
            <Button disabled={busy} onClick={() => void run(refresh, false)}><RefreshCw size={14} aria-hidden />{t('app.refresh')}</Button>
          </div>}
        </header>
        <div className="cv-content">
          <div className="cv-stack" style={{ minWidth: 0 }}>
            {notice && <div role={notice.tone === 'danger' ? 'alert' : 'status'} style={{ overflowWrap: 'anywhere' }}>
              <NoticeBanner tone={notice.tone} onDismiss={() => setNotice(undefined)}>{notice.message}
                {!bootstrap && <div><Button size="sm" disabled={busy} onClick={() => void run(refresh, false)}>{t('app.retry')}</Button></div>}
              </NoticeBanner>
            </div>}
            {!props && !notice && <div role="status" className="cv-muted">{t('app.loading')}</div>}
            {props && page === 'home' && <HomePage {...props} openProfiles={() => setPage('profiles')} />}
            {props && page === 'proxies' && <ProxiesPage {...props} />}
            {props && page === 'profiles' && <ProfilesPage {...props} />}
            {props && page === 'overrides' && <OverridesPage {...props} />}
            {props && page === 'connections' && <ConnectionsPage {...props} />}
            {props && page === 'rules' && <RulesPage {...props} />}
            {props && page === 'logs' && <LogsPage {...props} />}
            {props && page === 'test' && <TestPage {...props} />}
            {props && page === 'settings' && <SettingsPage {...props} />}
          </div>
        </div>
      </main>
    </div>
  );
}

export function AppRoot({ mcpApp, hostLocale }: { mcpApp: McpApp; hostLocale?: string }) {
  const api = useMemo(() => new ClashVergeApi(mcpApp), [mcpApp]);
  const [bootstrap, setBootstrap] = useState<BootstrapPayload | null>(null);
  const refresh = useCallback(async () => { setBootstrap(await api.bootstrap()); }, [api]);
  const refreshProxies = useCallback(async () => {
    const proxies = await api.getProxies();
    setBootstrap((prev) => (prev ? { ...prev, proxies } : prev));
  }, [api]);
  return <I18nProvider preference={bootstrap?.settings.language ?? 'auto'} hostLocale={hostLocale}>
    <Shell api={api} bootstrap={bootstrap} refresh={refresh} refreshProxies={refreshProxies} />
  </I18nProvider>;
}
