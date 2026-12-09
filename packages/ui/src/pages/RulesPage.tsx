import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { RulesPayload } from '@clash-verge/shared';
import type { PageProps } from '../App.js';
import { Badge, Button, Card, EmptyState, Input, SectionHeader, Select } from '../components/primitives.js';
import { useI18n } from '../i18n/index.js';

const PAGE_SIZE = 200;

export function RulesPage({ api, bootstrap, busy, notify, run }: PageProps) {
  const { t, locale } = useI18n();
  const [data, setData] = useState<RulesPayload | null>(null);
  const [search, setSearch] = useState('');
  const [ruleType, setRuleType] = useState('all');
  const [limit, setLimit] = useState(PAGE_SIZE);

  const running = bootstrap.core.running;

  const loadRules = useCallback(async () => {
    if (!running) return;
    const next = await api.getRules();
    setData(next);
  }, [api, running]);

  useEffect(() => {
    if (!running) return;
    void run(loadRules, false);
  }, [running, loadRules]);

  const ruleTypes = useMemo(() => {
    const types = new Set<string>();
    for (const item of data?.rules ?? []) types.add(item.type);
    return [...types].sort();
  }, [data]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data?.rules ?? []).filter((item) => {
      if (ruleType !== 'all' && item.type !== ruleType) return false;
      if (!q) return true;
      return item.payload.toLowerCase().includes(q)
        || item.proxy.toLowerCase().includes(q)
        || item.type.toLowerCase().includes(q);
    });
  }, [data, search, ruleType]);

  if (!running) {
    return <EmptyState title={t('rules.title')} description={t('rules.stopped')} />;
  }

  const providers = Object.values(data?.providers ?? {});
  const visible = filtered.slice(0, limit);
  const remaining = Math.max(0, filtered.length - visible.length);

  async function updateProvider(name?: string) {
    let updatedCount = 0;
    const ok = await run(async () => {
      const res = await api.updateRuleProvider(name);
      updatedCount = res.updated.length;
      await loadRules();
    }, false);
    if (ok) notify('success', t('rules.providerUpdated', { count: updatedCount }));
  }

  return (
    <div className="cv-stack">
      {providers.length > 0 && (
        <Card>
          <SectionHeader
            title={t('rules.providersTitle')}
            action={
              <Button size="sm" disabled={busy} onClick={() => void updateProvider()}>
                <RefreshCw size={13} aria-hidden />{t('rules.updateAllProviders')}
              </Button>
            }
          />
          <div className="cv-grid-2" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,240px),1fr))' }}>
            {providers.map((provider) => (
              <Card key={provider.name} compact style={{ background: 'var(--cv-bg)' }}>
                <div className="cv-row-between">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {provider.name}
                    </div>
                    <div className="cv-row" style={{ marginTop: 4 }}>
                      <Badge>{provider.behavior}</Badge>
                      <Badge tone="info">{t('rules.ruleCount', { count: provider.ruleCount })}</Badge>
                    </div>
                    {provider.updatedAt && (
                      <div className="cv-muted" style={{ marginTop: 4 }}>
                        {new Date(provider.updatedAt).toLocaleString(locale)}
                      </div>
                    )}
                  </div>
                  <Button size="sm" disabled={busy} onClick={() => void updateProvider(provider.name)}>
                    {t('rules.updateProvider')}
                  </Button>
                </div>
              </Card>
            ))}
          </div>
        </Card>
      )}

      <Card>
        <SectionHeader
          title={t('rules.listTitle')}
          subtitle={t('rules.totalMatches', { shown: visible.length, total: filtered.length })}
          action={
            <Button size="sm" disabled={busy} onClick={() => void run(loadRules, false)}>
              <RefreshCw size={13} aria-hidden />{t('app.refresh')}
            </Button>
          }
        />
        <div className="cv-stack" style={{ gap: 'var(--cv-space-3)' }}>
          <div className="cv-row">
            <Input
              value={search}
              placeholder={t('rules.searchPlaceholder')}
              onChange={(event) => {
                setSearch(event.currentTarget.value);
                setLimit(PAGE_SIZE);
              }}
              style={{ flex: 1, minWidth: 180 }}
            />
            <Select
              value={ruleType}
              onChange={(event) => {
                setRuleType(event.currentTarget.value);
                setLimit(PAGE_SIZE);
              }}
              style={{ width: 'auto' }}
            >
              <option value="all">{t('rules.allTypes')}</option>
              {ruleTypes.map((type) => <option key={type} value={type}>{type}</option>)}
            </Select>
          </div>

          {!visible.length ? (
            <EmptyState title={t('rules.empty')} />
          ) : (
            <div className="cv-stack" style={{ gap: 6 }}>
              {visible.map((item, index) => (
                <div key={`${item.type}-${item.payload}-${item.proxy}-${index}`} className="cv-list-row">
                  <div className="cv-row" style={{ minWidth: 0, flex: 1 }}>
                    <Badge>{item.type}</Badge>
                    <span className="cv-mono" style={{ overflowWrap: 'anywhere' }}>{item.payload || '*'}</span>
                  </div>
                  <Badge tone="info">{item.proxy}</Badge>
                </div>
              ))}
              {remaining > 0 && (
                <div style={{ textAlign: 'center', marginTop: 6 }}>
                  <Button size="sm" onClick={() => setLimit((prev) => prev + PAGE_SIZE)}>
                    {t('rules.loadMore', { remaining })}
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
