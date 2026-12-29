// Provider routes own their upstream verification. Local sessions and identity bindings stay here.
import type {FastifyInstance, FastifyRequest} from 'fastify';
import {authenticated, startSession} from './api/auth.ts';
import {requireRole} from './auth/guard.ts';
import {authProviderEnabled, authProviders, registeredAuthProviders} from './extension-hooks.ts';
import {fail} from './extension-loader.ts';
import type {AuthProviderContext, ExternalIdentity} from './extension-types.ts';
import {mountIsolated} from './isolate.ts';
import {db, event, now} from './store.ts';

function requireBindingOwner(req: FastifyRequest) {
 if (req.method !== 'POST') throw fail('登录绑定需要 POST 请求', 405);
 if (!authenticated(req)) throw fail('请先登录', 401);
 requireRole(req, ['owner']);
}

function requireActiveUser(id: unknown): asserts id is string {
 if (typeof id !== 'string' || !id.trim() || !db.prepare("SELECT 1 FROM users WHERE id=? AND status='active'").get(id)) {
  throw fail('登录账号不存在或已停用', 403);
 }
}

function authContext(provider: string, enabled: () => boolean): AuthProviderContext {
 function key(identity: ExternalIdentity) {
  const {subject, tenant = ''} = identity || {};
  if (typeof subject !== 'string' || !subject.trim() || typeof tenant !== 'string') throw fail('登录身份无效');
  return [provider, tenant, subject] as const;
 }
 const lookup = 'SELECT user_id FROM user_identities WHERE provider=? AND tenant=? AND external_id=?';
 function verifyUser(userId: unknown): asserts userId is string {
  if (!enabled()) throw fail('登录方式已停用', 404);
  requireActiveUser(userId);
 }
 return {
  db, event, now, authenticated,
  startSession(reply, userId) {
   verifyUser(userId);
   startSession(reply, userId);
  },
  bindIdentity(req, identity, userId) {
   requireBindingOwner(req);
   requireActiveUser(userId);
   const params = key(identity);
   const existing = db.prepare(lookup).get(...params);
   if (existing?.user_id === userId) return;
   if (existing) throw fail('此登录身份已有绑定', 409);
   db.prepare('INSERT INTO user_identities(provider, tenant, external_id, user_id, created) VALUES(?,?,?,?,?)')
    .run(...params, userId, now());
   event('auth', `登录方式 ${provider} 已绑定账号`);
  },
  unbindIdentity(req, identity) {
   requireBindingOwner(req);
   const result = db.prepare('DELETE FROM user_identities WHERE provider=? AND tenant=? AND external_id=?').run(...key(identity));
   if (result.changes) event('auth', `登录方式 ${provider} 已解除绑定`);
  },
  startIdentitySession(reply, identity) {
   const params = key(identity);
   const userId = db.prepare(lookup).get(...params)?.user_id;
   if (typeof userId !== 'string') throw fail('登录身份未绑定', 403);
   verifyUser(userId);
   startSession(reply, userId, params);
  },
 };
}

export function mountAuthProviders(app: FastifyInstance) {
 for (const p of registeredAuthProviders()) {
  const enabled = () => authProviders().some(x => x.id === p.id && x.ext === p.ext && authProviderEnabled(x));
  mountIsolated(app, `auth-provider ${p.id}`, scope => {
   scope.addHook('onRequest', async (_req, reply) => {
    if (!enabled()) return reply.code(404).send({error: '登录方式已停用'});
   });
   return p.routes(scope, authContext(p.id, enabled));
  }, {prefix: `/api/auth/${p.id}`});
 }
}
