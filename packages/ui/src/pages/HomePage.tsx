import type { SubscriptionUserInfo } from '@clash-verge/shared';
import { Copy, Play, RotateCw, Square } from 'lucide-react';
import type { PageProps } from '../App.js';
import { Badge, Button, Card, NoticeBanner, SectionHeader, Switch } from '../components/primitives.js';
import { useI18n } from '../i18n/index.js';

export function TrafficUsage({ info }: { info: SubscriptionUserInfo }) {
  const { t, locale } = useI18n();
  const bytes = (value: number) => {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const unit = Math.min(units.length - 1, Math.floor(Math.log(Math.max(1, value)) / Math.log(1024)));
    return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value / 1024 ** unit)} ${units[unit]}`;
  };
  const used = info.upload + info.download;
  return <div>
    <div className="cv-row-between cv-muted">
      <span>{t('profiles.traffic')}</span>
      <span>{t('profiles.usage', { used: bytes(used), total: info.total > 0 ? bytes(info.total) : t('app.unavailable') })}</span>
    </div>
    {info.total > 0 && <progress aria-label={t('profiles.traffic')} value={Math.min(used, info.total)} max={info.total}
      style={{ width: '100%', accentColor: 'var(--cv-text-info)' }} />}
    {!!info.expire && <div className="cv-muted">{t('profiles.expires', { date: new Date(info.expire * 1000).toLocaleDateString(locale) })}</div>}
  </div>;
}

export function HomePage({ api, bootstrap, busy, run, notify, openProfiles }: PageProps & { openProfiles: () => void }) {
  const { t, locale } = useI18n();
  const { core, settings, sysProxy, daemon } = bootstrap;
  const active = bootstrap.profiles.find(({ id }) => id === bootstrap.activeProfileId);
  const command = bootstrap.terminalProxyCommand;
  type CoreAction = Parameters<typeof api.controlCore>[0];
  const control = (args: CoreAction) => run(async () => {
    const status = await api.controlCore(args);
    if (status.lastError) throw new Error(status.lastError);
  });
  async function copy() {
    const ok = await run(async () => {
      try {
        await navigator.clipboard.writeText(command);
      } catch {
        const input = document.createElement('textarea');
        input.value = command;
        input.style.position = 'fixed';
        input.style.opacity = '0';
        document.body.append(input);
        const previous = document.activeElement;
        input.select();
        try {
          if (!document.execCommand('copy')) throw new Error(t('home.copyFailed'));
        } finally {
          input.remove();
          if (previous instanceof HTMLElement) previous.focus();
        }
      }
    }, false);
    if (ok) notify('success', t('app.copied'));
  }
  return <div className="cv-stack">
    <div className="cv-grid-2" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,260px),1fr))' }}>
      <Card>
        <SectionHeader title={t('home.coreStatus')} />
        <div className="cv-stack">
          <div className="cv-row">
            <Badge tone={core.running ? 'success' : 'warning'}>{t(core.running ? 'app.running' : 'app.stopped')}</Badge>
            <Badge>{t(`home.${core.hostingMode}`)}</Badge>
          </div>
          <div>
            <div className="cv-row-between"><span>{t('home.version')}</span><span>{core.version || t('app.unavailable')}</span></div>
            <div className="cv-row-between"><span>{t('home.port')}</span><span className="cv-mono">{core.mixedPort}</span></div>
            <div className="cv-row-between"><span>{t('home.geo')}</span>
              <Badge tone={core.geoReady ? 'success' : 'warning'}>{t(core.geoReady ? 'home.geoReady' : 'home.geoMissing')}</Badge>
            </div>
          </div>
          {core.lastError && <NoticeBanner tone="danger">{core.lastError}</NoticeBanner>}
          <div className="cv-row">
            <Button variant="primary" disabled={busy || core.running} onClick={() => void control({ action: 'start' })}><Play size={14} aria-hidden />{t('home.start')}</Button>
            <Button disabled={busy || !core.running} onClick={() => void control({ action: 'restart' })}><RotateCw size={14} aria-hidden />{t('home.restart')}</Button>
            <Button disabled={busy || !core.running} onClick={() => void control({ action: 'stop' })}><Square size={14} aria-hidden />{t('home.stop')}</Button>
          </div>
        </div>
      </Card>
      <Card>
        <SectionHeader title={t('home.systemStartup')} />
        <div className="cv-stack">
          <div>
            <div className="cv-row-between"><span>{t('home.sysProxy')}</span>
              <Switch ariaLabel={t('home.sysProxy')} checked={sysProxy.enabled} disabled={busy}
                onChange={(enable) => void run(() => api.controlSysProxy({ enable }))} /></div>
            <div className="cv-muted">{t('home.service')}{' · '}{sysProxy.activeService || t('app.unavailable')}</div>
            {sysProxy.externalProxy && <div style={{ marginTop: 4 }}>
              <Badge tone="warning">{t('home.externalProxy', { proxy: sysProxy.externalProxy, port: core.mixedPort })}</Badge>
            </div>}
          </div>
          <div>
            <div className="cv-row-between"><span>{t('home.tunMode')}</span>
              <Switch ariaLabel={t('home.tunMode')} checked={settings.tun.enable} disabled={busy || (!daemon.running && !settings.tun.enable)}
                onChange={(enable) => void run(() => api.updateSettings({ tun: { ...settings.tun, enable } }))} /></div>
            <div className="cv-row-between" style={{ marginTop: 4 }}>
              <span className="cv-muted">
                {daemon.running ? t('service.passwordlessReady') : t('service.installPrompt')}
              </span>
              {!daemon.running && <Button size="sm" variant="primary" disabled={busy} onClick={() => {
                void run(() => api.installService()).then((ok) => { if (ok) notify('success', t('service.installedOk')); });
              }}>{t('service.install')}</Button>}
            </div>
          </div>
          <div>
            <div className="cv-row-between"><span>{t('home.silentDaemon')}</span>
              <Switch ariaLabel={t('home.silentDaemon')} checked={settings.silentDaemon} disabled={busy}
                onChange={(silentDaemon) => void control({ action: 'set_silent_daemon', silentDaemon })} /></div>
            <div className="cv-muted">{t('home.daemonHint')}</div>
          </div>
          <div className="cv-row-between"><span>{t('mode.label')}</span><Badge>{t(`mode.${settings.mode}`)}</Badge></div>
        </div>
      </Card>
    </div>
    <Card style={{ minWidth: 0 }}>
      <SectionHeader title={t('home.activeProfile')} />
      <div className="cv-stack">
        {active ? <>
          <div className="cv-row" style={{ minWidth: 0 }}>
            <strong title={active.name} style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{active.name}</strong>
            <Badge>{t(`profiles.${active.type}`)}</Badge>
          </div>
          {active.userInfo && <TrafficUsage info={active.userInfo} />}
          <div className="cv-muted">{t('profiles.updated', { date: new Date(active.updatedAt).toLocaleString(locale) })}</div>
        </> : <div className="cv-muted">{t('home.noProfile')}</div>}
        <div className="cv-row">
          <Button onClick={openProfiles}>{t('home.openProfiles')}</Button>
          {active?.type === 'remote' && <Button disabled={busy} onClick={() => void run(() => api.updateProfile(active.id))}>{t('profiles.update')}</Button>}
        </div>
      </div>
    </Card>
    <Card style={{ minWidth: 0 }}>
      <SectionHeader title={t('home.terminalEnv')} action={<Button size="sm" disabled={busy}
        onClick={() => void copy()}><Copy size={14} aria-hidden />{t('app.copy')}</Button>} />
      <code className="cv-mono" style={{ overflowWrap: 'anywhere' }}>{command}</code>
    </Card>
  </div>;
}
