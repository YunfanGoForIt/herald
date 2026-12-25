// Dashboard routes for a scene's workspace files, plus expiring download links for oversized chat attachments.
// Paths never leave their base directory.
import {randomBytes} from 'node:crypto';
import {realpathSync, statSync, readdirSync, createReadStream, existsSync} from 'node:fs';
import {join, resolve, basename} from 'node:path';
import {db, now, root} from '../store.ts';
import {profile} from '../profile.mjs';

db.exec('CREATE TABLE IF NOT EXISTS temp_downloads(token TEXT PRIMARY KEY,path TEXT NOT NULL,name TEXT NOT NULL,size INTEGER NOT NULL,expires TEXT NOT NULL,created TEXT NOT NULL)');

const fail = (message: string, statusCode: number) => Object.assign(new Error(message), {statusCode});

/** Create a time-limited public download link for an oversized attachment already checked inside task mounts. */
export function createTempDownload(realPath: string, name: string, size: number, ttlHours = 48) {
 const token = randomBytes(18).toString('base64url');
 const created = now(), expires = new Date(Date.now() + ttlHours * 3600e3).toISOString();
 db.prepare('INSERT INTO temp_downloads(token,path,name,size,expires,created) VALUES(?,?,?,?,?,?)')
  .run(token, realPath, name, size, expires, created);
 const base = String(profile.publicUrl || '').replace(/\/+$/, '');
 return {token, url: `${base}/dl/${token}/${encodeURIComponent(name)}`, expires};
}

/** Remove expired temporary download link records. */
export function pruneTempDownloads() {
 return db.prepare('DELETE FROM temp_downloads WHERE expires<=?').run(now()).changes;
}

/** Resolves `path` inside `base` (following symlinks) or throws 404/403. */
function inside(base: string, path: string) {
 let target: string;
 try { target = realpathSync(resolve(base, path || '.')); } catch { throw fail('文件不存在', 404); }
 if (target !== base && !target.startsWith(base + '/')) throw fail('文件不属于当前空间', 403);
 return target;
}

function workspacePath(space: string, path: string) {
 if (!db.prepare('SELECT id FROM spaces WHERE id=?').get(space)) throw fail('空间不存在', 404);
 const dir = join(root, 'spaces', space, 'workspace');
 if (!existsSync(dir)) throw fail('文件不存在', 404);
 return inside(realpathSync(dir), path);
}

function download(reply: any, file: string, name?: string) {
 const st = statSync(file);
 reply.header('Content-Type', 'application/octet-stream')
  .header('Content-Length', st.size)
  .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name || basename(file))}`);
 return createReadStream(file);
}

export function artifactRoutes(app: any) {
 // Expiring download links for oversized chat attachments (public by unguessable token).
 app.get('/dl/:token/:name', {config: {rateLimit: {max: 60, timeWindow: '1 minute'}}}, async (req: any, reply: any) => {
  const row: any = db.prepare('SELECT path,name,expires FROM temp_downloads WHERE token=?').get(String(req.params.token || ''));
  if (!row || row.expires <= now() || !existsSync(row.path) || !statSync(row.path).isFile()) {
   throw fail('下载链接已过期或文件不存在', 404);
  }
  return download(reply, row.path, row.name);
 });

 // Directory listing: directories first, then files by name. Symlinks are hidden.
 app.get('/api/files/:space', async (req: any) => {
  const dir = workspacePath(req.params.space, String(req.query.path || '.'));
  if (!statSync(dir).isDirectory()) throw fail('请选择目录', 400);
  return readdirSync(dir, {withFileTypes: true})
   .filter(f => !f.isSymbolicLink())
   .map(f => ({name: f.name, directory: f.isDirectory(), size: f.isFile() ? statSync(join(dir, f.name)).size : 0}))
   .sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
 });

 app.get('/api/files/:space/download', async (req: any, reply: any) => {
  const file = workspacePath(req.params.space, String(req.query.path || ''));
  if (!statSync(file).isFile()) return reply.code(400).send({error: '请选择文件'});
  return download(reply, file);
 });
}
