import { useEffect, useMemo, useRef, useState } from 'react';
import { Copy, Pause, Play, Trash2 } from 'lucide-react';
import type { LogEntry, LogLevel } from '@clashtool/shared';
import { startTelemetryPolling } from '../api.js';
import type { PageProps } from '../App.js';
import { Badge, Button, Card, EmptyState, Input, SectionHeader, Select } from '../components/primitives.js';
import { useI18n } from '../i18n/index.js';

const MAX_CLIENT_LOGS = 500;
const LEVELS: LogLevel[] = ['debug', 'info', 'warning', 'error'];

function levelTone(type: LogEntry['type']): 'neutral' | 'info' | 'warning' | 'danger' {
  switch (type) {
    case 'error': return 'danger';
    case 'warning': return 'warning';
    case 'info': return 'info';
    default: return 'neutral';
  }
}

export function LogsPage({ api, bootstrap, busy, notify, run }: PageProps) {
  const { t, locale } = useI18n();
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [level, setLevel] = useState<LogLevel>(bootstrap.settings.logLevel === 'silent' ? 'info' : bootstrap.settings.logLevel);
  const [search, setSearch] = useState('');
  const [paused, setPaused] = useState(false);
  const lastLogIdRef = useRef(0);
  const boxRef = useRef<HTMLDivElement | null>(null);

  const running = bootstrap.core.running;

  useEffect(() => {
    if (!running || paused || busy) return;
    return startTelemetryPolling(() => api.pollTelemetry({
      sinceLogId: lastLogIdRef.current || undefined,
      logLevel: level
    }), (res) => {
      lastLogIdRef.current = res.lastLogId;
      if (res.logs.length) setLogs(prev => [...prev, ...res.logs].slice(-MAX_CLIENT_LOGS));
    });
  }, [api, running, paused, level, busy]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return logs;
    return logs.filter((entry) => entry.payload.toLowerCase().includes(q) || entry.type.includes(q));
  }, [logs, search]);

  useEffect(() => {
    if (!paused && boxRef.current) {
      boxRef.current.scrollTop = boxRef.current.scrollHeight;
    }
  }, [filtered, paused]);

  if (!running) {
    return <EmptyState title={t('logs.title')} description={t('logs.stopped')} />;
  }

  async function clearLogs() {
    await run(async () => {
      await api.pollTelemetry({ clearLogs: true, logLevel: level });
      setLogs([]);
      lastLogIdRef.current = 0;
    }, false);
  }

  async function copyLogs() {
    const text = filtered.map((entry) =>
      `${new Date(entry.ts).toLocaleTimeString(locale)} [${entry.type.toUpperCase()}] ${entry.payload}`
    ).join('\n');
    const ok = await run(async () => {
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        const area = document.createElement('textarea');
        area.value = text;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.append(area);
        area.select();
        try {
          if (!document.execCommand('copy')) throw new Error(t('home.copyFailed'));
        } finally {
          area.remove();
        }
      }
    }, false);
    if (ok) notify('success', t('app.copied'));
  }

  return (
    <Card>
      <SectionHeader
        title={t('logs.title')}
        subtitle={t('logs.count', { count: filtered.length })}
        action={
          <>
            <Button size="sm" onClick={() => setPaused((p) => !p)}>
              {paused ? <Play size={13} aria-hidden /> : <Pause size={13} aria-hidden />}
              {t(paused ? 'logs.resume' : 'logs.pause')}
            </Button>
            <Button size="sm" disabled={!filtered.length} onClick={() => void copyLogs()}>
              <Copy size={13} aria-hidden />{t('app.copy')}
            </Button>
            <Button size="sm" disabled={busy || !logs.length} onClick={() => void clearLogs()}>
              <Trash2 size={13} aria-hidden />{t('logs.clear')}
            </Button>
          </>
        }
      />

      <div className="ct-stack" style={{ gap: 'var(--ct-space-3)' }}>
        <div className="ct-row">
          <Select
            aria-label={t('logs.level')}
            value={level}
            onChange={(event) => {
              const nextLevel = event.currentTarget.value as LogLevel;
              setLevel(nextLevel);
              setLogs([]);
              lastLogIdRef.current = 0;
            }}
            style={{ width: 'auto' }}
          >
            {LEVELS.map((lv) => (
              <option key={lv} value={lv}>{t(`settings.option.${lv}`)}</option>
            ))}
          </Select>
          <Input
            value={search}
            placeholder={t('logs.searchPlaceholder')}
            onChange={(event) => setSearch(event.currentTarget.value)}
            style={{ flex: 1, minWidth: 180 }}
          />
        </div>

        {!filtered.length ? (
          <EmptyState title={t('logs.empty')} />
        ) : (
          <div ref={boxRef} className="ct-log-box">
            {filtered.map((entry) => (
              <div key={entry.id} className="ct-log-line">
                <span className="ct-muted" style={{ flexShrink: 0 }}>
                  {new Date(entry.ts).toLocaleTimeString(locale)}
                </span>
                <Badge tone={levelTone(entry.type)}>{entry.type.toUpperCase()}</Badge>
                <span style={{ flex: 1, minWidth: 0 }}>{entry.payload}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </Card>
  );
}
