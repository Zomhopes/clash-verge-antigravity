import { useState, type FormEvent } from 'react';
import { Globe, LoaderCircle, Plus, RefreshCw, Trash2, Zap } from 'lucide-react';
import type { IpInfoResult, SiteTestResult, TestSiteItem } from '@clash-verge/shared';
import type { PageProps } from '../App.js';
import { Badge, Button, Card, Input, Modal, SectionHeader } from '../components/primitives.js';
import { useI18n } from '../i18n/index.js';

function delayTone(result?: SiteTestResult): 'neutral' | 'success' | 'warning' | 'danger' {
  if (!result) return 'neutral';
  if (!result.ok) return 'danger';
  if ((result.delayMs ?? 0) < 300) return 'success';
  if ((result.delayMs ?? 0) < 800) return 'warning';
  return 'danger';
}

export function TestPage({ api, bootstrap, busy, notify, run }: PageProps) {
  const { t } = useI18n();
  const [ipInfo, setIpInfo] = useState<IpInfoResult | null>(null);
  const [checkingIp, setCheckingIp] = useState(false);
  const [results, setResults] = useState<Record<string, SiteTestResult>>({});
  const [testingIds, setTestingIds] = useState<Set<string>>(new Set());
  const [addingSite, setAddingSite] = useState(false);
  const [siteName, setSiteName] = useState('');
  const [siteUrl, setSiteUrl] = useState('');

  const sites = bootstrap.settings.testSites;

  async function checkIp() {
    setCheckingIp(true);
    try {
      const info = await api.testIp();
      setIpInfo(info);
    } catch (error) {
      notify('danger', t('app.error', { detail: error instanceof Error ? error.message : String(error) }));
    } finally {
      setCheckingIp(false);
    }
  }

  async function testTargets(targets: TestSiteItem[]) {
    if (!targets.length) return;
    const ids = targets.map((s) => s.id);
    setTestingIds((prev) => new Set([...prev, ...ids]));
    try {
      const { results: batch } = await api.testSites(targets);
      setResults((prev) => {
        const next = { ...prev };
        for (const item of batch) next[item.id] = item;
        return next;
      });
    } catch (error) {
      notify('danger', t('app.error', { detail: error instanceof Error ? error.message : String(error) }));
    } finally {
      setTestingIds((prev) => {
        const next = new Set(prev);
        for (const id of ids) next.delete(id);
        return next;
      });
    }
  }

  async function handleAddSite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedName = siteName.trim();
    const trimmedUrl = siteUrl.trim();
    if (!trimmedName || !trimmedUrl) return;
    const newSite: TestSiteItem = {
      id: `custom-${Date.now()}`,
      name: trimmedName,
      url: trimmedUrl,
      builtin: false
    };
    const ok = await run(() => api.updateSettings({ testSites: [...sites, newSite] }));
    if (ok) {
      setSiteName('');
      setSiteUrl('');
      setAddingSite(false);
      notify('success', t('app.saved'));
    }
  }

  async function removeSite(id: string) {
    const ok = await run(() => api.updateSettings({ testSites: sites.filter((s) => s.id !== id) }));
    if (ok) notify('success', t('app.saved'));
  }

  const testingAny = testingIds.size > 0;
  const locationParts = ipInfo ? [ipInfo.country, ipInfo.region, ipInfo.city].filter(Boolean) : [];

  return (
    <div className="cv-stack">
      <Card>
        <SectionHeader
          title={t('test.ipTitle')}
          action={
            <Button variant="primary" size="sm" disabled={busy || checkingIp} onClick={() => void checkIp()}>
              {checkingIp ? <LoaderCircle size={13} className="cv-spin" aria-hidden /> : <Globe size={13} aria-hidden />}
              {t(checkingIp ? 'test.checkingIp' : 'test.checkIp')}
            </Button>
          }
        />
        {!ipInfo ? (
          <div className="cv-muted">{t('test.ipEmpty')}</div>
        ) : (
          <div className="cv-stack" style={{ gap: 8 }}>
            <div className="cv-row">
              <span className="cv-stat-value" style={{ marginTop: 0 }}>{ipInfo.ip}</span>
              <Badge tone={ipInfo.viaProxy ? 'success' : 'warning'}>
                {t(ipInfo.viaProxy ? 'test.viaProxy' : 'test.viaDirect')}
              </Badge>
              {ipInfo.countryCode && <Badge>{ipInfo.countryCode}</Badge>}
            </div>
            <div className="cv-grid-2">
              <div className="cv-row-between">
                <span className="cv-muted">{t('test.location')}</span>
                <span>{locationParts.join(' · ') || t('app.unavailable')}</span>
              </div>
              <div className="cv-row-between">
                <span className="cv-muted">{t('test.asn')}</span>
                <span className="cv-mono">{ipInfo.asn || t('app.unavailable')}</span>
              </div>
              <div className="cv-row-between">
                <span className="cv-muted">{t('test.isp')}</span>
                <span style={{ overflowWrap: 'anywhere' }}>{ipInfo.isp || t('app.unavailable')}</span>
              </div>
            </div>
          </div>
        )}
      </Card>

      <Card>
        <SectionHeader
          title={t('test.sitesTitle')}
          subtitle={t('test.coreHint', { port: bootstrap.core.mixedPort })}
          action={
            <>
              <Button size="sm" disabled={busy} onClick={() => setAddingSite(true)}>
                <Plus size={13} aria-hidden />{t('test.addSite')}
              </Button>
              <Button variant="primary" size="sm" disabled={busy || testingAny || !sites.length} onClick={() => void testTargets(sites)}>
                {testingAny ? <LoaderCircle size={13} className="cv-spin" aria-hidden /> : <Zap size={13} aria-hidden />}
                {t(testingAny ? 'test.testing' : 'test.testAll')}
              </Button>
            </>
          }
        />

        <div className="cv-grid-3" style={{ gridTemplateColumns: 'repeat(auto-fill,minmax(min(100%,210px),1fr))' }}>
          {sites.map((site) => {
            const res = results[site.id];
            const isTesting = testingIds.has(site.id);
            return (
              <Card key={site.id} compact style={{ background: 'var(--cv-bg)' }}>
                <div className="cv-stack" style={{ gap: 8 }}>
                  <div className="cv-row-between">
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {site.name}
                      </div>
                      <div className="cv-muted cv-mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={site.url}>
                        {site.url}
                      </div>
                    </div>
                    {!site.builtin && (
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void removeSite(site.id)}>
                        <Trash2 size={13} aria-hidden />
                      </Button>
                    )}
                  </div>
                  <div className="cv-row-between">
                    <div className="cv-row">
                      <Badge tone={delayTone(res)}>
                        {isTesting
                          ? t('test.testing')
                          : !res
                            ? t('test.untested')
                            : res.ok
                              ? t('test.ms', { delay: res.delayMs ?? 0 })
                              : t('test.failed')}
                      </Badge>
                      {res?.statusCode && <Badge>{t('test.statusCode', { code: res.statusCode })}</Badge>}
                    </div>
                    <Button size="sm" disabled={busy || isTesting} onClick={() => void testTargets([site])}>
                      {isTesting ? <LoaderCircle size={12} className="cv-spin" aria-hidden /> : <RefreshCw size={12} aria-hidden />}
                    </Button>
                  </div>
                  {res && !res.ok && res.error && (
                    <div className="cv-muted" style={{ overflowWrap: 'anywhere', color: 'var(--cv-text-danger)' }}>
                      {res.error}
                    </div>
                  )}
                </div>
              </Card>
            );
          })}
        </div>
      </Card>

      {addingSite && (
        <Modal
          open
          title={t('test.addSite')}
          onClose={() => { if (!busy) setAddingSite(false); }}
          footer={
            <>
              <Button disabled={busy} onClick={() => setAddingSite(false)}>{t('app.cancel')}</Button>
              <Button form="add-site-form" type="submit" variant="primary" disabled={busy}>{t('app.save')}</Button>
            </>
          }
        >
          <form id="add-site-form" className="cv-stack" onSubmit={(event) => void handleAddSite(event)}>
            <label>
              {t('test.siteName')}
              <Input required value={siteName} onChange={(e) => setSiteName(e.currentTarget.value)} />
            </label>
            <label>
              {t('test.siteUrl')}
              <Input type="url" required placeholder="https://example.com" value={siteUrl} onChange={(e) => setSiteUrl(e.currentTarget.value)} />
            </label>
          </form>
        </Modal>
      )}
    </div>
  );
}
