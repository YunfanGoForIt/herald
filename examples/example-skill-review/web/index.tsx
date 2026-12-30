import { useEffect, useState } from 'react';
import {request, Badge, Button, Card, Dialog, Empty, ErrorNote, Field, Loading,
 Note, formatTime, PageHeader, defineWebExtension} from '@herald/sdk/web';

const states = {
  pending: ['待审核', 'warn'],
  published: ['已发布', 'ok'],
  rejected: ['已退回', 'bad'],
  withdrawn: ['已撤回', 'muted'],
} as const;

type Skill = { id: string; revision: string; description: string };
type Target = { id: string; name: string; reviewers: { id: string; name: string }[] };
type Proposal = {
  id: string; skillId: string; spaceName: string; authorName: string; reviewerName: string;
  reviewerId: string; status: keyof typeof states; created: string; decided: string | null; note: string;
};
type Overview = { userId: string; skills: Skill[]; targets: Target[]; proposals: Proposal[] };
type Panel =
  | { kind: 'edit'; skill?: Skill & { content: string } }
  | { kind: 'submit'; skill: Skill & { content: string } }
  | { kind: 'review'; proposal: Proposal & { content: string } };

const base = '/team-skills';
const personal = (id: string) => base + '/personal/' + encodeURIComponent(id);
const proposal = (id: string) => base + '/proposals/' + encodeURIComponent(id);

export function TeamSkills() {
  const [data, setData] = useState<Overview>();
  const [panel, setPanel] = useState<Panel>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [space, setSpace] = useState('');
  const [note, setNote] = useState('');
  const target = data?.targets.find(s => s.id === space);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  async function load() {
    setData(await request<Overview>(base));
  }
  useEffect(() => { void run(load); }, []);

  function change(path: string, method: string, body: unknown) {
    void run(async () => {
      await request(path, method, body);
      setPanel(undefined);
      await load();
    });
  }

  function openSkill(id: string, kind: 'edit' | 'submit') {
    void run(async () => {
      const skill = await request<Skill & { content: string }>(personal(id));
      setSpace(data?.targets.find(s => s.reviewers.length)?.id || '');
      setPanel({ kind, skill });
    });
  }

  function openProposal(id: string) {
    void run(async () => {
      const snapshot = await request<Proposal & { content: string }>(proposal(id));
      setNote('');
      setPanel({ kind: 'review', proposal: snapshot });
    });
  }

  const p = panel?.kind === 'review' ? panel.proposal : undefined;
  const reviewing = p?.reviewerId === data?.userId;
  const inbox = data?.proposals.filter(item => item.status === 'pending' && item.reviewerId === data.userId).length;
  const close = () => { if (!busy) { setPanel(undefined); setError(''); } };

  return (
    <>
      <PageHeader title="个人与团队技能" subtitle="个人技能仅供自己的私密任务使用。审核通过后，提交的版本会在所选团队空间中共享。"
        actions={<>
          <Button small variant="secondary" disabled={busy} onClick={() => void run(load)}>刷新</Button>
          <Button small disabled={busy || !data} onClick={() => { setError(''); setPanel({ kind: 'edit' }); }}>新建技能</Button>
        </>} />
      {!panel && error && <ErrorNote>{error}</ErrorNote>}
      {!data && busy && <Loading />}
      {data && <>
        <Card title="我的技能" subtitle="编辑个人版本不会改变已提交或已发布的内容。">
          {!data.skills.length ? <Empty title="还没有个人技能">新建一个技能，写明适用场景和操作步骤。</Empty> :
            <div className="skill-grid">
              {data.skills.map(s => (
                <Card key={s.id}>
                  <div className="form">
                    <strong style={{ overflowWrap: 'anywhere' }}>{s.id}</strong>
                    <p className="muted small clamp-4">{s.description}</p>
                    <div className="button-row">
                      <Button small variant="secondary" disabled={busy} onClick={() => openSkill(s.id, 'edit')}>编辑</Button>
                      <Button small disabled={busy} onClick={() => openSkill(s.id, 'submit')}>提交审核</Button>
                    </div>
                  </div>
                </Card>
              ))}
            </div>}
        </Card>
        <Card title="团队提案" actions={inbox ? <Badge tone="warn">{inbox} 项待我审核</Badge> : null}>
          {!data.proposals.length ? <Empty title="暂无提案">你提交的提案和分配给你的审核会显示在这里。</Empty> :
            <div className="table-wrap">
              <table>
                <thead><tr><th>技能与空间</th><th>提交人</th><th>审核人</th><th>提交时间</th><th>状态</th><th /></tr></thead>
                <tbody>{data.proposals.map(item => {
                  const review = item.reviewerId === data.userId && item.status === 'pending';
                  return <tr key={item.id}>
                    <td><strong>{item.skillId}</strong><div className="muted small">{item.spaceName}</div></td>
                    <td>{item.authorName}</td><td>{item.reviewerName}</td><td>{formatTime(item.created)}</td>
                    <td><Badge tone={states[item.status][1]}>{states[item.status][0]}</Badge></td>
                    <td><Button small variant={review ? 'primary' : 'secondary'} disabled={busy}
                      onClick={() => openProposal(item.id)}>{review ? '审核' : '查看'}</Button></td>
                  </tr>;
                })}</tbody>
              </table>
            </div>}
        </Card>
      </>}
      {panel?.kind === 'edit' && <Dialog title={panel.skill ? '编辑个人技能' : '新建个人技能'} wide onClose={close}>
        <form className="form" onSubmit={e => {
          e.preventDefault();
          const form = new FormData(e.currentTarget);
          const id = panel.skill?.id ?? String(form.get('id'));
          const body = String(form.get('content'));
          const content = panel.skill ? body : `---\nname: ${id}\ndescription: ${String(form.get('description')).trim()}\n---\n\n${body}`;
          change(personal(id), 'PUT', { content, revision: panel.skill?.revision ?? null });
        }}>
          {!panel.skill && <>
            <Field label="技能标识" hint="最多 64 个小写字母、数字或连字符，以字母或数字开头。">
              <input name="id" required pattern="[a-z0-9][a-z0-9\-]{0,63}" maxLength={64} placeholder="weekly-report" autoFocus />
            </Field>
            <Field label="适用场景"><input name="description" required maxLength={550} placeholder="整理每周进度时使用" /></Field>
          </>}
          <Field label={panel.skill ? 'SKILL.md' : '操作说明（Markdown）'}
            hint={panel.skill ? '保留 name 和单行 description。整个文件最多 64 KiB。' : '保存时自动生成 SKILL.md 文件头，整个文件最多 64 KiB。'}>
            <textarea rows={14} name="content" required defaultValue={panel.skill?.content} spellCheck={false} />
          </Field>
          {error && <ErrorNote>{error}</ErrorNote>}
          <div className="button-row end">
            {panel.skill && <Button variant="danger" disabled={busy} onClick={() => {
              if (panel.skill && confirm('删除个人版本？已提交的提案及团队版本将保留。')) {
                change(personal(panel.skill.id), 'DELETE', { revision: panel.skill.revision });
              }
            }}>删除个人版本</Button>}
            <Button type="submit" busy={busy}>保存个人技能</Button>
          </div>
        </form>
      </Dialog>}
      {panel?.kind === 'submit' && <Dialog title={`提交审核 · ${panel.skill.id}`} wide onClose={close}>
        <form className="form" onSubmit={e => {
          e.preventDefault();
          const reviewerId = new FormData(e.currentTarget).get('reviewer');
          change(base + '/proposals', 'POST', { skillId: panel.skill.id, revision: panel.skill.revision, spaceId: space, reviewerId });
        }}>
          <Note>审核人将看到下方全文。请在提交前移除个人信息和密钥。</Note>
          {target ? <div className="form-grid">
            <Field label="目标空间"><select value={space} onChange={e => setSpace(e.target.value)}>
              {data?.targets.map(s => <option key={s.id} value={s.id} disabled={!s.reviewers.length}>{s.name}</option>)}
            </select></Field>
            <Field label="指定审核人"><select key={space} name="reviewer" required defaultValue="">
              <option disabled value="">请选择管理员</option>
              {target.reviewers.map(r => <option key={r.id} value={r.id}>{r.name} · {r.id}</option>)}
            </select></Field>
          </div> : <Note tone="warn">请联系管理员分配可写的团队空间，并确保有另一位管理员可以审核。</Note>}
          <Field label="送审版本"><textarea rows={12} readOnly value={panel.skill.content} /></Field>
          {error && <ErrorNote>{error}</ErrorNote>}
          <div className="button-row end"><Button type="submit" busy={busy} disabled={!target}>提交审核</Button></div>
        </form>
      </Dialog>}
      {p && <Dialog title={`${p.skillId} · ${states[p.status][0]}`} wide onClose={close}>
        <div className="form">
          <p>{p.authorName} 提交至「{p.spaceName}」，由 {p.reviewerName} 审核</p>
          <Field label={`送审版本 · ${formatTime(p.created)}`}><textarea rows={14} readOnly value={p.content} /></Field>
          {p.decided && <Note>{formatTime(p.decided)} · {states[p.status][0]} {p.note}</Note>}
          {error && <ErrorNote>{error}</ErrorNote>}
          {p.status === 'pending' && (reviewing ? <>
            <Field label="审核意见（可选）"><textarea rows={2} maxLength={500} value={note} onChange={e => setNote(e.target.value)} /></Field>
            <div className="button-row end">
              <Button variant="secondary" disabled={busy} onClick={() => change(proposal(p.id), 'POST', { action: 'reject', note })}>退回</Button>
              <Button busy={busy} onClick={() => {
                if (confirm(`确认将送审版本发布到「${p.spaceName}」？`)) change(proposal(p.id), 'POST', { action: 'publish', note });
              }}>通过并发布</Button>
            </div>
          </> : <div className="button-row end">
            <Button variant="secondary" busy={busy} onClick={() => change(proposal(p.id), 'POST', { action: 'withdraw' })}>撤回提案</Button>
          </div>)}
        </div>
      </Dialog>}
    </>
  );
}

export default defineWebExtension({
 pages: [{id:'team-skills', label:'技能库', component:TeamSkills,
  visible: state => !!state.extensions?.['example-skill-review']?.available}],
});
