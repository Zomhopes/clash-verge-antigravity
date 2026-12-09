import { useState, type FormEvent, type KeyboardEvent } from 'react';
import { Code2, FileCode2, Play, Trash2 } from 'lucide-react';
import type { OverrideDryRunResult, OverrideItem, OverrideKind } from '@clash-verge/shared';
import type { PageProps } from '../App.js';
import {
  Badge, Button, Card, EmptyState, Input, Modal, NoticeBanner, SectionHeader, Select, Switch, Textarea
} from '../components/primitives.js';
import { useI18n } from '../i18n/index.js';

const MERGE_TEMPLATE = `prepend-rules:\n  - DOMAIN-SUFFIX,example.com,DIRECT\n`;
const SCRIPT_TEMPLATE = `function main(config, profileName) {\n  console.log('Applying override to:', profileName);\n  return config;\n}\n`;

interface EditorState {
  id?: string;
  name: string;
  kind: OverrideKind;
  scope: 'global' | 'profile';
  enabled: boolean;
  content: string;
}

export function OverridesPage({ api, bootstrap, busy, notify, run }: PageProps) {
  const { t, locale } = useI18n();
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [deleting, setDeleting] = useState<OverrideItem | null>(null);
  const [dryRunResult, setDryRunResult] = useState<OverrideDryRunResult | null>(null);
  const [dryRunning, setDryRunning] = useState(false);
  const [failure, setFailure] = useState('');

  const overrides = bootstrap.overrides;

  function boundProfileCount(id: string): number {
    return bootstrap.profiles.filter((p) => p.mergeOverrideId === id || p.scriptOverrideId === id).length;
  }

  function openNew(kind: OverrideKind) {
    setFailure('');
    setDryRunResult(null);
    setEditor({
      name: '',
      kind,
      scope: 'global',
      enabled: true,
      content: kind === 'merge' ? MERGE_TEMPLATE : SCRIPT_TEMPLATE
    });
  }

  async function openEdit(item: OverrideItem) {
    setFailure('');
    setDryRunResult(null);
    await run(async () => {
      const { content } = await api.readOverride(item.id);
      setEditor({
        id: item.id,
        name: item.name,
        kind: item.kind,
        scope: item.scope,
        enabled: item.enabled,
        content
      });
    }, false);
  }

  async function toggleEnabled(item: OverrideItem, enabled: boolean) {
    await run(async () => {
      const { content } = await api.readOverride(item.id);
      await api.saveOverride({
        id: item.id,
        name: item.name,
        kind: item.kind,
        scope: item.scope,
        enabled,
        content
      });
    });
  }

  async function handleDryRun(draft?: EditorState) {
    setDryRunning(true);
    setFailure('');
    try {
      const result = await api.dryRunOverride({
        profileId: bootstrap.activeProfileId ?? undefined,
        ...(draft ? {
          draft: {
            id: draft.id,
            name: draft.name || 'Draft',
            kind: draft.kind,
            scope: draft.scope,
            enabled: true,
            content: draft.content
          }
        } : {})
      });
      setDryRunResult(result);
    } catch (error) {
      setFailure(t('app.error', { detail: error instanceof Error ? error.message : String(error) }));
    } finally {
      setDryRunning(false);
    }
  }

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor) return;
    setFailure('');
    const ok = await run(async () => {
      try {
        await api.saveOverride({
          id: editor.id,
          name: editor.name.trim(),
          kind: editor.kind,
          scope: editor.scope,
          enabled: editor.enabled,
          content: editor.content
        });
      } catch (error) {
        setFailure(t('app.error', { detail: error instanceof Error ? error.message : String(error) }));
        throw error;
      }
    });
    if (ok) {
      setEditor(null);
      setDryRunResult(null);
      notify('success', t('app.saved'));
    }
  }

  async function handleDelete() {
    if (!deleting) return;
    const target = deleting;
    const ok = await run(() => api.deleteOverride(target.id));
    if (ok) {
      setDeleting(null);
      notify('success', t('app.saved'));
    }
  }

  function handleTabIndent(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Tab' || !editor) return;
    event.preventDefault();
    const target = event.currentTarget;
    const start = target.selectionStart;
    const end = target.selectionEnd;
    const nextValue = `${editor.content.slice(0, start)}  ${editor.content.slice(end)}`;
    setEditor({ ...editor, content: nextValue });
    requestAnimationFrame(() => {
      target.selectionStart = start + 2;
      target.selectionEnd = start + 2;
    });
  }

  return (
    <div className="cv-stack">
      <Card>
        <SectionHeader
          title={t('overrides.title')}
          subtitle={t('overrides.subtitle')}
          action={
            <>
              <Button variant="primary" disabled={busy} onClick={() => openNew('merge')}>
                <FileCode2 size={14} aria-hidden />{t('overrides.newMerge')}
              </Button>
              <Button disabled={busy} onClick={() => openNew('script')}>
                <Code2 size={14} aria-hidden />{t('overrides.newScript')}
              </Button>
            </>
          }
        />
        <div className="cv-muted">{t('overrides.pipelineHint')}</div>
      </Card>

      {!overrides.length ? (
        <EmptyState title={t('overrides.empty')} description={t('overrides.emptyDesc')} />
      ) : (
        <div className="cv-grid-2" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,280px),1fr))' }}>
          {overrides.map((item) => {
            const boundCount = boundProfileCount(item.id);
            return (
              <Card key={item.id} style={{ minWidth: 0 }}>
                <div className="cv-stack" style={{ gap: 'var(--cv-space-3)' }}>
                  <div className="cv-row-between" style={{ alignItems: 'flex-start' }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div className="cv-section-title" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={item.name}>
                        {item.name}
                      </div>
                      <div className="cv-row" style={{ marginTop: 6 }}>
                        <Badge tone={item.kind === 'merge' ? 'info' : 'warning'}>
                          {t(item.kind === 'merge' ? 'overrides.kindMerge' : 'overrides.kindScript')}
                        </Badge>
                        <Badge tone={item.scope === 'global' ? 'success' : 'neutral'}>
                          {t(item.scope === 'global' ? 'overrides.scopeGlobal' : 'overrides.scopeProfile')}
                        </Badge>
                        {item.scope === 'profile' && boundCount > 0 && (
                          <Badge>{t('overrides.boundCount', { count: boundCount })}</Badge>
                        )}
                      </div>
                    </div>
                    <Switch
                      ariaLabel={item.name}
                      checked={item.enabled}
                      disabled={busy}
                      onChange={(enabled) => void toggleEnabled(item, enabled)}
                    />
                  </div>
                  <div className="cv-muted">
                    {t('profiles.updated', { date: new Date(item.updatedAt).toLocaleString(locale) })}
                  </div>
                  <div className="cv-row">
                    <Button size="sm" disabled={busy} onClick={() => void openEdit(item)}>
                      {t('app.edit')}
                    </Button>
                    <Button size="sm" variant="danger" disabled={busy} onClick={() => setDeleting(item)}>
                      <Trash2 size={13} aria-hidden />{t('app.delete')}
                    </Button>
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      {editor && (
        <Modal
          open
          title={editor.id ? t('overrides.edit') : t(editor.kind === 'merge' ? 'overrides.newMerge' : 'overrides.newScript')}
          onClose={() => { if (!busy && !dryRunning) setEditor(null); }}
          footer={
            <>
              <Button disabled={busy || dryRunning} onClick={() => void handleDryRun(editor)}>
                <Play size={13} aria-hidden />{t(dryRunning ? 'overrides.dryRunning' : 'overrides.dryRun')}
              </Button>
              <Button disabled={busy || dryRunning} onClick={() => setEditor(null)}>{t('app.cancel')}</Button>
              <Button form="override-editor" type="submit" variant="primary" disabled={busy || dryRunning}>
                {t('app.save')}
              </Button>
            </>
          }
        >
          <form id="override-editor" className="cv-stack" onSubmit={(event) => void handleSave(event)}>
            {failure && <NoticeBanner tone="danger">{failure}</NoticeBanner>}
            <label>
              {t('overrides.name')}
              <Input
                required
                value={editor.name}
                onChange={(event) => setEditor({ ...editor, name: event.currentTarget.value })}
              />
            </label>
            <div className="cv-grid-2">
              <label>
                {t('overrides.kind')}
                <Select
                  value={editor.kind}
                  disabled={!!editor.id}
                  onChange={(event) => {
                    const kind = event.currentTarget.value as OverrideKind;
                    setEditor({
                      ...editor,
                      kind,
                      content: editor.content.trim() ? editor.content : (kind === 'merge' ? MERGE_TEMPLATE : SCRIPT_TEMPLATE)
                    });
                  }}
                >
                  <option value="merge">{t('overrides.kindMerge')}</option>
                  <option value="script">{t('overrides.kindScript')}</option>
                </Select>
              </label>
              <label>
                {t('overrides.scope')}
                <Select
                  value={editor.scope}
                  onChange={(event) => setEditor({ ...editor, scope: event.currentTarget.value as 'global' | 'profile' })}
                >
                  <option value="global">{t('overrides.scopeGlobal')}</option>
                  <option value="profile">{t('overrides.scopeProfile')}</option>
                </Select>
              </label>
            </div>
            <div className="cv-row-between">
              <span>{t('overrides.enabled')}</span>
              <Switch
                ariaLabel={t('overrides.enabled')}
                checked={editor.enabled}
                disabled={busy}
                onChange={(enabled) => setEditor({ ...editor, enabled })}
              />
            </div>
            <label>
              {t('overrides.content')}
              <Textarea
                rows={12}
                spellCheck={false}
                wrap="off"
                value={editor.content}
                onKeyDown={handleTabIndent}
                onChange={(event) => setEditor({ ...editor, content: event.currentTarget.value })}
              />
            </label>
            {dryRunResult && (
              <div className="cv-stack" style={{ gap: 'var(--cv-space-2)' }}>
                <NoticeBanner tone={dryRunResult.valid ? 'success' : 'danger'}>
                  {dryRunResult.valid
                    ? t('overrides.dryRunPass')
                    : t('overrides.dryRunFail', { error: dryRunResult.error || dryRunResult.validationOutput || '' })}
                </NoticeBanner>
                {dryRunResult.consoleLogs.length > 0 && (
                  <div>
                    <div className="cv-muted" style={{ marginBottom: 4 }}>{t('overrides.consoleLogs')}</div>
                    <pre className="cv-code-preview">{dryRunResult.consoleLogs.join('\n')}</pre>
                  </div>
                )}
                {dryRunResult.mergedYaml && (
                  <div>
                    <div className="cv-muted" style={{ marginBottom: 4 }}>{t('overrides.synthesizedYaml')}</div>
                    <pre className="cv-code-preview">{dryRunResult.mergedYaml}</pre>
                  </div>
                )}
              </div>
            )}
          </form>
        </Modal>
      )}

      {deleting && (
        <Modal
          open
          title={t('app.delete')}
          onClose={() => { if (!busy) setDeleting(null); }}
          footer={
            <>
              <Button disabled={busy} onClick={() => setDeleting(null)}>{t('app.cancel')}</Button>
              <Button variant="danger" disabled={busy} onClick={() => void handleDelete()}>{t('app.delete')}</Button>
            </>
          }
        >
          <div style={{ overflowWrap: 'anywhere' }}>
            {t('overrides.confirmDelete', { name: deleting.name })}
          </div>
        </Modal>
      )}
    </div>
  );
}
