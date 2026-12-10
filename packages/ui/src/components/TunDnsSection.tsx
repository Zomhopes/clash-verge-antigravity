import { useState, type FormEvent } from 'react';
import { ShieldCheck, ShieldOff, RefreshCw, Download } from 'lucide-react';
import type { DnsConfig, Settings, TunConfig } from '@clash-verge/shared';
import type { PageProps } from '../App.js';
import { Badge, Button, Card, Input, NoticeBanner, SectionHeader, Select, Switch, Textarea } from './primitives.js';
import { useI18n } from '../i18n/index.js';

const grid = { gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,230px),1fr))' };
const tunStacks = ['mixed', 'gvisor', 'system'] as const;
const dnsModes = ['fake-ip', 'redir-host'] as const;

function splitLines(raw: FormDataEntryValue | null): string[] {
  return String(raw ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function ToggleRow({
  label,
  hint,
  checked,
  disabled,
  onChange
}: {
  label: string;
  hint?: string;
  checked: boolean;
  disabled: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div>
      <div className="cv-row-between">
        <span>{label}</span>
        <Switch ariaLabel={label} checked={checked} disabled={disabled} onChange={onChange} />
      </div>
      {hint ? <div className="cv-muted">{hint}</div> : null}
    </div>
  );
}

function TunCard({
  tun,
  daemonRunning,
  busy,
  save
}: {
  tun: TunConfig;
  daemonRunning: boolean;
  busy: boolean;
  save: (patch: Partial<Settings>) => Promise<void>;
}) {
  const { t } = useI18n();
  const [enable, setEnable] = useState(tun.enable);
  const [autoRoute, setAutoRoute] = useState(tun.autoRoute);
  const [strictRoute, setStrictRoute] = useState(tun.strictRoute);
  const [autoDetectInterface, setAutoDetectInterface] = useState(tun.autoDetectInterface);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const next: TunConfig = {
      enable,
      stack: String(fields.get('stack')) as TunConfig['stack'],
      device: String(fields.get('device') ?? '').trim() || 'utun198',
      mtu: Math.max(1280, Number(fields.get('mtu')) || 9000),
      autoRoute,
      strictRoute,
      autoDetectInterface,
      dnsHijack: splitLines(fields.get('dnsHijack'))
    };
    void save({ tun: next });
  }

  return (
    <Card style={{ minWidth: 0 }}>
      <SectionHeader title={t('tun.title')} />
      <form className="cv-stack" onSubmit={submit}>
        <ToggleRow
          label={t('home.tunMode')}
          hint={!daemonRunning ? t('service.needInstallForTun') : undefined}
          checked={enable}
          disabled={busy || (!daemonRunning && !enable)}
          onChange={setEnable}
        />
        <div className="cv-grid-2" style={grid}>
          <label>
            {t('tun.stack')}
            <Select name="stack" defaultValue={tun.stack}>
              {tunStacks.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </Select>
          </label>
          <label>
            {t('tun.device')}
            <Input name="device" required defaultValue={tun.device} />
          </label>
          <label>
            {t('tun.mtu')}
            <Input name="mtu" type="number" min={1280} max={65535} required defaultValue={tun.mtu} />
          </label>
        </div>
        <div className="cv-grid-2" style={grid}>
          <ToggleRow label={t('tun.autoRoute')} checked={autoRoute} disabled={busy} onChange={setAutoRoute} />
          <ToggleRow label={t('tun.strictRoute')} checked={strictRoute} disabled={busy} onChange={setStrictRoute} />
          <ToggleRow
            label={t('tun.autoDetectInterface')}
            checked={autoDetectInterface}
            disabled={busy}
            onChange={setAutoDetectInterface}
          />
        </div>
        <label>
          {t('tun.dnsHijack')}
          <Textarea name="dnsHijack" defaultValue={tun.dnsHijack.join('\n')} spellCheck={false} style={{ minHeight: 72 }} />
        </label>
        <div>
          <Button type="submit" variant="primary" disabled={busy}>
            {t('settings.saveApply')}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function DnsCard({
  dns,
  busy,
  save
}: {
  dns: DnsConfig;
  busy: boolean;
  save: (patch: Partial<Settings>) => Promise<void>;
}) {
  const { t } = useI18n();
  const [override, setOverride] = useState(dns.override);
  const [enable, setEnable] = useState(dns.enable);
  const [ipv6, setIpv6] = useState(dns.ipv6);
  const [fallbackGeoip, setFallbackGeoip] = useState(dns.fallbackFilterGeoip);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!override) {
      void save({ dns: { ...dns, override: false } });
      return;
    }
    const fields = new FormData(event.currentTarget);
    const rawYaml = String(fields.get('rawYaml') ?? '').trim();
    const next: DnsConfig = {
      override,
      enable,
      ipv6,
      enhancedMode: (String(fields.get('enhancedMode') ?? dns.enhancedMode) || dns.enhancedMode) as DnsConfig['enhancedMode'],
      fakeIpRange: String(fields.get('fakeIpRange') ?? '').trim() || '198.18.0.1/16',
      fakeIpFilter: splitLines(fields.get('fakeIpFilter')),
      defaultNameserver: splitLines(fields.get('defaultNameserver')),
      nameserver: splitLines(fields.get('nameserver')),
      fallback: splitLines(fields.get('fallback')),
      fallbackFilterGeoip: fallbackGeoip,
      fallbackFilterGeoipCode: String(fields.get('fallbackFilterGeoipCode') ?? '').trim() || 'CN',
      ...(rawYaml ? { rawYaml } : { rawYaml: '' })
    };
    void save({ dns: next });
  }

  return (
    <Card style={{ minWidth: 0 }}>
      <SectionHeader title={t('dns.title')} />
      <form className="cv-stack" onSubmit={submit}>
        <ToggleRow label={t('dns.override')} checked={override} disabled={busy} onChange={setOverride} />
        {override ? (
          <>
            <div className="cv-grid-2" style={grid}>
              <ToggleRow label={t('dns.enable')} checked={enable} disabled={busy} onChange={setEnable} />
              <ToggleRow label={t('settings.ipv6')} checked={ipv6} disabled={busy} onChange={setIpv6} />
              <ToggleRow
                label={t('dns.fallbackFilterGeoip')}
                checked={fallbackGeoip}
                disabled={busy}
                onChange={setFallbackGeoip}
              />
            </div>
            <div className="cv-grid-2" style={grid}>
              <label>
                {t('dns.enhancedMode')}
                <Select name="enhancedMode" defaultValue={dns.enhancedMode}>
                  {dnsModes.map((value) => (
                    <option key={value} value={value}>
                      {value}
                    </option>
                  ))}
                </Select>
              </label>
              <label>
                {t('dns.fakeIpRange')}
                <Input name="fakeIpRange" defaultValue={dns.fakeIpRange} />
              </label>
              <label>
                {t('dns.fallbackFilterGeoipCode')}
                <Input name="fallbackFilterGeoipCode" defaultValue={dns.fallbackFilterGeoipCode} />
              </label>
            </div>
            <div className="cv-grid-2" style={grid}>
              <label>
                {t('dns.defaultNameserver')}
                <Textarea name="defaultNameserver" defaultValue={dns.defaultNameserver.join('\n')} spellCheck={false} style={{ minHeight: 84 }} />
              </label>
              <label>
                {t('dns.nameserver')}
                <Textarea name="nameserver" defaultValue={dns.nameserver.join('\n')} spellCheck={false} style={{ minHeight: 84 }} />
              </label>
              <label>
                {t('dns.fallback')}
                <Textarea name="fallback" defaultValue={dns.fallback.join('\n')} spellCheck={false} style={{ minHeight: 84 }} />
              </label>
              <label>
                {t('dns.fakeIpFilter')}
                <Textarea name="fakeIpFilter" defaultValue={dns.fakeIpFilter.join('\n')} spellCheck={false} style={{ minHeight: 84 }} />
              </label>
            </div>
            <label>
              {t('dns.rawYaml')}
              <Textarea
                name="rawYaml"
                defaultValue={dns.rawYaml ?? ''}
                placeholder={t('dns.rawYamlHint')}
                spellCheck={false}
                style={{ minHeight: 96 }}
              />
            </label>
          </>
        ) : null}
        <div>
          <Button type="submit" variant="primary" disabled={busy}>
            {t('settings.saveApply')}
          </Button>
        </div>
      </form>
    </Card>
  );
}

export function TunDnsSection({
  api,
  bootstrap,
  busy,
  run,
  notify,
  save
}: PageProps & { save: (patch: Partial<Settings>) => Promise<void> }) {
  const { t } = useI18n();
  const { daemon, settings } = bootstrap;
  const tone = daemon.running ? 'success' : daemon.installed ? 'warning' : 'neutral';
  const statusLabel = daemon.running
    ? t('service.statusRunning')
    : daemon.installed
      ? t('service.statusStopped')
      : t('service.statusNotInstalled');

  async function install() {
    const ok = await run(() => api.installService());
    if (ok) notify('success', t('service.installedOk'));
  }

  async function uninstall() {
    const ok = await run(() => api.uninstallService());
    if (ok) notify('success', t('service.uninstalledOk'));
  }

  return (
    <>
      <Card style={{ minWidth: 0 }}>
        <SectionHeader
          title={t('service.title')}
          subtitle={t('service.description')}
          action={<Badge tone={tone}>{statusLabel}</Badge>}
        />
        <div className="cv-stack">
          <div className="cv-grid-2" style={grid}>
            <div className="cv-row-between">
              <span className="cv-muted">{t('service.socket')}</span>
              <code className="cv-mono">{daemon.socketPath}</code>
            </div>
            <div className="cv-row-between">
              <span className="cv-muted">{t('service.version')}</span>
              <span className="cv-mono">{daemon.version || t('app.unavailable')}</span>
            </div>
          </div>
          {daemon.error ? <NoticeBanner tone="danger">{daemon.error}</NoticeBanner> : null}
          <div className="cv-row">
            <Button variant="primary" disabled={busy} onClick={() => void install()}>
              {daemon.installed ? <RefreshCw size={14} aria-hidden /> : <Download size={14} aria-hidden />}
              {daemon.installed ? t('service.reinstall') : t('service.install')}
            </Button>
            {daemon.installed ? (
              <Button variant="danger" disabled={busy} onClick={() => void uninstall()}>
                <ShieldOff size={14} aria-hidden />
                {t('service.uninstall')}
              </Button>
            ) : null}
            {daemon.running ? (
              <Badge tone="info">
                <ShieldCheck size={12} aria-hidden />
                {t('service.passwordlessReady')}
              </Badge>
            ) : null}
          </div>
        </div>
      </Card>
      <TunCard key={JSON.stringify(settings.tun)} tun={settings.tun} daemonRunning={daemon.running} busy={busy} save={save} />
      <DnsCard key={JSON.stringify(settings.dns)} dns={settings.dns} busy={busy} save={save} />
    </>
  );
}
