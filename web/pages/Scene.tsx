import { Fragment, useState, type ReactNode } from 'react';
import { ArrowRight, ChevronDown, ChevronRight, Plus } from 'lucide-react';
import { useApp, canCreateTask } from '../context';
import { PLATFORM, SPACE_KIND, isMainTask } from '../format';
import type { AppState, ConnectorId, Space } from '../types';
import { FileBrowser } from '../components/FileBrowser';
import { SpaceLanguage } from '../components/LanguagePicker';
import { TaskList } from '../components/TaskRow';
import { Badge, Button, Card, Empty } from '../components/ui';
import { GitLabConnector } from '../connectors/GitLabConnector';
import { FeishuLoginCard, PreferencesCard } from '../connectors/SettingsConnectors';
import { PageHeader } from './PageHeader';
import { extensionConnector } from '../extensions';
import { renderSlots } from '../components/ExtensionSlot';
import { createTranslator } from '../i18n';
import messages from '../locales/settings';

const tr = createTranslator(messages);

function renderConnector(state: AppState, space: Space, connector: ConnectorId): ReactNode {
  switch (connector) {
    case 'gitlab': return <GitLabConnector key={connector} space={space.id} />;
    default: {
      const ExtCard = extensionConnector(state, connector);
      return ExtCard ? <ExtCard key={connector} space={space.id} /> : null;
    }
  }
}

export function Scene({ id, embedded = false }: { id?: string; embedded?: boolean }) {
  const { state, spaces, navigate, newTask } = useApp();
  const space = spaces.find(s => s.id === id);
  const [filesOpen, setFilesOpen] = useState(false);
  if (!space) {
    return (
      <Card>
        <Empty title={tr('workspaceMissing')} action={<Button small onClick={() => navigate('overview')}>{tr('backOverview')}</Button>} />
      </Card>
    );
  }
  const ABOUT: Record<string, string> = {
    private: tr('privateInfo'),
    shared: tr('sharedInfo'),
    company: tr('companyInfo'),
    qq: tr('qqInfo'),
  };

  const tasks = state.tasks.filter(t => t.space_id === space.id && isMainTask(t));
  const docCount = (state.documents || []).filter(d => d.space_id === space.id).length;
  const isSupervisor = state.supervisor?.spaceId === space.id;
  const headerSlots = renderSlots(state, 'sceneHeader', { spaceId: space.id });
  const bodySlots = renderSlots(state, 'sceneBody', { spaceId: space.id });

  return (
    <Fragment key={space.id}>
      {embedded ? (
        <div className="page-head" style={{ marginTop: 4 }}>
          <div>
            <span className="badge-row">
              <Badge>{SPACE_KIND[space.kind] || space.kind}</Badge>
              {space.platform && <Badge tone="info">{PLATFORM[space.platform]}</Badge>}
              {isSupervisor && <Badge tone="info">{tr('ownerEntry')}</Badge>}
            </span>
            <h2 style={{ margin: '6px 0 0', fontSize: 18 }}>{space.name}</h2>
            {ABOUT[space.platform === 'qq' ? 'qq' : space.kind] && (
              <p className="muted small">{ABOUT[space.platform === 'qq' ? 'qq' : space.kind]}</p>
            )}
          </div>
          {canCreateTask(state, space.id) && (
            <div className="page-actions">
              <SpaceLanguage space={space} />
              <Button small onClick={() => newTask(space.id)}><Plus size={14} />{tr('newTask')}</Button>
            </div>
          )}
        </div>
      ) : (
        <PageHeader
          eyebrow={
            <span className="badge-row">
              <Badge>{SPACE_KIND[space.kind] || space.kind}</Badge>
              {space.platform && <Badge tone="info">{PLATFORM[space.platform]}</Badge>}
              {isSupervisor && <Badge tone="info">{tr('ownerEntry')}</Badge>}
            </span>
          }
          title={space.name}
          subtitle={ABOUT[space.platform === 'qq' ? 'qq' : space.kind]}
          actions={canCreateTask(state, space.id) && (
            <>
              <SpaceLanguage space={space} />
              <Button onClick={() => newTask(space.id)}><Plus size={15} />{tr('newTask')}</Button>
            </>
          )}
        />
      )}

      {headerSlots}

      {space.connectors.length > 0 && (
        <>
          <h2 className="group-title">{tr('connections')}</h2>
          <div className="connectors">
            {space.connectors.map(c => renderConnector(state, space, c))}
            {space.kind === 'private' && <><FeishuLoginCard /><PreferencesCard /></>}
          </div>
        </>
      )}

      {bodySlots}

      <h2 className="group-title">{tr('content')}</h2>
      <div className="columns">
        {space.kind !== 'shared' && (
          <Card
            title={tr('recentTasks')}
            actions={<button type="button" className="link" onClick={() => navigate(`tasks?space=${encodeURIComponent(space.id)}`)}>{tr('allTasks')}<ArrowRight size={14} /></button>}
          >
            {tasks.length ? <TaskList tasks={tasks} limit={8} showSpace={false} /> : <Empty title={tr('noRecentTasks')} />}
          </Card>
        )}
        <Card
          title={tr('knowledge')}
          actions={<button type="button" className="link" onClick={() => navigate('knowledge/' + space.id)}>{tr('openKnowledge')}<ArrowRight size={14} /></button>}
        >
          <p className="muted">
            {state.documents ? tr('documentCount', { count: docCount }) : ''}
            {space.kind === 'shared' ? tr('sharedDocs') : tr('privateDocs')}
          </p>
        </Card>
      </div>

      {space.kind !== 'shared' && (
        <Card>
          <button type="button" className="section-toggle" onClick={() => setFilesOpen(!filesOpen)} aria-expanded={filesOpen}>
            {filesOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
            {tr('workingFiles')}
          </button>
          {filesOpen && <FileBrowser space={space.id} />}
        </Card>
      )}
    </Fragment>
  );
}
