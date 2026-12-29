import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../api';
import { canWrite, useApp } from '../context';
import {
  CHECKPOINT_KIND, OUTBOX_KIND, OUTBOX_STATUS, formatTime, parseJson, taskStatus, tokens,
} from '../format';
import { useAsync } from '../hooks';
import type { Task } from '../types';
import { FileBrowser } from './FileBrowser';
import { Section } from './Section';
import { loadedExtensions } from '../extensions';
import { originLabel, QuestionCard, taskPermissions } from './TaskRow';
import { Badge, Button, Dialog, ErrorNote, Facts, Loading, useBusy } from './ui';

function TaskNumber({ id }: { id: string }) {
  const [label, setLabel] = useState('复制任务号');
  return (
    <span className="row wrap">
      <code>{id}</code>
      <button className="link" type="button" onClick={async () => {
        try {
          await navigator.clipboard.writeText(id);
          setLabel('已复制');
        } catch { setLabel('请选中任务号手动复制'); }
      }}>{label}</button>
    </span>
  );
}

/** Right-hand drawer with everything about one task. Heavy parts load only when expanded. */
export function TaskDetail({ taskId, onClose }: { taskId: string; onClose: () => void }) {
  const { state, spaceName } = useApp();
  const answers = useRef<HTMLDivElement>(null);
  const listed = state.tasks.find(t => t.id === taskId);
  // Full record (with the original prompt); also covers tasks older than the state list.
  const pending = state.questions.filter(q => q.task_id === taskId).map(q => q.id).join(',');
  const full = useAsync(() => api.task(taskId), [taskId, listed?.updated, pending]);
  const task = full.data;
  if (full.error || task?.id !== taskId) {
    return (
      <Dialog title="任务" onClose={onClose} side>
        {full.loading ? <Loading /> : (
          <>
            <ErrorNote>{full.error || '找不到这项任务。'}</ErrorNote>
            <Button small onClick={full.reload}>重试</Button>
          </>
        )}
      </Dialog>
    );
  }
  const status = taskStatus(task.status);
  const usage = parseJson<any>(task.usage, null);
  const taint = parseJson<string[]>(task.taint, []);
  const facts: [string, ReactNode][] = [
    ['任务号', <TaskNumber id={task.id} />],
    ['场景', spaceName(task.space_id)],
    ['来源', originLabel(task)],
    ['方式', task.mode === 'qa' ? '只读问答' : task.mode === 'work' ? '授权工作' : task.mode],
    ['创建', formatTime(task.created)],
    ['更新', formatTime(task.updated)],
  ];
  if (task.next_wake) facts.push(['下次唤醒', formatTime(task.next_wake)]);
  if (task.executor) facts.push(['执行器', task.executor]);
  if (usage?.contextTokens) facts.push(['上下文', `${tokens(usage.contextTokens)} · ${usage.turns || '—'} 轮`]);
  if (taint.length) {
    facts.push(['读取资料', taint.map(x => (x === 'owner-im' ? '本人私聊' : spaceName(x))).join('、')]);
  }

  return (
    <Dialog title={task.title} onClose={onClose} side
      hasDraft={() => Array.from(answers.current?.querySelectorAll('textarea') || []).some(el => el.value.trim())}>
      <div className="detail-status">
        <Badge tone={status.tone} dot>{status.label}</Badge>
        <TaskActions task={task} onDone={full.reload} />
      </div>
      <Facts items={facts} />
      {(!state.actor || state.actor.role === 'owner') && canWrite(state, task.space_id) &&
        task.questions?.some(q => q.answer === null) && (
          <div className="attention" ref={answers}>
            {task.questions.filter(q => q.answer === null).map(q => (
              <QuestionCard key={q.id} question={q} inDetail onAnswered={full.reload} />
            ))}
          </div>
        )}
      {task.error && <ErrorNote>{task.error}</ErrorNote>}
      <h3 className="section-title">结果</h3>
      <pre className="result">
        {task.result || (task.status === 'complete' ? '本轮静默结束，没有需要发送的内容。' : '任务推进后在这里显示结果。')}
      </pre>
      {full.data?.prompt && (
        <Section title="任务要求">
          <pre className="result">{full.data.prompt}</pre>
        </Section>
      )}
      {(!state.actor || state.actor.role === 'owner') && (
        <Section title="执行记录">
          <Timeline task={task} />
        </Section>
      )}
      {loadedExtensions(state).map(([name, web]) => web.task ? <web.task key={name} taskId={task.id} /> : null)}
      <Section title="场景文件">
        <FileBrowser space={task.space_id} />
      </Section>
    </Dialog>
  );
}

// onDone reloads the full record: a task older than the state list would otherwise keep showing its old status.
function TaskActions({ task, onDone }: { task: Task; onDone: () => void }) {
  const { run, state } = useApp();
  const [busy, wrap] = useBusy();
  const { manage, approve, resume } = taskPermissions(state.actor, task);
  if (!manage) return null;
  const act = (action: 'pause' | 'cancel' | 'approve' | 'resume', msg: string) => {
    if (action === 'cancel' && !window.confirm('取消这项任务？取消后不能继续。')) return;
    void wrap(async () => { await run(() => api.taskAction(task.id, action), msg); onDone(); });
  };
  return (
    <div className="button-row">
      {approve && <Button small busy={busy} onClick={() => act('approve', '已批准')}>批准执行</Button>}
      {resume && <Button small busy={busy} onClick={() => act('resume', '任务已继续')}>继续</Button>}
      {['queued', 'scheduled', 'running'].includes(task.status) && (
        <Button small variant="secondary" busy={busy} onClick={() => act('pause', '任务已暂停')}>暂停</Button>
      )}
      {!['complete', 'cancelled'].includes(task.status) && (
        <Button small variant="ghost" busy={busy} onClick={() => act('cancel', '任务已取消')}>取消</Button>
      )}
    </div>
  );
}


function Timeline({ task }: { task: Task }) {
  // Reloads when the task changes status or is updated.
  const { data, error, loading, reload } = useAsync(() => api.taskTimeline(task.id), [task.id, task.status, task.updated]);
  // Steps are recorded without touching the task row, so a running task's timeline is refreshed on a timer.
  useEffect(() => {
    if (task.status !== 'running') return;
    const t = window.setInterval(reload, 5000);
    return () => window.clearInterval(t);
  }, [task.status, task.id, reload]);
  if (error) return <><ErrorNote>{error}</ErrorNote><Button small onClick={reload}>重试</Button></>;
  if (!data) return loading ? <Loading /> : null;
  return (
    <>
      {data.outbox.length > 0 && (
        <>
          <h4>发出的消息</h4>
          <ol className="timeline">
            {data.outbox.map(o => (
              <li key={o.id}>
                <p className="pre-wrap">{o.body}</p>
                <small className="muted">
                  {OUTBOX_KIND[o.kind] || o.kind} · {OUTBOX_STATUS[o.status] || o.status}
                  {o.error ? ` · ${o.error}` : ''} · {formatTime(o.sent || o.created)}
                </small>
              </li>
            ))}
          </ol>
        </>
      )}
      {data.operations.length > 0 && (
        <>
          <h4>外部操作</h4>
          <ol className="timeline">
            {data.operations.map(o => (
              <li key={o.id}>
                <p>{o.tool}</p>
                <small className="muted">{o.status} · {formatTime(o.created)}</small>
              </li>
            ))}
          </ol>
        </>
      )}
      <h4>步骤（最新在前）</h4>
      {data.checkpoints.length ? (
        <ol className="timeline">
          {data.checkpoints.map(c => (
            <li key={c.id}>
              <p className="mono clamp-6">{c.text}</p>
              <small className="muted">{CHECKPOINT_KIND[c.kind] || c.kind} · {c.executor} · {formatTime(c.created)}</small>
            </li>
          ))}
        </ol>
      ) : (
        <p className="muted small">还没有执行步骤。</p>
      )}
    </>
  );
}

