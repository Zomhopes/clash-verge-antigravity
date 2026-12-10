import { useState, type FormEvent } from 'react';
import { FilePlus2, Link2, RefreshCw } from 'lucide-react';
import type { ProfileItem } from '@clash-verge/shared';
import type { PageProps } from '../App.js';
import type { ProfilePatch } from '../api.js';
import { Badge, Button, Card, EmptyState, Input, Modal, NoticeBanner, Select, Switch, Textarea } from '../components/primitives.js';
import { useI18n, type TranslationKey } from '../i18n/index.js';
import { TrafficUsage } from './HomePage.js';

const starterYaml = 'proxies: []\nproxy-groups: []\nrules:\n  - MATCH,DIRECT\n';
const ellipsis = { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } as const;
type Dialog = { kind: 'remote' } | { kind: 'local' }
  | { kind: 'meta' | 'yaml' | 'preview' | 'delete'; profile: ProfileItem };
const titles: Record<Dialog['kind'], TranslationKey> = {
  remote: 'profiles.importUrl', local: 'profiles.importLocal', meta: 'profiles.metadata',
  yaml: 'profiles.editYaml', preview: 'profiles.preview', delete: 'app.delete'
};

function urlHost(url?: string) {
  if (!url) return undefined;
  try { return new URL(url).host; } catch { return url; }
}

export function ProfilesPage({ api, bootstrap, busy, notify, run }: PageProps) {
  const { t, locale } = useI18n();
  const [dialog, setDialog] = useState<Dialog>();
  const [source, setSource] = useState('');
  const [useProxy, setUseProxy] = useState(false);
  const [insecure, setInsecure] = useState(false);
  const [failure, setFailure] = useState('');
  const close = () => { if (!busy) setDialog(undefined); };
  function open(next: Dialog, yaml = '') {
    setFailure('');
    setSource(yaml);
    const profile = 'profile' in next ? next.profile : undefined;
    setUseProxy(profile?.useProxyForUpdate ?? false);
    setInsecure(profile?.allowInsecure ?? false);
    setDialog(next);
  }
  async function view(profile: ProfileItem, kind: 'yaml' | 'preview') {
    await run(async () => {
      const yaml = kind === 'yaml' ? (await api.readProfileFile(profile.id)).content : (await api.getRuntimePreview(profile.id)).yamlText;
      open({ kind, profile }, yaml);
    }, false);
  }
  async function updateAll() {
    let result: Awaited<ReturnType<typeof api.updateAllProfiles>> | undefined;
    if (await run(async () => { result = await api.updateAllProfiles(); }) && result) {
      const message = t('profiles.updateResult', { updated: result.updated.length, failed: result.failed.length });
      notify(result.failed.length ? 'danger' : 'success', [message, ...result.failed.map(({ error }) => error)].join(' '));
    }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!dialog) return;
    const data = new FormData(event.currentTarget);
    const field = (key: string) => String(data.get(key) ?? '').trim();
    setFailure('');
    const ok = await run(async () => {
      try {
        switch (dialog.kind) {
          case 'remote':
          case 'meta': {
            const patch: ProfilePatch = { name: field('name') || undefined };
            if (dialog.kind === 'remote' || dialog.profile.type === 'remote') {
              Object.assign(patch, {
                url: field('url'), userAgent: field('userAgent'), updateIntervalHours: Number(field('interval')),
                useProxyForUpdate: useProxy, allowInsecure: insecure
              });
            }
            if (dialog.kind === 'meta') {
              Object.assign(patch, {
                mergeOverrideId: field('mergeOverrideId'),
                scriptOverrideId: field('scriptOverrideId')
              });
            }
            if (dialog.kind === 'remote') await api.importProfileUrl({ ...patch, url: field('url') });
            else await api.editProfileMeta(dialog.profile.id, patch);
            break;
          }
          case 'local': await api.importProfileLocal({ name: field('name'), content: source }); break;
          case 'yaml': await api.saveProfileFile(dialog.profile.id, source); break;
          case 'delete': await api.deleteProfile(dialog.profile.id); break;
          case 'preview': break;
        }
      } catch (error) {
        setFailure(t('app.error', { detail: error instanceof Error ? error.message : String(error) }));
        throw error;
      }
    });
    if (ok) {
      setDialog(undefined);
      notify('success', t('app.saved'));
    }
  }
  const profile = dialog && 'profile' in dialog ? dialog.profile : undefined;
  const remoteFields = dialog?.kind === 'remote' || (dialog?.kind === 'meta' && profile?.type === 'remote');
  const mergeOverrides = bootstrap.overrides.filter((item) => item.kind === 'merge' && (item.scope === 'profile' || item.id === profile?.mergeOverrideId));
  const scriptOverrides = bootstrap.overrides.filter((item) => item.kind === 'script' && (item.scope === 'profile' || item.id === profile?.scriptOverrideId));
  const overrideNameById = new Map(bootstrap.overrides.map((item) => [item.id, item.name]));
  return <div className="cv-stack">
    <div className="cv-row">
      <Button variant="primary" disabled={busy} onClick={() => open({ kind: 'remote' })}><Link2 size={14} aria-hidden />{t('profiles.importUrl')}</Button>
      <Button disabled={busy} onClick={() => open({ kind: 'local' }, starterYaml)}><FilePlus2 size={14} aria-hidden />{t('profiles.importLocal')}</Button>
      <Button disabled={busy || !bootstrap.profiles.some(({ type }) => type === 'remote')} onClick={() => void updateAll()}>
        <RefreshCw size={14} aria-hidden />{t('profiles.updateAll')}
      </Button>
    </div>
    {!bootstrap.profiles.length ? <EmptyState title={t('profiles.empty')} /> :
      <div className="cv-grid-2" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,260px),1fr))' }}>
        {bootstrap.profiles.map((item) => {
          const active = item.id === bootstrap.activeProfileId;
          const host = urlHost(item.url);
          const activate = () => { if (!busy && !active) void run(() => api.selectProfile(item.id)); };
          return <div key={item.id} style={{ minWidth: 0 }} onClick={activate}>
            <Card style={{
              minWidth: 0, height: '100%', borderColor: active ? 'var(--cv-border-info)' : undefined,
              cursor: !active && !busy ? 'pointer' : undefined
            }}>
              <div className="cv-stack">
                <div>
                  <h2 className="cv-section-title" style={ellipsis} title={item.name}>{item.name}</h2>
                  {host && <div className="cv-muted" style={ellipsis} title={host}>{host}</div>}
                </div>
                <div className="cv-row">
                  <Badge>{t(`profiles.${item.type}`)}</Badge>
                  {active && <Badge tone="info">{t('profiles.active')}</Badge>}
                  {item.mergeOverrideId && overrideNameById.has(item.mergeOverrideId) && (
                    <Badge tone="success">Merge: {overrideNameById.get(item.mergeOverrideId)}</Badge>
                  )}
                  {item.scriptOverrideId && overrideNameById.has(item.scriptOverrideId) && (
                    <Badge tone="warning">JS: {overrideNameById.get(item.scriptOverrideId)}</Badge>
                  )}
                </div>
                {item.userInfo && <TrafficUsage info={item.userInfo} />}
                <div className="cv-muted">{t('profiles.updated', { date: new Date(item.updatedAt).toLocaleString(locale) })}</div>
                <div className="cv-row" onClick={(event) => event.stopPropagation()}>
                  {!active && <Button size="sm" variant="primary" disabled={busy} onClick={activate}>{t('profiles.activate')}</Button>}
                  {item.type === 'remote' && <Button size="sm" disabled={busy} onClick={() => void run(() => api.updateProfile(item.id))}>{t('profiles.update')}</Button>}
                  <Button size="sm" disabled={busy} onClick={() => open({ kind: 'meta', profile: item })}>{t('profiles.metadata')}</Button>
                  <Button size="sm" disabled={busy} onClick={() => void view(item, 'yaml')}>{t('profiles.editYaml')}</Button>
                  <Button size="sm" disabled={busy} onClick={() => void view(item, 'preview')}>{t('profiles.preview')}</Button>
                  <Button size="sm" variant="danger" disabled={busy} onClick={() => open({ kind: 'delete', profile: item })}>{t('app.delete')}</Button>
                </div>
              </div>
            </Card>
          </div>;
        })}
      </div>}
    {dialog && <Modal open title={t(titles[dialog.kind])} onClose={close} footer={<>
      <Button disabled={busy} onClick={close}>{t(dialog.kind === 'preview' ? 'app.close' : 'app.cancel')}</Button>
      {dialog.kind !== 'preview' && <Button form="profile-editor" type="submit" disabled={busy} variant={dialog.kind === 'delete' ? 'danger' : 'primary'}>
        {t(dialog.kind === 'delete' ? 'app.delete' : dialog.kind === 'remote' || dialog.kind === 'local' ? 'profiles.import' : 'app.save')}
      </Button>}
    </>}>
      <form id="profile-editor" className="cv-stack" onSubmit={(event) => void submit(event)}>
        {failure && <div role="alert" style={{ overflowWrap: 'anywhere' }}><NoticeBanner tone="danger">{failure}</NoticeBanner></div>}
        {dialog.kind === 'delete' && <div style={{ overflowWrap: 'anywhere' }}>{t('profiles.confirmDelete', { name: dialog.profile.name })}</div>}
        {remoteFields && <label>{t('profiles.url')}<Input name="url" type="url" required defaultValue={profile?.url} /></label>}
        {(dialog.kind === 'remote' || dialog.kind === 'local' || dialog.kind === 'meta') &&
          <label>{t('profiles.name')}<Input name="name" required={dialog.kind !== 'remote'} defaultValue={profile?.name} /></label>}
        {remoteFields && <>
          <label>{t('profiles.agent')}<Input name="userAgent" defaultValue={profile?.userAgent} /></label>
          <label>{t('profiles.interval')}<Input name="interval" type="number" min="0" step="any" defaultValue={profile?.updateIntervalHours ?? 0} /></label>
          <div className="cv-row-between">{t('profiles.useProxy')}<Switch ariaLabel={t('profiles.useProxy')} checked={useProxy} disabled={busy} onChange={setUseProxy} /></div>
          <div className="cv-row-between">{t('profiles.insecure')}<Switch ariaLabel={t('profiles.insecure')} checked={insecure} disabled={busy} onChange={setInsecure} /></div>
        </>}
        {dialog.kind === 'meta' && (
          <>
            <label>
              {t('profiles.mergeOverride')}
              <Select name="mergeOverrideId" defaultValue={profile?.mergeOverrideId ?? ''}>
                <option value="">{t('profiles.overrideNone')}</option>
                {mergeOverrides.map((ov) => <option key={ov.id} value={ov.id}>{ov.name}</option>)}
              </Select>
            </label>
            <label>
              {t('profiles.scriptOverride')}
              <Select name="scriptOverrideId" defaultValue={profile?.scriptOverrideId ?? ''}>
                <option value="">{t('profiles.overrideNone')}</option>
                {scriptOverrides.map((ov) => <option key={ov.id} value={ov.id}>{ov.name}</option>)}
              </Select>
            </label>
          </>
        )}
        {(dialog.kind === 'local' || dialog.kind === 'yaml' || dialog.kind === 'preview') &&
          <label>{t('profiles.yaml')}<Textarea rows={12} spellCheck={false} wrap="off" required readOnly={dialog.kind === 'preview'}
            value={source} onChange={(event) => setSource(event.currentTarget.value)} /></label>}
      </form>
    </Modal>}
  </div>;
}
