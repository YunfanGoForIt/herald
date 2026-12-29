import { ArrowRight, CheckCircle2, Compass, Plus } from 'lucide-react';
import { useApp, canCreateTask } from '../context';
import { ACTIVE, PLATFORM, SPACE_KIND, isMainTask, relativeTime, tokens } from '../format';
import { connectorHealth, connectorLabel } from '../scenes';
import { DecisionCard, QuestionCard, TaskList } from '../components/TaskRow';
import { Badge, Button, Card, Empty, Stat } from '../components/ui';
import { PageHeader } from './PageHeader';
import { taskAttention } from '../lib/task-view';
import { brand } from '../brand';
import { extensionOnboardingSteps, extensionSlots } from '../extensions';

export function Overview() {
  const { state, spaces, connections, navigate, newTask, spaceName } = useApp();
  const running = state.tasks.filter(t => t.status === 'running');
  const queued = state.tasks.filter(t => t.status === 'queued');
  const { decisions, questions, waiting, count } = taskAttention(state);

  const problems = spaces.flatMap(s =>
    s.connectors
      .map(c => ({ space: s, connector: c, health: connectorHealth(c, connections[s.id]?.[c]) }))
      .filter(x => x.health.tone === 'bad' || x.health.tone === 'warn'),
  );
  const attention = count + problems.length;

  const main = state.tasks.filter(isMainTask);
  const active = main.filter(t => ACTIVE.includes(t.status));
  const recent = [...active, ...main.filter(t => !ACTIVE.includes(t.status))].slice(0, 6);
  const day = state.usageSummary?.day || state.claudeTokens?.day;
  const multiHarness = (state.harnesses?.length || 0) > 1;
  const usageLabel = multiHarness ? '近 24 小时用量' : '主执行器近 24 小时';

  const allSteps = extensionOnboardingSteps(state);
  const pendingSteps = allSteps.filter(step => !step.done?.(state));
  const doneCount = allSteps.length - pendingSteps.length;
  const overviewSlots = extensionSlots(state, 'overview');

  return (
    <>
      <PageHeader
        title="总览"
        subtitle={running.length ? `${running.length} 项任务正在执行` : '当前没有执行中的任务'}
        actions={canCreateTask(state) && <Button onClick={() => newTask()}><Plus size={15} />新建任务</Button>}
      />

      {pendingSteps.length > 0 && (
        <section className="onboarding-bar" aria-label="入门配置清单">
          <div className="onboarding-head">
            <div className="onboarding-title">
              <Compass size={16} />
              <span>入门配置清单</span>
              <Badge tone="info">{doneCount}/{allSteps.length}</Badge>
            </div>
            <span className="muted small">还有 {pendingSteps.length} 项待完成</span>
          </div>
          <div className="onboarding-progress">
            <div
              className="onboarding-progress-fill"
              style={{ width: `${allSteps.length ? Math.round((doneCount / allSteps.length) * 100) : 0}%` }}
            />
          </div>
          <div className="onboarding-list">
            {pendingSteps.map(step => (
              <div className="onboarding-item" key={step.id}>
                <div className="onboarding-item-main">
                  <strong>{step.title}</strong>
                  {step.description && <span className="muted small">{step.description}</span>}
                </div>
                {step.actionPath && (
                  <button type="button" className="link" onClick={() => navigate(step.actionPath!)}>
                    {step.actionLabel || '前往配置'}<ArrowRight size={14} />
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {overviewSlots.map((Slot, i) => <Slot key={i} />)}

      <div className="stats">
        <Stat label="执行中" value={running.length} foot={`${queued.length} 项排队`} onClick={() => navigate('tasks')} />
        <Stat
          label="待我处理"
          value={count}
          foot={waiting.length ? `${waiting.length} 项等待所有者批准` : '提问、审批和恢复任务'}
          tone={count ? 'warn' : undefined}
        />
        {state.collab && <Stat
          label="巡检中的群"
          value={state.collab?.chats ?? 0}
          foot={`${state.collab?.pending || 0} 条呼叫未接单`}
          onClick={() => navigate('collab')}
        />}
        {day && <Stat
          label={usageLabel}
          value={tokens(day?.total)}
          foot={`${day?.runs || 0} 轮 · 折合 $${day?.apiEquivalentUsd ?? 0}`}
          onClick={() => navigate('usage')}
        />}
      </div>

      {(attention > 0 || !waiting.length) && <Card title={attention ? '待我处理' : '当前状态'}>
        {attention === 0 ? (
          <div className="all-clear"><CheckCircle2 size={18} />目前没有需要你处理的事项。</div>
        ) : (
          <div className="attention">
            {questions.map(q => <QuestionCard key={q.id} question={q} />)}
            {decisions.map(t => <DecisionCard key={t.id} task={t} />)}
            {problems.map(p => (
              <div className="attention-item" key={p.space.id + p.connector}>
                <div className="attention-head">
                  <Badge tone={p.health.tone}>{p.health.label}</Badge>
                  <button type="button" className="link" onClick={() => navigate('scene/' + p.space.id)}>
                    {p.space.name} · {connectorLabel(p.connector, connections[p.space.id]?.[p.connector])}
                  </button>
                </div>
                {connections[p.space.id]?.[p.connector]?.detail && (
                  <p className="muted">{connections[p.space.id]?.[p.connector]?.detail}</p>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>}

      {waiting.length > 0 && (
        <Card title="等待所有者批准">
          <TaskList tasks={waiting} />
        </Card>
      )}

      <div className="columns">
        <Card
          title="近期任务"
          actions={<button type="button" className="link" onClick={() => navigate('tasks')}>全部任务<ArrowRight size={14} /></button>}
        >
          {recent.length ? (
            <TaskList tasks={recent} />
          ) : (
            <Empty title="还没有任务" action={canCreateTask(state) && <Button small onClick={() => newTask()}>新建任务</Button>}>
              可以在这里提交，也可以在对话或群聊里直接找 {brand.agent}。
            </Empty>
          )}
        </Card>
        <Card title="运行记录" subtitle="实时更新">
          {state.events.length ? (
            <ol className="events">
              {state.events.slice(0, 10).map(e => (
                <li key={e.id}>
                  <span className={`event-kind kind-${e.kind}`} />
                  <div>
                    <p>{e.message}</p>
                    <small className="muted">{relativeTime(e.created)}{e.space_id ? ` · ${spaceName(e.space_id)}` : ''}</small>
                  </div>
                </li>
              ))}
            </ol>
          ) : (
            <Empty title="暂无记录" />
          )}
        </Card>
      </div>

      <Card title="空间">
        <div className="scene-grid">
          {spaces.map(s => (
            <button type="button" className="scene-tile" key={s.id} onClick={() => navigate('scene/' + s.id)}>
              <div className="scene-tile-head">
                <strong>{s.name}</strong>
                <small className="muted">{s.platform ? PLATFORM[s.platform] : SPACE_KIND[s.kind]}</small>
              </div>
              <div className="badge-row">
                {s.connectors.length === 0 && <span className="muted small">仅知识，无连接</span>}
                {s.connectors.map(c => {
                  const h = connectorHealth(c, connections[s.id]?.[c]);
                  return <Badge key={c} tone={h.tone} dot>{connectorLabel(c, connections[s.id]?.[c])}</Badge>;
                })}
              </div>
            </button>
          ))}
        </div>
      </Card>
    </>
  );
}
