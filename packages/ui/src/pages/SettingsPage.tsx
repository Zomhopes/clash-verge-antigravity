import { useState, type FormEvent } from 'react';
import type { Settings, SysProxyConfig } from '@clash-verge/shared';
import { languageOptions, type PageProps } from '../App.js';
import { Button, Card, Input, SectionHeader, SegmentedControl, Select, Switch, Textarea } from '../components/primitives.js';
import { TunDnsSection } from '../components/TunDnsSection.js';
import { UpdateBackupSection } from '../components/UpdateBackupSection.js';
import { useI18n, type TranslationKey } from '../i18n/index.js';

const coreFlags = [
  ['allowLan', 'settings.allowLan'], ['ipv6', 'settings.ipv6'], ['unifiedDelay', 'settings.unifiedDelay'],
  ['tcpConcurrent', 'settings.tcpConcurrent'], ['geodataMode', 'settings.geodataMode']
] as const;
const portFields = [
  ['mixedPort', 'home.port', true], ['httpPort', 'settings.httpPort', false], ['socksPort', 'settings.socksPort', false],
  ['controllerPort', 'settings.controllerPort', true]
] as const;
const logLevels = ['debug', 'info', 'warning', 'error', 'silent'] as const;
const processModes = ['strict', 'always', 'off'] as const;
const grid = { gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,230px),1fr))' };

function FormSwitch({ label, checked, disabled, onChange }: {
  label: string; checked: boolean; disabled: boolean; onChange: (value: boolean) => void;
}) {
  return <div className="cv-row-between"><span>{label}</span>
    <Switch ariaLabel={label} checked={checked} disabled={disabled} onChange={onChange} />
  </div>;
}

function SystemSettings({ bootstrap, api, busy, run, notify }: PageProps) {
  const { t } = useI18n();
  const config = bootstrap.settings.sysProxy;
  const [enable, setEnable] = useState(config.enable);
  const [guard, setGuard] = useState(config.guard);
  async function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const patch: SysProxyConfig = {
      enable, guard, host: String(fields.get('host')).trim(),
      guardIntervalSec: Number(fields.get('interval')),
      bypass: String(fields.get('bypass')).split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    };
    if (await run(() => api.controlSysProxy(patch))) notify('success', t('app.saved'));
  }
  return <Card style={{ minWidth: 0 }}>
    <SectionHeader title={t('settings.system')} />
    <form className="cv-stack" onSubmit={(event) => void apply(event)}>
      <FormSwitch label={t('home.sysProxy')} checked={enable} disabled={busy} onChange={setEnable} />
      <div className="cv-row-between"><span>{t('home.service')}</span>
        <span className="cv-muted">{bootstrap.sysProxy.activeService || t('app.unavailable')}</span>
      </div>
      <FormSwitch label={t('settings.guard')} checked={guard} disabled={busy} onChange={setGuard} />
      <div className="cv-grid-2" style={grid}>
        <label>{t('settings.guardInterval')}<Input name="interval" type="number" min={5} required defaultValue={Math.max(5, config.guardIntervalSec)} /></label>
        <label>{t('settings.proxyHost')}<Input name="host" required defaultValue={config.host} /></label>
      </div>
      <label>{t('settings.bypass')}<Textarea name="bypass" defaultValue={config.bypass.join('\n')} spellCheck={false} /></label>
      <div><Button type="submit" variant="primary" disabled={busy}>{t('settings.apply')}</Button></div>
    </form>
  </Card>;
}

function CoreSettings({ settings, busy, save }: { settings: Settings; busy: boolean; save: (patch: Partial<Settings>) => Promise<void> }) {
  const { t } = useI18n();
  const [flags, setFlags] = useState(() => ({
    allowLan: settings.allowLan, ipv6: settings.ipv6, unifiedDelay: settings.unifiedDelay,
    tcpConcurrent: settings.tcpConcurrent, geodataMode: settings.geodataMode
  }));
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const field = (key: string) => String(fields.get(key) ?? '').trim();
    const optionalPort = (key: string): number | null => {
      const raw = field(key);
      return raw ? Number(raw) : null;
    };
    void save({
      ...flags, mixedPort: Number(field('mixedPort')),
      httpPort: optionalPort('httpPort') as unknown as number | undefined,
      socksPort: optionalPort('socksPort') as unknown as number | undefined,
      findProcessMode: field('findProcessMode') as Settings['findProcessMode'], logLevel: field('logLevel') as Settings['logLevel'],
      controllerHost: field('controllerHost'), controllerPort: Number(field('controllerPort')),
      defaultLatencyTestUrl: field('defaultLatencyTestUrl'), defaultLatencyTimeoutMs: Number(field('defaultLatencyTimeoutMs'))
    });
  }
  const textFields: Array<{ key: 'controllerHost' | 'defaultLatencyTestUrl' | 'defaultLatencyTimeoutMs'; label: TranslationKey; type: string }> = [
    { key: 'controllerHost', label: 'settings.controllerHost', type: 'text' },
    { key: 'defaultLatencyTestUrl', label: 'settings.testUrl', type: 'url' },
    { key: 'defaultLatencyTimeoutMs', label: 'settings.testTimeout', type: 'number' }
  ];
  return <Card style={{ minWidth: 0 }}>
    <SectionHeader title={t('settings.clash')} />
    <form className="cv-stack" onSubmit={submit}>
      <div className="cv-grid-2" style={grid}>
        {portFields.map(([key, label, required]) => <label key={key}>{t(label)}
          <Input name={key} type="number" min={1} max={65535} required={required} defaultValue={settings[key] || undefined} />
        </label>)}
        {textFields.map(({ key, label, type }) => <label key={key}>{t(label)}
          <Input name={key} type={type} min={type === 'number' ? 1 : undefined} max={type === 'number' ? 120000 : undefined}
            defaultValue={settings[key]} required />
        </label>)}
        <label>{t('settings.findProcessMode')}<Select name="findProcessMode" defaultValue={settings.findProcessMode}>
          {processModes.map((value) => <option key={value} value={value}>{t(`settings.option.${value}`)}</option>)}
        </Select></label>
        <label>{t('settings.logLevel')}<Select name="logLevel" defaultValue={settings.logLevel}>
          {logLevels.map((value) => <option key={value} value={value}>{t(`settings.option.${value}`)}</option>)}
        </Select></label>
      </div>
      <div className="cv-grid-2" style={grid}>
        {coreFlags.map(([key, label]) => <FormSwitch key={key} label={t(label)} checked={flags[key]} disabled={busy}
          onChange={(value) => setFlags((previous) => ({ ...previous, [key]: value }))} />)}
      </div>
      <div><Button type="submit" variant="primary" disabled={busy}>{t('settings.saveApply')}</Button></div>
    </form>
  </Card>;
}

export function SettingsPage(props: PageProps) {
  const { t } = useI18n();
  const { bootstrap, api, busy, run, notify } = props;
  const { settings } = bootstrap;
  async function save(patch: Partial<Settings>) {
    if (await run(() => api.updateSettings(patch))) notify('success', t('app.saved'));
  }
  const coreKey = JSON.stringify([
    ...coreFlags.map(([key]) => settings[key]), ...portFields.map(([key]) => settings[key]),
    settings.controllerHost, settings.defaultLatencyTestUrl, settings.defaultLatencyTimeoutMs, settings.findProcessMode, settings.logLevel
  ]);
  return <div className="cv-stack">
    <SystemSettings key={JSON.stringify(settings.sysProxy)} {...props} />
    <TunDnsSection {...props} save={save} />
    <Card style={{ minWidth: 0 }}>
      <SectionHeader title={t('settings.startup')} />
      <div className="cv-stack">
        <div>
          <FormSwitch label={t('home.silentDaemon')} checked={settings.silentDaemon} disabled={busy} onChange={(silentDaemon) => {
            void run(async () => {
              const status = await api.controlCore({ action: 'set_silent_daemon', silentDaemon });
              if (status.lastError) throw new Error(status.lastError);
            }).then((ok) => { if (ok) notify('success', t('app.saved')); });
          }} />
          <div className="cv-muted">{t('home.daemonHint')}</div>
        </div>
        <FormSwitch label={t('settings.stopOnExit')} checked={settings.stopCoreOnExit} disabled={busy}
          onChange={(stopCoreOnExit) => void save({ stopCoreOnExit })} />
      </div>
    </Card>
    <CoreSettings key={coreKey} settings={settings} busy={busy} save={save} />
    <UpdateBackupSection key={JSON.stringify(settings.webdav)} {...props} save={save} />
    <Card style={{ minWidth: 0 }}>
      <SectionHeader title={t('settings.interface')} />
      <div className="cv-stack">
        <fieldset disabled={busy} aria-label={t('app.language')} style={{ margin: 0, padding: 0, border: 0, minWidth: 0, overflowX: 'auto' }}>
          <SegmentedControl value={settings.language} options={languageOptions.map(({ value, key }) => ({ value, label: t(key) }))}
            onChange={(language) => void save({ language })} />
        </fieldset>
        <label>{t('settings.dataDir')}<Input className="cv-input cv-mono" readOnly value={bootstrap.dataDir} /></label>
        <label>{t('settings.pluginRoot')}<Input className="cv-input cv-mono" readOnly value={bootstrap.pluginRoot} /></label>
      </div>
    </Card>
  </div>;
}
