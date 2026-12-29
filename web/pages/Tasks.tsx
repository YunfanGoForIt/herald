import { useEffect, useMemo, useState } from 'react';
import { Plus, Search } from 'lucide-react';
import { request } from '../api';
import { useApp, canCreateTask } from '../context';
import { ACTIVE, CATEGORY, NEEDS_OWNER, formatTime } from '../format';
import type { Task, TaskCategory as Kind } from '../types';
import { KINDS, readTaskView, taskAttention, taskSearch, type TaskFilter as Filter, type TaskView } from '../lib/task-view';
import { DecisionCard, QuestionCard, TaskList } from '../components/TaskRow';
import { Button, Card, Empty, ErrorNote, Loading, Tabs } from '../components/ui';
import { PageHeader } from './PageHeader';

const kindOf = (t: Task): Kind => (t.category as Kind) || 'task';

// Background kinds read best as a digest by day (the deployment's time zone) rather than one long list.
function ByDay({ tasks, showSpace }: { tasks: Task[]; showSpace: boolean }) {
  const days = new Map<string, Task[]>();
  for (const t of tasks) { const d = formatTime(t.created).slice(0, 5); days.set(d, [...(days.get(d) || []), t]); }
  return (
    <>
      {[...days].map(([d, list]) => (
        <div key={d} className="day-group">
          <div className="day-head">{d} · {list.length} 条</div>
          <TaskList tasks={list} showSpace={showSpace} />
        </div>
      ))}
    </>
  );
}

const MATCH: Record<Filter, (status: string) => boolean> = {
  all: () => true,
  active: s => ACTIVE.includes(s),
  owner: s => NEEDS_OWNER.includes(s),
  complete: s => s === 'complete',
  stopped: s => s === 'paused' || s === 'cancelled',
};

type Page = { tasks: Task[]; hasMore: boolean };

// Separate history reads from the live summary. Changing any filter remounts
// this view and discards its cursor, including any in-flight previous search.
function TaskHistory({ params, kind, space }: { params: string; kind: Kind; space: string }) {
  const { state } = useApp();
  const [cursors, setCursors] = useState(['']);
  const cursor = cursors[cursors.length - 1];
  const [loaded, setLoaded] = useState<{ cursor: string; page: Page }>();
  const page = loaded?.cursor === cursor ? loaded.page : undefined;
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    setError('');
    const timer = window.setTimeout(() => {
      request<Page>('/tasks?' + params + cursor)
        .then(data => { if (current) setLoaded({ cursor, page: data }); })
        .catch(e => { if (current) setError(e.message); });
    }, 200);
    return () => { current = false; window.clearTimeout(timer); };
  }, [params, cursor, revision, state.tasks]);
  const last = page?.tasks.at(-1);
  return (
    <>
      {error ? <ErrorNote>{error}</ErrorNote> : !page ? <Loading /> : !last ? (
        <Empty title="没有符合条件的任务">换个关键词、场景或类别试试。</Empty>
      ) : kind === 'task' || kind === 'notable' ? (
        <TaskList tasks={page.tasks} showSpace={!space} />
      ) : <ByDay tasks={page.tasks} showSpace={!space} />}
      <div className="button-row">
        {cursors.length > 1 && <Button small variant="secondary" onClick={() => setCursors(c => c.slice(0, -1))}>上一页</Button>}
        {last && page?.hasMore && (
          <Button small variant="secondary" onClick={() => setCursors(c => [
            ...c, '&' + new URLSearchParams({before: last.created, id: last.id}),
          ])}>下一页</Button>
        )}
        <Button small variant="ghost" onClick={() => setRevision(v => v + 1)}>刷新</Button>
      </div>
    </>
  );
}

export function Tasks() {
  const { state, spaces, newTask } = useApp();
  const [view, setView] = useState(() => readTaskView(window.location.hash));
  const { filter, kind, space, query, history } = view;
  useEffect(() => {
    const sync = () => setView(readTaskView(window.location.hash));
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);
  const update = (patch: Partial<TaskView>) => {
    const next = { ...view, ...patch };
    const base = window.location.hash.split('?')[0] || '#/tasks';
    window.history.replaceState(window.history.state, '', base + taskSearch(next));
    setView(next);
  };
  const q = query.trim();
  const archived = history || !!space || !!q;
  const params = new URLSearchParams({ space, q, kind, filter }).toString();

  const spaceTasks = useMemo(() => state.tasks.filter(t => !space || t.space_id === space), [state.tasks, space]);
  const inSpace = spaceTasks.filter(t => kindOf(t) === kind);
  const kindCount = (k: Kind) => spaceTasks.filter(t => kindOf(t) === k).length;
  const count = (f: Filter) => archived ? undefined : inSpace.filter(t => MATCH[f](t.status)).length;
  const shown = inSpace.filter(t => MATCH[filter](t.status));
  const { decisions, waiting, questions, count: pending } = taskAttention(state, space);

  return (
    <>
      <PageHeader
        title="任务"
        subtitle={archived ? '按创建时间倒序显示全部历史，每页 50 项。' : '显示近期和进行中的任务。选择场景或搜索标题，可以查看更早的记录。'}
        actions={canCreateTask(state, space || undefined) && <Button onClick={() => newTask(space || undefined)}><Plus size={15} />新建任务</Button>}
      />

      {pending > 0 && (
        <Card title="待我处理">
          <div className="attention">
            {questions.map(question => <QuestionCard key={question.id} question={question} />)}
            {decisions.map(t => <DecisionCard key={t.id} task={t} />)}
          </div>
        </Card>
      )}

      {waiting.length > 0 && (
        <Card title="等待所有者批准">
          <TaskList tasks={waiting} showSpace={!space} />
        </Card>
      )}

      <Card>
        <div className="toolbar">
          <Tabs value={kind} onChange={value => update({kind: value})} options={KINDS.map(k => ({ value: k, label: CATEGORY[k].label, count: !archived && (k === 'task' || k === 'notable') ? kindCount(k) : undefined }))} />
          {!archived && <Button small variant="secondary" onClick={() => update({history: true})}>全部历史</Button>}
          {taskSearch(view) && <Button small variant="secondary" onClick={() => update(readTaskView(''))}>清除筛选</Button>}
        </div>
        <p className="hint">{CATEGORY[kind].hint}{!archived && kind !== 'task' && kind !== 'notable' ? ` 共 ${kindCount(kind)} 条。` : ''}</p>
        <div className="toolbar">
          <Tabs
            value={filter}
            onChange={value => update({filter: value})}
            options={[
              { value: 'all', label: '全部' },
              { value: 'active', label: '进行中', count: count('active') },
              { value: 'owner', label: '待审批或受阻', count: count('owner') },
              { value: 'complete', label: '已完成' },
              { value: 'stopped', label: '暂停/取消' },
            ]}
          />
          <div className="toolbar-right">
            <select value={space} onChange={e => update({space: e.target.value})} aria-label="场景">
              <option value="">全部场景</option>
              {spaces.filter(s => s.kind !== 'shared').map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
            <label className="search">
              <Search size={15} />
              <input value={query} maxLength={150} onChange={e => update({query: e.target.value})} placeholder="搜索标题或任务号" aria-label="搜索标题或任务号" />
            </label>
          </div>
        </div>
        {archived ? (
          <TaskHistory key={JSON.stringify([params, state.actor, spaces.map(s => s.id)])} params={params} kind={kind} space={space} />
        ) : shown.length ? (
          kind === 'task' || kind === 'notable' ? <TaskList tasks={shown} showSpace={!space} /> : <ByDay tasks={shown} showSpace={!space} />
        ) : (
          <Empty title={state.tasks.length ? '没有符合条件的任务' : '还没有任务'}>
            {state.tasks.length ? '换个筛选条件试试。' : '写下一个明确的目标，选择所属场景即可开始。'}
          </Empty>
        )}
      </Card>
    </>
  );
}
