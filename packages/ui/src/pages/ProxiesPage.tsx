import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Crosshair, Gauge, LoaderCircle } from 'lucide-react';
import type { ProxyNode } from '@clash-verge/shared';
import type { PageProps } from '../App.js';
import { Badge, Button, Card, EmptyState, Input, SectionHeader, Select, Switch } from '../components/primitives.js';
import { useI18n } from '../i18n/index.js';
import { TrafficUsage } from './HomePage.js';

const ellipsis = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 } as const;
const nodeKey = (group: string, node: string) => JSON.stringify([group, node]);

export function ProxiesPage({ api, bootstrap, busy, notify, refreshProxies }: PageProps) {
  const { t, locale } = useI18n();
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<'default' | 'latency' | 'name'>('default');
  const [availableOnly, setAvailableOnly] = useState(false);
  const [grid, setGrid] = useState(true);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [delays, setDelays] = useState<Record<string, number>>({});
  const [testing, setTesting] = useState<string>();
  const [testingNode, setTestingNode] = useState<string>();
  const [selecting, setSelecting] = useState<string>();
  const [updatingProvider, setUpdatingProvider] = useState<string>();
  const [target, setTarget] = useState<string>();
  const nodeElements = useRef(new Map<string, HTMLElement>());
  const payload = bootstrap.proxies;

  useEffect(() => {
    if (!target) return;
    const element = nodeElements.current.get(target);
    element?.scrollIntoView({ block: 'nearest' });
    element?.focus({ preventScroll: true });
    setTarget(undefined);
  }, [target]);

  if (!bootstrap.core.running) return <EmptyState title={t('proxies.stopped')} />;
  if (!payload) return <EmptyState title={t('proxies.empty')} />;

  const providerNodes = new Map<string, ProxyNode>();
  for (const provider of Object.values(payload.providers)) {
    for (const node of provider.proxies) providerNodes.set(node.name, node);
  }
  const nodeFor = (name: string) => payload.nodes[name] ?? providerNodes.get(name);
  function delayFor(group: string, name: string) {
    const node = nodeFor(name);
    return delays[nodeKey(group, name)] ?? node?.delay ?? node?.history?.at(-1)?.delay;
  }
  function setOpen(group: string, open: boolean) {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (open) next.delete(group);
      else next.add(group);
      return next;
    });
  }
  async function selectNode(group: string, name: string) {
    const key = nodeKey(group, name);
    if (selecting) return;
    setSelecting(key);
    try {
      await api.selectProxy(group, name);
      await refreshProxies();
    } catch (error) {
      notify('danger', t('app.error', { detail: error instanceof Error ? error.message : String(error) }));
    } finally {
      setSelecting(undefined);
    }
  }
  async function testGroup(group: string, nodes: string[]) {
    if (testing) return;
    setTesting(group);
    try {
      const result = await api.testProxyGroup(group);
      const values = Object.fromEntries(nodes.map((name) => [nodeKey(group, name), result.delays[name] ?? 0]));
      setDelays((previous) => ({ ...previous, ...values }));
    } catch (error) {
      notify('danger', t('app.error', { detail: error instanceof Error ? error.message : String(error) }));
    } finally {
      setTesting(undefined);
    }
  }
  async function testNode(group: string, name: string) {
    const key = nodeKey(group, name);
    if (testingNode === key) return;
    setTestingNode(key);
    try {
      const { delay } = await api.testProxyNode(name);
      setDelays((previous) => ({ ...previous, [key]: delay }));
    } catch (error) {
      setDelays((previous) => ({ ...previous, [key]: 0 }));
      notify('danger', t('app.error', { detail: error instanceof Error ? error.message : String(error) }));
    } finally {
      setTestingNode(undefined);
    }
  }
  async function refreshProvider(name: string) {
    if (updatingProvider) return;
    setUpdatingProvider(name);
    try {
      await api.updateProxyProvider(name);
      await refreshProxies();
    } catch (error) {
      notify('danger', t('app.error', { detail: error instanceof Error ? error.message : String(error) }));
    } finally {
      setUpdatingProvider(undefined);
    }
  }

  const query = search.trim().toLocaleLowerCase(locale);
  const groups = payload.groups.map((group) => {
    const groupMatches = group.name.toLocaleLowerCase(locale).includes(query);
    const nodes = group.all.filter((name) => {
      const delay = delayFor(group.name, name);
      const available = delay === undefined ? nodeFor(name)?.alive !== false : delay > 0;
      return (!availableOnly || available) && (groupMatches || name.toLocaleLowerCase(locale).includes(query));
    });
    if (sort === 'name') nodes.sort((a, b) => a.localeCompare(b, locale));
    if (sort === 'latency') {
      const rank = (name: string) => {
        const delay = delayFor(group.name, name);
        return delay && delay > 0 ? delay : Infinity;
      };
      nodes.sort((a, b) => rank(a) - rank(b));
    }
    return { group, nodes, visible: groupMatches || nodes.length > 0 };
  }).filter(({ visible }) => visible);
  const providers = Object.entries(payload.providers);
  return <div className="cv-stack">
    {!!payload.groups.length && <div className="cv-stack">
      <div className="cv-row">
        <Input aria-label={t('proxies.search')} placeholder={t('proxies.searchPlaceholder')} value={search}
          style={{ flex: '1 1 190px', minWidth: 0 }} onChange={(event) => setSearch(event.currentTarget.value)} />
        <Select aria-label={t('proxies.sort')} value={sort} style={{ width: 'auto', maxWidth: '100%' }}
          onChange={(event) => setSort(event.currentTarget.value as typeof sort)}>
          {(['default', 'latency', 'name'] as const).map((value) => <option key={value} value={value}>{t(`proxies.${value}`)}</option>)}
        </Select>
      </div>
      <div className="cv-row-between">
        <div className="cv-row">
          <div className="cv-row"><Switch ariaLabel={t('proxies.available')} checked={availableOnly} onChange={setAvailableOnly} />{t('proxies.available')}</div>
          <div className="cv-row"><Switch ariaLabel={t('proxies.grid')} checked={grid} onChange={setGrid} />{t('proxies.grid')}</div>
        </div>
        <div className="cv-row">
          <Button size="sm" onClick={() => setCollapsed(new Set())}>{t('proxies.expand')}</Button>
          <Button size="sm" onClick={() => setCollapsed(new Set(payload.groups.map(({ name }) => name)))}>{t('proxies.collapse')}</Button>
        </div>
      </div>
    </div>}
    {!groups.length && <EmptyState title={t(payload.groups.length ? 'proxies.noResults' : 'proxies.empty')} />}
    {groups.map(({ group, nodes }) => {
      const open = !collapsed.has(group.name);
      const selectable = new Set(['selector', 'urltest', 'fallback']).has(group.type.toLowerCase().replace(/[-_]/g, ''));
      return <Card key={group.name} style={{ minWidth: 0 }}>
        <div className="cv-row-between">
          <div className="cv-row" style={{ minWidth: 0, flex: '1 1 180px' }}>
            <Button variant="ghost" aria-expanded={open} title={group.name} style={{ minWidth: 0, maxWidth: '100%' }}
              onClick={() => setOpen(group.name, !open)}>
              {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
              <span style={ellipsis}>{group.name}</span>
            </Button>
            <Badge>{group.type}</Badge>
            {group.now && <span style={ellipsis} title={group.now}><Badge tone="info">{t('proxies.current', { name: group.now })}</Badge></span>}
          </div>
          <div className="cv-row">
            <Button size="sm" disabled={!group.now} onClick={() => {
              if (!group.all.includes(group.now)) {
                notify('info', t('proxies.noCurrent'));
                return;
              }
              setSearch('');
              setAvailableOnly(false);
              setOpen(group.name, true);
              setTarget(nodeKey(group.name, group.now));
            }}><Crosshair size={14} aria-hidden />{t('proxies.locate')}</Button>
            <Button size="sm" disabled={busy || !!testing} onClick={() => void testGroup(group.name, group.all)}>
              {testing === group.name ? <LoaderCircle size={14} aria-hidden>
                <animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="0.9s" repeatCount="indefinite" />
              </LoaderCircle> : <Gauge size={14} aria-hidden />}
              {t(testing === group.name ? 'proxies.testing' : 'proxies.testGroup')}
            </Button>
          </div>
        </div>
        {open && (nodes.length ? <div className="cv-grid-3" style={{
          marginTop: 'var(--cv-space-3)', gridTemplateColumns: grid ? 'repeat(auto-fill,minmax(min(100%,190px),1fr))' : 'minmax(0,1fr)'
        }}>
          {nodes.map((name) => {
            const key = nodeKey(group.name, name);
            const node = nodeFor(name);
            const delay = delayFor(group.name, name);
            const active = group.now === name;
            const tone = delay === undefined ? 'neutral' : delay <= 0 || delay > 600 ? 'danger' : delay < 200 ? 'success' : 'warning';
            const select = () => { if (selectable && !selecting && !active) void selectNode(group.name, name); };
            return <Card compact key={key} style={{
              minWidth: 0, cursor: selectable && !active && !selecting ? 'pointer' : undefined,
              borderColor: active ? 'var(--cv-border-info)' : undefined, background: active ? 'var(--cv-bg-info)' : 'var(--cv-bg)'
            }}>
              <div className="cv-stack" style={{ gap: 'var(--cv-space-2)' }} onClick={select}>
                {selectable ? <div tabIndex={-1} ref={(element) => {
                  if (element) nodeElements.current.set(key, element);
                  else nodeElements.current.delete(key);
                }} style={{ minWidth: 0 }}>
                  <Button variant="ghost" size="sm" title={name} aria-pressed={active} aria-disabled={!!selecting || active}
                    style={{ justifyContent: 'flex-start', padding: 0, minWidth: 0, maxWidth: '100%' }}>
                    <span style={ellipsis}>{name}</span>
                  </Button>
                </div> : <strong ref={(element) => {
                  if (element) nodeElements.current.set(key, element);
                  else nodeElements.current.delete(key);
                }} tabIndex={-1} style={ellipsis} title={name}>{name}</strong>}
                <div className="cv-row">
                  {node?.type && <Badge>{node.type}</Badge>}
                  {node?.udp && <Badge>{t('proxies.udp')}</Badge>}
                  <Button size="sm" variant="ghost" disabled={testingNode === key} style={{ padding: 0 }} aria-label={t('proxies.nodeTest', { name })}
                    onClick={(event) => { event.stopPropagation(); void testNode(group.name, name); }}>
                    <Badge tone={tone}>{delay === undefined ? t('proxies.untested') : delay <= 0 ? t('proxies.timeout') : t('proxies.delay', { delay })}</Badge>
                  </Button>
                </div>
              </div>
            </Card>;
          })}
        </div> : <div className="cv-muted">{t('proxies.noResults')}</div>)}
      </Card>;
    })}
    {!!providers.length && <section>
      <SectionHeader title={t('proxies.providers')} />
      <div className="cv-grid-2" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,260px),1fr))' }}>
        {providers.map(([name, provider]) => <Card key={name} style={{ minWidth: 0 }}>
          <div className="cv-stack">
            <strong style={ellipsis} title={name}>{name}</strong>
            <div className="cv-row"><Badge>{t('proxies.count', { count: provider.proxies.length })}</Badge><Badge>{provider.vehicleType}</Badge></div>
            {provider.updatedAt && <div className="cv-muted">{t('profiles.updated', { date: new Date(provider.updatedAt).toLocaleString(locale) })}</div>}
            {provider.subscriptionInfo && <TrafficUsage info={provider.subscriptionInfo} />}
            <div><Button size="sm" disabled={updatingProvider === name} onClick={() => void refreshProvider(name)}>{t('proxies.updateProvider')}</Button></div>
          </div>
        </Card>)}
      </div>
    </section>}
  </div>;
}
