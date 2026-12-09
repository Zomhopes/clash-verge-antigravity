import { useEffect, useMemo, useState } from 'react';
import { Pause, Play, Trash2, XCircle } from 'lucide-react';
import type { ConnectionItem, TelemetryPayload, TrafficPoint } from '@clash-verge/shared';
import type { PageProps } from '../App.js';
import {
  Badge, Button, Card, EmptyState, Input, Modal, SectionHeader, SegmentedControl, Select
} from '../components/primitives.js';
import { useI18n } from '../i18n/index.js';

type Tab = 'active' | 'closed';
type SortKey = 'latest' | 'traffic' | 'download' | 'upload';

function formatBytes(value: number, locale: string): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const safe = Math.max(0, value);
  const unit = safe < 1 ? 0 : Math.min(units.length - 1, Math.floor(Math.log(safe) / Math.log(1024)));
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: unit === 0 ? 0 : 1 }).format(safe / 1024 ** unit)} ${units[unit]}`;
}

function SpeedSparkline({ history, label }: { history: TrafficPoint[]; label: string }) {
  const width = 260;
  const height = 44;
  const points = history.slice(-60);
  const maxVal = Math.max(1024, ...points.flatMap((p) => [p.up, p.down]));
  const buildPath = (pick: (p: TrafficPoint) => number) => {
    if (points.length < 2) return '';
    return points.map((p, idx) => {
      const x = (idx / (points.length - 1)) * width;
      const y = height - 4 - (pick(p) / maxVal) * (height - 8);
      return `${idx === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');
  };

  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${width} ${height}`}
      style={{ width: '100%', height: 44, display: 'block' }}
      preserveAspectRatio="none"
    >
      <path d={buildPath((p) => p.down)} fill="none" stroke="var(--cv-text-info)" strokeWidth="1.8" />
      <path d={buildPath((p) => p.up)} fill="none" stroke="var(--cv-text-success)" strokeWidth="1.4" strokeDasharray="3 2" />
    </svg>
  );
}

function connectionTitle(item: ConnectionItem): string {
  const host = item.metadata.host || item.metadata.destinationIP || '-';
  return item.metadata.destinationPort ? `${host}:${item.metadata.destinationPort}` : host;
}

export function ConnectionsPage({ api, bootstrap, busy, notify, run }: PageProps) {
  const { t, locale } = useI18n();
  const [telemetry, setTelemetry] = useState<TelemetryPayload | null>(null);
  const [tab, setTab] = useState<Tab>('active');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<SortKey>('latest');
  const [paused, setPaused] = useState(false);
  const [selected, setSelected] = useState<ConnectionItem | null>(null);

  const running = bootstrap.core.running;

  useEffect(() => {
    if (!running || paused) return;
    let cancelled = false;
    const pull = async () => {
      try {
        const next = await api.pollTelemetry({ sinceLogId: Number.MAX_SAFE_INTEGER });
        if (!cancelled) setTelemetry(next);
      } catch {}
    };
    void pull();
    const timer = setInterval(() => { void pull(); }, 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [api, running, paused]);

  const list = useMemo(() => {
    const raw = tab === 'active' ? (telemetry?.activeConnections ?? []) : (telemetry?.closedConnections ?? []);
    const q = search.trim().toLowerCase();
    const filtered = q ? raw.filter((item) => {
      const hay = [
        item.metadata.host,
        item.metadata.destinationIP,
        item.metadata.sourceIP,
        item.metadata.process,
        item.rule,
        item.rulePayload,
        ...item.chains
      ].filter(Boolean).join(' ').toLowerCase();
      return hay.includes(q);
    }) : raw;

    return [...filtered].sort((a, b) => {
      switch (sort) {
        case 'traffic': return (b.upload + b.download) - (a.upload + a.download);
        case 'download': return b.download - a.download;
        case 'upload': return b.upload - a.upload;
        default: return new Date(b.start).getTime() - new Date(a.start).getTime();
      }
    });
  }, [telemetry, tab, search, sort]);

  if (!running) {
    return <EmptyState title={t('connections.title')} description={t('connections.stopped')} />;
  }

  async function closeOne(id: string) {
    const ok = await run(() => api.closeConnection(id), false);
    if (ok) {
      if (selected?.id === id) setSelected(null);
      const next = await api.pollTelemetry({ sinceLogId: Number.MAX_SAFE_INTEGER });
      setTelemetry(next);
    }
  }

  async function closeAll() {
    const ok = await run(() => api.closeConnection(), false);
    if (ok) {
      setSelected(null);
      notify('success', t('app.saved'));
      const next = await api.pollTelemetry({ sinceLogId: Number.MAX_SAFE_INTEGER });
      setTelemetry(next);
    }
  }

  async function clearClosed() {
    const ok = await run(async () => {
      const next = await api.pollTelemetry({ sinceLogId: Number.MAX_SAFE_INTEGER, clearClosed: true });
      setTelemetry(next);
    }, false);
    if (ok) notify('success', t('app.saved'));
  }

  const activeCount = telemetry?.activeConnections.length ?? 0;
  const closedCount = telemetry?.closedConnections.length ?? 0;

  return (
    <div className="cv-stack">
      <div className="cv-stat-grid">
        <Card compact>
          <div className="cv-muted">{t('connections.downloadSpeed')}</div>
          <div className="cv-stat-value" style={{ color: 'var(--cv-text-info)' }}>
            {formatBytes(telemetry?.traffic.down ?? 0, locale)}/s
          </div>
        </Card>
        <Card compact>
          <div className="cv-muted">{t('connections.uploadSpeed')}</div>
          <div className="cv-stat-value" style={{ color: 'var(--cv-text-success)' }}>
            {formatBytes(telemetry?.traffic.up ?? 0, locale)}/s
          </div>
        </Card>
        <Card compact>
          <div className="cv-muted">{t('connections.memory')}</div>
          <div className="cv-stat-value">{formatBytes(telemetry?.memoryBytes ?? 0, locale)}</div>
        </Card>
        <Card compact>
          <div className="cv-muted">{t('connections.totalTraffic')}</div>
          <div className="cv-stat-value" style={{ fontSize: 13 }}>
            ↑ {formatBytes(telemetry?.uploadTotal ?? 0, locale)} · ↓ {formatBytes(telemetry?.downloadTotal ?? 0, locale)}
          </div>
        </Card>
      </div>

      {telemetry && telemetry.history.length > 1 && (
        <Card compact>
          <div className="cv-muted" style={{ marginBottom: 4 }}>{t('connections.sparkline')}</div>
          <SpeedSparkline history={telemetry.history} label={t('connections.sparkline')} />
        </Card>
      )}

      <Card>
        <SectionHeader
          title={t('connections.title')}
          action={
            <>
              <Button size="sm" onClick={() => setPaused((p) => !p)}>
                {paused ? <Play size={13} aria-hidden /> : <Pause size={13} aria-hidden />}
                {t(paused ? 'connections.resume' : 'connections.pause')}
              </Button>
              {tab === 'active' ? (
                <Button size="sm" variant="danger" disabled={busy || activeCount === 0} onClick={() => void closeAll()}>
                  <XCircle size={13} aria-hidden />{t('connections.closeAll')}
                </Button>
              ) : (
                <Button size="sm" disabled={busy || closedCount === 0} onClick={() => void clearClosed()}>
                  <Trash2 size={13} aria-hidden />{t('connections.clearClosed')}
                </Button>
              )}
            </>
          }
        />

        <div className="cv-stack" style={{ gap: 'var(--cv-space-3)' }}>
          <div className="cv-row-between">
            <SegmentedControl
              value={tab}
              options={[
                { value: 'active', label: t('connections.activeTab', { count: activeCount }) },
                { value: 'closed', label: t('connections.closedTab', { count: closedCount }) }
              ]}
              onChange={setTab}
            />
            <div className="cv-row" style={{ flex: 1, minWidth: 200, justifyContent: 'flex-end' }}>
              <Input
                value={search}
                placeholder={t('connections.searchPlaceholder')}
                onChange={(event) => setSearch(event.currentTarget.value)}
                style={{ maxWidth: 260 }}
              />
              <Select
                value={sort}
                onChange={(event) => setSort(event.currentTarget.value as SortKey)}
                style={{ width: 'auto' }}
              >
                <option value="latest">{t('connections.sortLatest')}</option>
                <option value="traffic">{t('connections.sortTraffic')}</option>
                <option value="download">{t('connections.sortDownload')}</option>
                <option value="upload">{t('connections.sortUpload')}</option>
              </Select>
            </div>
          </div>

          {!list.length ? (
            <EmptyState title={t(tab === 'active' ? 'connections.emptyActive' : 'connections.emptyClosed')} />
          ) : (
            <div className="cv-stack" style={{ gap: 6 }}>
              {list.map((item) => (
                <div
                  key={`${item.id}-${item.closedAt ?? 'open'}`}
                  className="cv-list-row cv-list-row-clickable"
                  onClick={() => setSelected(item)}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="cv-mono" style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {connectionTitle(item)}
                    </div>
                    <div className="cv-row" style={{ marginTop: 4 }}>
                      <Badge>{item.metadata.network.toUpperCase()}</Badge>
                      {item.metadata.process && <Badge>{item.metadata.process}</Badge>}
                      <Badge tone="info">{item.chains.slice().reverse().join(' → ') || '-'}</Badge>
                      {item.rule && (
                        <span className="cv-muted">
                          {item.rule}{item.rulePayload ? `(${item.rulePayload})` : ''}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="cv-row" style={{ flexShrink: 0 }} onClick={(event) => event.stopPropagation()}>
                    <span className="cv-mono cv-muted">
                      ↑{formatBytes(item.upload, locale)} ↓{formatBytes(item.download, locale)}
                    </span>
                    {tab === 'active' && (
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void closeOne(item.id)}>
                        <XCircle size={14} aria-hidden />
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </Card>

      {selected && (
        <Modal
          open
          title={t('connections.detailTitle')}
          onClose={() => setSelected(null)}
          footer={
            <>
              {!selected.closedAt && (
                <Button variant="danger" disabled={busy} onClick={() => void closeOne(selected.id)}>
                  {t('connections.closeOne')}
                </Button>
              )}
              <Button onClick={() => setSelected(null)}>{t('app.close')}</Button>
            </>
          }
        >
          <div className="cv-stack" style={{ gap: 8 }}>
            <div className="cv-row-between"><span className="cv-muted">{t('connections.host')}</span><span className="cv-mono">{connectionTitle(selected)}</span></div>
            <div className="cv-row-between"><span className="cv-muted">{t('connections.network')}</span><span>{selected.metadata.network} / {selected.metadata.type}</span></div>
            <div className="cv-row-between"><span className="cv-muted">{t('connections.source')}</span><span className="cv-mono">{selected.metadata.sourceIP}:{selected.metadata.sourcePort}</span></div>
            <div className="cv-row-between"><span className="cv-muted">{t('connections.destination')}</span><span className="cv-mono">{selected.metadata.destinationIP || '-'}:{selected.metadata.destinationPort || '-'}</span></div>
            {selected.metadata.process && (
              <div className="cv-row-between"><span className="cv-muted">{t('connections.process')}</span><span className="cv-mono" style={{ overflowWrap: 'anywhere' }}>{selected.metadata.processPath || selected.metadata.process}</span></div>
            )}
            <div className="cv-row-between"><span className="cv-muted">{t('connections.chains')}</span><span className="cv-mono">{selected.chains.slice().reverse().join(' → ')}</span></div>
            <div className="cv-row-between"><span className="cv-muted">{t('connections.rule')}</span><span className="cv-mono">{selected.rule}{selected.rulePayload ? ` (${selected.rulePayload})` : ''}</span></div>
            <div className="cv-row-between"><span className="cv-muted">{t('connections.traffic')}</span><span className="cv-mono">↑ {formatBytes(selected.upload, locale)} / ↓ {formatBytes(selected.download, locale)}</span></div>
            <div className="cv-row-between"><span className="cv-muted">{t('connections.startTime')}</span><span>{new Date(selected.start).toLocaleString(locale)}</span></div>
            {selected.closedAt && (
              <div className="cv-row-between"><span className="cv-muted">{t('connections.closedTime')}</span><span>{new Date(selected.closedAt).toLocaleString(locale)}</span></div>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}
