import { useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { Cloud, Download, RefreshCw, RotateCcw, Trash2, Upload } from 'lucide-react';
import type { BackupEntry, MihomoChannel, Settings, UpdateCheckResult, WebDavConfig } from '@clashtool/shared';
import type { PageProps } from '../App.js';
import { Badge, Button, Card, Input, NoticeBanner, SectionHeader, SegmentedControl } from './primitives.js';
import { useI18n } from '../i18n/index.js';

const grid = { gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,230px),1fr))' };

function formatSize(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** idx).toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export function UpdateBackupSection({
  api,
  bootstrap,
  busy,
  run,
  notify,
  save
}: PageProps & { save: (patch: Partial<Settings>) => Promise<void> }) {
  const { t } = useI18n();
  const { settings } = bootstrap;
  const [checkResult, setCheckResult] = useState<UpdateCheckResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [applying, setApplying] = useState<'mihomo' | 'geo' | null>(null);
  const [reinstallHint, setReinstallHint] = useState(false);
  const [entries, setEntries] = useState<BackupEntry[]>([]);
  const [davBusy, setDavBusy] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [davUrl, setDavUrl] = useState(settings.webdav.url);
  const [davUser, setDavUser] = useState(settings.webdav.username);
  const [passphrase, setPassphrase] = useState('');
  const [davPass, setDavPass] = useState(settings.webdav.password);
  const [davDir, setDavDir] = useState(settings.webdav.directory || '/clashtool');

  const currentDavConfig = (): WebDavConfig => ({
    url: davUrl.trim(),
    username: davUser.trim(),
    password: davPass,
    directory: davDir.trim() || '/clashtool'
  });

  async function handleCheckUpdates() {
    setChecking(true);
    try {
      const result = await api.checkUpdates();
      setCheckResult(result);
    } catch (error) {
      notify('danger', t('app.error', { detail: error instanceof Error ? error.message : String(error) }));
    } finally {
      setChecking(false);
    }
  }

  async function handleApplyUpdate(target: 'mihomo' | 'geo') {
    setApplying(target);
    try {
      let result: Awaited<ReturnType<typeof api.applyUpdate>> | undefined;
      const ok = await run(async () => {
        result = await api.applyUpdate(target);
      });
      if (ok && result) {
        if (result.daemonNeedsReinstall) setReinstallHint(true);
        notify('success', t('updates.updatedOk', { items: result.updated.join(', ') }));
        await handleCheckUpdates();
      }
    } finally {
      setApplying(null);
    }
  }

  async function handleLocalExport() {
    try {
      const { filename, content } = await api.exportBackup();
      const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.append(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      notify('success', t('backup.exportedOk', { name: filename }));
    } catch (error) {
      notify('danger', t('app.error', { detail: error instanceof Error ? error.message : String(error) }));
    }
  }

  async function handleLocalImport(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    try {
      const content = await file.text();
      let imported: { profileCount: number } | undefined;
      const ok = await run(async () => {
        imported = await api.importBackup(content);
      });
      if (ok && imported) {
        notify('success', t('backup.importedOk', { count: imported.profileCount }));
      }
    } catch (error) {
      notify('danger', t('app.error', { detail: error instanceof Error ? error.message : String(error) }));
    }
  }

  async function handleSaveWebDav(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await save({ webdav: currentDavConfig() });
  }

  async function handleWebDavTest() {
    setDavBusy(true);
    try {
      await api.webdavAction({ action: 'test', config: currentDavConfig() });
      notify('success', t('backup.testOk'));
    } catch (error) {
      notify('danger', t('app.error', { detail: error instanceof Error ? error.message : String(error) }));
    } finally {
      setDavBusy(false);
    }
  }

  async function handleWebDavList() {
    setDavBusy(true);
    try {
      const res = await api.webdavAction({ action: 'list', config: currentDavConfig() });
      setEntries(res.entries ?? []);
    } catch (error) {
      notify('danger', t('app.error', { detail: error instanceof Error ? error.message : String(error) }));
    } finally {
      setDavBusy(false);
    }
  }

  async function handleWebDavUpload() {
    setDavBusy(true);
    try {
      const res = await api.webdavAction({ action: 'upload', passphrase, config: currentDavConfig() });
      notify('success', t('backup.uploadedOk', { name: res.name ?? '' }));
      const list = await api.webdavAction({ action: 'list', config: currentDavConfig() });
      setEntries(list.entries ?? []);
    } catch (error) {
      notify('danger', t('app.error', { detail: error instanceof Error ? error.message : String(error) }));
    } finally {
      setDavBusy(false);
    }
  }

  async function handleWebDavRestore(name: string) {
    setDavBusy(true);
    try {
      let count = 0;
      const ok = await run(async () => {
        const res = await api.webdavAction({ action: 'restore', name, passphrase, config: currentDavConfig() });
        count = res.profileCount ?? 0;
      });
      if (ok) notify('success', t('backup.restoredOk', { name, count }));
    } finally {
      setDavBusy(false);
    }
  }

  async function handleWebDavDelete(name: string) {
    setDavBusy(true);
    try {
      await api.webdavAction({ action: 'delete', name, config: currentDavConfig() });
      setEntries((prev) => prev.filter((item) => item.name !== name));
      notify('success', t('backup.deletedOk', { name }));
    } catch (error) {
      notify('danger', t('app.error', { detail: error instanceof Error ? error.message : String(error) }));
    } finally {
      setDavBusy(false);
    }
  }

  const geoHasUpdate = checkResult?.geo.some((item) => item.hasUpdate) ?? false;

  return (
    <>
      <Card style={{ minWidth: 0 }}>
        <SectionHeader
          title={t('updates.title')}
          action={
            <Button size="sm" disabled={busy || checking || !!applying} onClick={() => void handleCheckUpdates()}>
              <RefreshCw size={14} className={checking ? 'ct-spin' : undefined} aria-hidden />
              {checking ? t('updates.checking') : t('updates.check')}
            </Button>
          }
        />
        <div className="ct-stack">
          <div className="ct-row-between">
            <span>{t('updates.channel')}</span>
            <SegmentedControl<MihomoChannel>
              value={settings.mihomoChannel}
              options={[
                { value: 'release', label: t('updates.release') },
                { value: 'alpha', label: t('updates.alpha') }
              ]}
              onChange={(mihomoChannel) => void save({ mihomoChannel })}
            />
          </div>
          {reinstallHint ? (
            <NoticeBanner tone="info" onDismiss={() => setReinstallHint(false)}>
              {t('updates.daemonReinstallHint')}
            </NoticeBanner>
          ) : null}
          <div className="ct-row-between">
            <div className="ct-row">
              <strong>Mihomo</strong>
              <Badge>{bootstrap.core.version || checkResult?.mihomo.currentVersion || t('app.unavailable')}</Badge>
              {checkResult?.mihomo.latestVersion ? (
                <Badge tone={checkResult.mihomo.hasUpdate ? 'warning' : 'success'}>
                  {checkResult.mihomo.hasUpdate
                    ? t('updates.latest', { version: checkResult.mihomo.latestVersion })
                    : t('updates.upToDate')}
                </Badge>
              ) : null}
            </div>
            <Button
              size="sm"
              variant={checkResult?.mihomo.hasUpdate ? 'primary' : 'default'}
              disabled={busy || !!applying}
              onClick={() => void handleApplyUpdate('mihomo')}
            >
              {applying === 'mihomo' ? t('updates.updating') : t('updates.updateMihomo')}
            </Button>
          </div>
          <div className="ct-row-between">
            <div className="ct-row">
              <strong>{t('home.geo')}</strong>
              <Badge tone={bootstrap.core.geoReady ? 'success' : 'warning'}>
                {t(bootstrap.core.geoReady ? 'home.geoReady' : 'home.geoMissing')}
              </Badge>
              {checkResult ? (
                <Badge tone={geoHasUpdate ? 'warning' : 'success'}>
                  {geoHasUpdate
                    ? t('updates.latest', { version: checkResult.geo[0]?.latestVersion ?? '' })
                    : t('updates.upToDate')}
                </Badge>
              ) : null}
            </div>
            <Button
              size="sm"
              variant={geoHasUpdate ? 'primary' : 'default'}
              disabled={busy || !!applying}
              onClick={() => void handleApplyUpdate('geo')}
            >
              {applying === 'geo' ? t('updates.updating') : t('updates.updateGeo')}
            </Button>
          </div>
        </div>
      </Card>

      <Card style={{ minWidth: 0 }}>
        <SectionHeader title={t('backup.title')} />
        <div className="ct-stack">
          <div className="ct-row-between">
            <span>{t('backup.localTitle')}</span>
            <div className="ct-row">
              <Button size="sm" disabled={busy} onClick={() => void handleLocalExport()}>
                <Download size={14} aria-hidden />
                {t('backup.export')}
              </Button>
              <Button size="sm" disabled={busy} onClick={() => fileInputRef.current?.click()}>
                <Upload size={14} aria-hidden />
                {t('backup.import')}
              </Button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                style={{ display: 'none' }}
                onChange={(event) => void handleLocalImport(event)}
              />
            </div>
          </div>

          <form className="ct-stack" onSubmit={(event) => void handleSaveWebDav(event)}>
            <div className="ct-muted">{t('backup.webdavTitle')}</div>
            <div className="ct-grid-2" style={grid}>
              <label>
                {t('backup.url')}
                <Input
                  type="url"
                  placeholder="https://dav.example.com/dav"
                  value={davUrl}
                  onChange={(e) => setDavUrl(e.currentTarget.value)}
                />
              </label>
              <label>
                {t('backup.directory')}
                <Input value={davDir} onChange={(e) => setDavDir(e.currentTarget.value)} />
              </label>
              <label>
                {t('backup.username')}
                <Input value={davUser} onChange={(e) => setDavUser(e.currentTarget.value)} />
              </label>
              <label>
                {t('backup.password')}
                <Input type="password" value={davPass} onChange={(e) => setDavPass(e.currentTarget.value)} />
              </label>
            </div>
            <label>
              {t('backup.passphrase')}
              <Input type="password" autoComplete="new-password" value={passphrase} onChange={(e) => setPassphrase(e.currentTarget.value)} />
            </label>
            <div className="ct-muted">{t('backup.passphraseHint')}</div>
            <div className="ct-row">
              <Button type="submit" size="sm" variant="primary" disabled={busy || davBusy}>
                {t('backup.saveConfig')}
              </Button>
              <Button size="sm" disabled={busy || davBusy || !davUrl.trim()} onClick={() => void handleWebDavTest()}>
                <Cloud size={14} aria-hidden />
                {t('backup.test')}
              </Button>
              <Button size="sm" disabled={busy || davBusy || !davUrl.trim() || passphrase.trim().length < 12 || passphrase === davPass} onClick={() => void handleWebDavUpload()}>
                <Upload size={14} aria-hidden />
                {t('backup.upload')}
              </Button>
              <Button size="sm" disabled={busy || davBusy || !davUrl.trim()} onClick={() => void handleWebDavList()}>
                <RefreshCw size={14} className={davBusy ? 'ct-spin' : undefined} aria-hidden />
                {t('backup.list')}
              </Button>
            </div>
          </form>

          {entries.length > 0 ? (
            <div className="ct-stack" style={{ gap: 'var(--ct-space-2)' }}>
              {entries.map((entry) => (
                <div
                  key={entry.name}
                  className="ct-row-between"
                  style={{
                    padding: '8px 10px',
                    borderRadius: 'var(--ct-radius-sm)',
                    border: '1px solid var(--ct-border)',
                    background: 'var(--ct-bg)'
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div className="ct-mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {entry.name}
                    </div>
                    <div className="ct-muted">
                      {formatSize(entry.sizeBytes)}
                      {entry.lastModified ? ` · ${entry.lastModified}` : ''}
                    </div>
                  </div>
                  <div className="ct-row">
                    <Button size="sm" disabled={busy || davBusy || !passphrase} onClick={() => void handleWebDavRestore(entry.name)}>
                      <RotateCcw size={13} aria-hidden />
                      {t('backup.restore')}
                    </Button>
                    <Button size="sm" variant="danger" disabled={busy || davBusy} onClick={() => void handleWebDavDelete(entry.name)}>
                      <Trash2 size={13} aria-hidden />
                      {t('app.delete')}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </Card>
    </>
  );
}
