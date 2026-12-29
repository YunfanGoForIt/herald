// Intranet watch extension. When profile.network.intranetProxy and a GitLab host are set, probes the host through the
// proxy on a schedule; on failure optionally runs network.intranetRepair and notifies the owner on state transitions.
import {execFile} from 'node:child_process';
import {defineExtension, event, notifyOwner, profile} from '../../core/sdk.ts';

const FIRST_CHECK_MS = 180000;
const REPAIR_TIMEOUT_MS = 330000;

let down = false;
let lastCheck: string | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let active = false;

function probe(proxy: string, host: string): Promise<string> {
 const args = ['-sS', '-o', '/dev/null', '-m', '20', '-w', '%{http_code}', '-x', proxy, `https://${host}/`];
 return new Promise((done) => execFile('curl', args, (e, out) => {
  const code = String(out).trim();
  done(!e && /^[23]\d\d$/.test(code) ? '' : String(e?.message || code).slice(0, 120));
 }));
}

function repair(argv: string[]): Promise<string> {
 return new Promise((done) => execFile(argv[0], argv.slice(1), {timeout: REPAIR_TIMEOUT_MS}, (e, out, err) => {
  const said = String(out).trim().split('\n').pop() || '';
  done((said || String(e ? err || e.message : '').trim().split('\n').pop() || '').slice(0, 160));
 }));
}

export function watchIntranet() {
 if (active) return;
 const net = (profile as any).network || {};
 const proxy = net.intranetProxy;
 const host = String((profile as any).gitlab?.host || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
 if (!proxy || !host) return;
 active = true;
 const vpn = net.vpnName ? `${net.vpnName}（公司内网）` : '公司内网';
 const where = net.vpnContainer ? ` ${net.vpnContainer} 的 VPN ` : '内网 VPN / 代理';
 const every = Math.max(1, Number(net.intranetCheckMinutes) || 15) * 60000;

 async function check() {
  lastCheck = new Date().toISOString();
  let failure = await probe(proxy, host);
  let repaired = '';
  if (!active) return;
  if (failure && Array.isArray(net.intranetRepair) && net.intranetRepair.length) {
   repaired = await repair(net.intranetRepair.map(String));
   if (!active) return;
   failure = await probe(proxy, host);
   if (!failure) event('system', `${vpn}断开后已自动重连：${repaired}`);
  }
  if (failure && !down) {
   down = true;
   const tried = repaired ? `；自动重连没成功（${repaired}）` : '';
   event('error', `${vpn}不通：${failure}${tried}；请检查${where}是否已连接`);
   notifyOwner(`${vpn}连不上（${host}）${tried}，内网的 GitLab 等暂时用不了。请检查${where}，恢复后我会再说一声。`);
  }
  if (!failure && down) {
   down = false;
   event('system', `${vpn}已恢复`);
   notifyOwner(`${vpn}已恢复，${host} 可以访问了。`);
  }
 }

 const run = async () => {
  try { await check(); }
  catch (e: any) { event('error', `内网检查出错：${String(e?.message || e).slice(0, 120)}`); }
  if (active) timer = setTimeout(run, every).unref();
 };
 timer = setTimeout(run, FIRST_CHECK_MS).unref();
}

export function stopIntranetWatch() {
 active = false;
 if (timer) { clearTimeout(timer); timer = undefined; }
}

export default defineExtension({
 name: 'intranet',
 runtimeFacts: () => ({intranetDown: down, intranetLastCheck: lastCheck}),
 start: watchIntranet,
 stop: stopIntranetWatch,
});
