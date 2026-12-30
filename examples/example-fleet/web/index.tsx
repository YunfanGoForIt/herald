import {useState} from 'react';
import {Badge, Button, Card, Dialog, Empty, ErrorNote, Field, Loading, Note, Stat, defineWebExtension,
 formatTime, request, useAsync, useBusy} from '@herald/sdk/web';

const labels = {unconfirmed: '未确认送达', pending: '待决定', accepted: '已接受', declined: '已拒绝'};
type Proposal = {id: string; title: string; status: keyof typeof labels; expires: number};
type Peer = {
 peer: string; origin: string; allowed: boolean; mode: string | null; checked: number | null;
 online: boolean; incoming: Proposal[]; outgoing: Proposal[];
};
type View = {key: string; mode: string; origins: string[]; peers: Peer[]};
const endpoint = '/example-fleet';
const time = (ms: number) => formatTime(new Date(ms).toISOString());
const modeName = (mode: string) => mode === 'team' ? '团队' : '个人';

function Fleet() {
 const {data, error, reload} = useAsync(() => request<View>(endpoint), []);
 const [busy, run] = useBusy();
 const [failure, setFailure] = useState('');
 const [draft, setDraft] = useState<{peer: Peer; id: string; title: string} | null>(null);
 const [reviewed, setReviewed] = useState(false);
 const [key, setKey] = useState('');
 const act = (action: object) => run(async () => {
  setFailure('');
  try { await request(endpoint, 'POST', action); }
  catch (e) { setFailure(e instanceof Error ? e.message : '请求失败'); }
  finally { reload(); }
 });
 if (error) return <ErrorNote>{error}</ErrorNote>;
 if (!data) return <Loading/>;
 const peers = data.peers;
 const active = peers.filter(p => p.allowed);
 const available = data.origins.filter(o => !peers.some(p => p.origin === o));
 const start = (peer: Peer, item?: Proposal) => {
  setDraft({peer, id: item?.id ?? crypto.randomUUID(), title: item?.title ?? ''});
  setReviewed(false);
 };
 function row(p: Peer, item: Proposal, incoming: boolean) {
  const decide = (status: string) => act({op: 'decide', peer: p.peer, id: item.id, status});
  return <div className="row wrap" key={item.id}>
   <div className="row-main">
    <strong style={{overflowWrap: 'anywhere'}}>{item.title}</strong>
    <div className="small muted">{incoming ? '收到' : '发出'} · {time(item.expires)} 到期</div>
   </div>
   <Badge tone={item.status === 'accepted' ? 'ok' : item.status === 'declined' ? 'muted' : 'warn'}>{labels[item.status]}</Badge>
   {p.allowed && incoming && item.status === 'pending' && <>
    <Button small disabled={busy} onClick={() => decide('accepted')}>接受</Button>
    <Button small variant="secondary" disabled={busy} onClick={() => decide('declined')}>拒绝</Button>
   </>}
   {p.allowed && !incoming && item.status === 'unconfirmed' &&
    <Button small variant="secondary" disabled={busy} onClick={() => start(p, item)}>重试</Button>}
  </div>;
 }
 return <>
  <div className="stats">
   <Stat label="已授权实例" value={active.length}/>
   <Stat label="上次检查可达" value={active.filter(p => p.online).length}/>
   <Stat label="待我决定" value={active.flatMap(p => p.incoming).filter(i => i.status === 'pending').length}/>
  </div>
  <Card title="实例协作" subtitle="双方管理员只交换公开标题和决定，24 小时后自动清除。接受提案不会创建任务。"
   actions={<div className="button-row">
    <Button variant="secondary" disabled={busy} onClick={reload}>刷新本地</Button>
    <Button busy={busy} disabled={!active.length} onClick={() => act({op: 'sync'})}>检查连接与回执</Button>
   </div>}>
   {failure && <ErrorNote>{failure}</ErrorNote>}
   {!peers.length && <Empty title="尚未连接其他实例">双方管理员分别核对并授权对方的公钥后，即可检查连接。</Empty>}
   {peers.map(p => <section className="form" key={p.peer} style={{marginBlock: 18}}>
    <div className="row wrap">
     <strong style={{overflowWrap: 'anywhere'}}>{p.origin}</strong>
     {p.mode && <Badge>{modeName(p.mode)}</Badge>}
     <Badge dot tone={!p.allowed ? 'muted' : p.online ? 'ok' : 'warn'}>
      {!p.allowed ? '地址已禁用' : !p.checked ? '未检查' : (p.online ? '可达 · ' : '连接失败 · ') + time(p.checked)}
     </Badge>
     <Button small disabled={!p.allowed || busy} onClick={() => start(p)}>发起提案</Button>
     <Button small variant="ghost" disabled={busy} onClick={() => {
      if (window.confirm('撤销对 ' + p.origin + ' 的授权并清除本地提案记录？对方已收到的标题会保留至到期。')) {
       void act({op: 'revoke', peer: p.peer});
      }
     }}>撤销授权</Button>
    </div>
    <code className="small muted" style={{overflowWrap: 'anywhere'}}>{p.peer}</code>
    <div className="rows">{p.incoming.map(i => row(p, i, true))}</div>
    <div className="rows">{p.outgoing.map(i => row(p, i, false))}</div>
   </section>)}
  </Card>
  <Card title={'本机公钥 · ' + modeName(data.mode)} subtitle="通过可信渠道与对方核对完整公钥。授权后可互查实例模式、分享标题并查询回执。">
   <p><code style={{overflowWrap: 'anywhere'}}>{data.key}</code></p>
   {!data.origins.length && <Note>请先在服务端 HERALD_FLEET_ORIGINS 中配置允许连接的 HTTPS 地址。</Note>}
   {!!available.length && <form className="form" onSubmit={e => {
    e.preventDefault();
    const origin = new FormData(e.currentTarget).get('origin');
    void act({op: 'grant', origin, peer: key.trim()});
    setKey('');
   }}>
    <div className="form-grid">
     <Field label="对方地址"><select name="origin">{available.map(o => <option key={o}>{o}</option>)}</select></Field>
     <Field label="对方公钥"><input required value={key} onChange={e => setKey(e.target.value)} autoComplete="off" spellCheck={false}/></Field>
    </div>
    <div><Button type="submit" disabled={busy || key.trim().length !== 43}>已核对公钥，授权连接</Button></div>
   </form>}
  </Card>
  {draft && <Dialog title="分享公开提案" onClose={() => setDraft(null)} hasDraft={() => !!draft.title}>
   <form className="form" onSubmit={e => {
    e.preventDefault();
    void act({op: 'send', peer: draft.peer.peer, id: draft.id, title: draft.title.trim(), reviewed});
    setDraft(null);
   }}>
    <Field label="发送给"><strong>{draft.peer.origin}</strong></Field>
    <Field label="公开标题" hint="仅此标题会发给对方管理员。请勿填入个人信息、凭据或内部内容。">
     <input required maxLength={100} value={draft.title} readOnly={draft.peer.outgoing.some(i => i.id === draft.id)}
      onChange={e => { setDraft({...draft, title: e.target.value}); setReviewed(false); }}/>
    </Field>
    <label className="checkbox"><input type="checkbox" checked={reviewed} onChange={e => setReviewed(e.target.checked)}/>已审核，确认标题可公开</label>
    <div><Button type="submit" disabled={!reviewed || !draft.title.trim() || busy}>发送标题</Button></div>
   </form>
  </Dialog>}
 </>;
}

export default defineWebExtension({pages: [{id: 'fleet', label: '实例协作', component: Fleet, order: 55}]});
