// Knowledge library SQLite schema, front-matter parsing, full-text search (trigram FTS5), reads, and overview.
import {dirname} from 'node:path';
import {db, now} from '../../store.ts';
import {readableScopes, type LibraryReader} from '../../access/disclosure.ts';

const docColumns = (db.prepare('PRAGMA table_info(documents)').all() as any[]).map(c => c.name);
const ADDED_COLUMNS: [string, string][] = [
 ['path', 'TEXT'],
 ['summary', "TEXT NOT NULL DEFAULT ''"],
 ['tags', "TEXT NOT NULL DEFAULT ''"],
 ['hash', 'TEXT'],
 ['kind', "TEXT NOT NULL DEFAULT 'page'"],
];
for (const [column, ddl] of ADDED_COLUMNS) {
 if (!docColumns.includes(column)) db.exec(`ALTER TABLE documents ADD COLUMN ${column} ${ddl}`);
}
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS documents_path ON documents(path) WHERE path IS NOT NULL;
CREATE VIRTUAL TABLE IF NOT EXISTS kb_fts USING fts5(doc_id UNINDEXED,title,summary,tags,body,tokenize='trigram');`);

export const TEXT = new Set([
 '.md', '.txt', '.csv', '.tsv', '.json', '.yaml', '.yml', '.toml', '.py', '.ts', '.tsx', '.js', '.mjs', '.sh', '.sql',
 '.html', '.css', '.go', '.rs', '.java', '.c', '.cpp', '.h', '.r', '.ipynb', '.tex', '.bib',
]);
export const MAX_PAGE_CHARS = 400000;
export const FTS_BODY_CHARS = 400000;
export const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;
export const READ_BODY_CHARS = 60000;
export const README = '/README.md';
const MAX_SEARCH_TERMS = 8;
const MIN_FTS_TERM_CHARS = 3; // trigram tokenizer cannot match shorter terms
const OVERVIEW_OVERFETCH = 8;

export const httpError = (message: string, statusCode: number) => Object.assign(new Error(message), {statusCode});

/** Splits YAML-ish front matter (key: value lines) from the body; title falls back to the first `# ` heading. */
export function parse(text: string) {
 const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
 const meta: any = {};
 if (m) {
  for (const line of m[1].split('\n')) {
   const i = line.indexOf(':');
   if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^["']|["']$/g, '');
  }
 }
 const body = m ? text.slice(m[0].length) : text;
 return {meta, body, title: meta.title || (body.match(/^#\s+(.+)$/m)?.[1] || '').trim()};
}

const one = (s: any) => String(s || '').replace(/\s*\n\s*/g, ' ').trim();
export function render(p: {id: string, title: string, summary: string, tags: string, source: string, body: string}) {
 return `---\nid: ${p.id}\ntitle: ${one(p.title)}\nsummary: ${one(p.summary)}\ntags: ${one(p.tags)}\nsource: ${one(p.source)}\nupdated: ${now()}\n---\n\n${p.body.trim()}\n`;
}

const UPSERT_DOCUMENT = 'INSERT INTO documents(id,space_id,title,body,source,version,updated,path,summary,tags,hash,kind) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET space_id=excluded.space_id,title=excluded.title,body=excluded.body,source=excluded.source,version=excluded.version,updated=excluded.updated,path=excluded.path,summary=excluded.summary,tags=excluded.tags,hash=excluded.hash,kind=excluded.kind';

export function index(
 row: {id: string, scope: string, path: string, title: string, summary: string, tags: string, body: string, source: string, kind: string, hash: string},
 versioned = true,
) {
 const old: any = db.prepare('SELECT version,body FROM documents WHERE id=?').get(row.id);
 // A page can return from disk with its original id after its live index row was removed.
 // History outlives that row, so take the next number from both sources.
 const changed = !old || old.body !== row.body;
 const last = changed && versioned
  ? Number(db.prepare('SELECT MAX(version) AS v FROM document_versions WHERE id=?').get(row.id)?.v || 0)
  : 0;
 const version = Math.max(old?.version || 0, last) + (changed ? 1 : 0);
 db.prepare(UPSERT_DOCUMENT)
  .run(row.id, row.scope, row.title, row.body, row.source, version, now(), row.path, row.summary, row.tags, row.hash, row.kind);
 if (versioned && row.kind === 'page' && changed) {
  db.prepare('INSERT INTO document_versions VALUES(?,?,?,?,?,?)').run(row.id, version, row.title, row.body, row.source, now());
 }
 db.prepare('DELETE FROM kb_fts WHERE doc_id=?').run(row.id);
 db.prepare('INSERT INTO kb_fts(doc_id,title,summary,tags,body) VALUES(?,?,?,?,?)')
  .run(row.id, row.title, row.summary, row.tags + ' ' + row.path, row.body.slice(0, FTS_BODY_CHARS));
 return version;
}

/** Generated table of contents per scope, for humans and `cat /library/<scope>/INDEX.md`. */
export function indexContents(scope: string) {
 const all = db.prepare('SELECT path,title,summary,kind FROM documents WHERE space_id=? AND path IS NOT NULL ORDER BY path').all(scope) as any[];
 const counts = new Map<string, number>();
 for (const row of all) {
  if (/\/README\.md$/i.test(row.path)) counts.set(row.path.slice(0, -README.length), 0);
 }
 const rows = all.filter(row => {
  let visible = true;
  for (let dir = dirname(row.path); dir !== '.'; dir = dirname(dir)) {
   const count = counts.get(dir);
   if (count === undefined || row.path === dir + README) continue;
   counts.set(dir, count + 1);
   if (dir !== scope) visible = false;
  }
  return visible;
 });
 const groups = new Map<string, string[]>();
 for (const r of rows) {
  const n = r.path.endsWith(README) ? counts.get(dirname(r.path)) : 0;
  if (n) r.summary = `${r.summary ? r.summary + ' ' : ''}（目录入口，另含 ${n} 项）`;
  const rel = r.path.slice(scope.length + 1);
  const top = rel.includes('/') ? rel.split('/')[0] : '(根目录)';
  if (!groups.has(top)) groups.set(top, []);
  groups.get(top)!.push(`- [${r.title}](${rel})${r.summary ? ' — ' + r.summary : ''}${r.kind === 'asset' ? '（附件）' : ''}`);
 }
 const sections = [...groups].map(([g, l]) => `## ${g}\n\n${l.join('\n')}`).join('\n\n');
 return `# ${scope} 知识库目录\n\n自动生成，共 ${rows.length} 项。\n\n` + sections + '\n';
}

const out = (r: any) => ({...r, space_id: r.scope, path: '/library/' + r.path});

export function kbSearch(space: LibraryReader, q: string, limit = 12, scope?: string) {
 const allowed = readableScopes(space).filter(s => !scope || s === scope);
 if (!allowed.length) return [];
 const marks = allowed.map(() => '?').join(',');
 const fields = 'd.id,d.space_id scope,d.path,d.title,d.summary,d.tags,d.kind,d.updated,length(d.body) characters';
 if (!q.trim()) {
  const recent = `SELECT ${fields} FROM documents d WHERE d.space_id IN (${marks}) AND d.path IS NOT NULL ORDER BY d.updated DESC LIMIT ?`;
  return (db.prepare(recent).all(...allowed, limit) as any[]).map(out);
 }
 const terms = q.trim().split(/\s+/).filter(Boolean).slice(0, MAX_SEARCH_TERMS);
 const long = terms.filter(t => [...t].length >= MIN_FTS_TERM_CHARS);
 let rows: any[] = [];
 if (long.length) {
  try {
   const match = long.map(t => '"' + t.replace(/"/g, '""') + '"').join(' OR ');
   rows = db.prepare(`SELECT ${fields},snippet(kb_fts,4,'【','】','…',16) snippet FROM kb_fts JOIN documents d ON d.id=kb_fts.doc_id WHERE kb_fts MATCH ? AND d.space_id IN (${marks}) ORDER BY bm25(kb_fts,0,8,4,3,1) LIMIT ?`)
    .all(match, ...allowed, limit) as any[];
  } catch {}
 }
 if (rows.length < limit) {
  const hit = terms.map(() => '(CASE WHEN d.title LIKE ? THEN 3 ELSE 0 END+CASE WHEN d.summary LIKE ? OR d.tags LIKE ? THEN 2 ELSE 0 END+CASE WHEN d.body LIKE ? THEN 1 ELSE 0 END)').join('+');
  const extra = db.prepare(`SELECT * FROM (SELECT ${fields},${hit} hits FROM documents d WHERE d.space_id IN (${marks}) AND d.path IS NOT NULL) WHERE hits>0 ORDER BY hits DESC,updated DESC LIMIT ?`)
   .all(...terms.flatMap(t => Array(4).fill('%' + t + '%')), ...allowed, limit) as any[];
  for (const r of extra) if (!rows.some(x => x.id === r.id)) rows.push(r);
 }
 return rows.slice(0, limit).map(out);
}

function documentByPath(space: LibraryReader, raw: string, prefer?: string) {
 const path = raw.trim().replace(/^\/+/, '').replace(/^library\//, '');
 const byPath = db.prepare('SELECT * FROM documents WHERE path=?');
 const exact = byPath.get(path);
 if (exact) return exact;
 const readable = readableScopes(space);
 const first = [prefer, space].filter((s): s is string => typeof s === 'string' && readable.includes(s));
 for (const scope of new Set([...first, ...readable])) {
  const row = byPath.get(`${scope}/${path}`);
  if (row) return row;
 }
 return null;
}

export function kbRead(space: LibraryReader, input: {id?: string, path?: string}, prefer?: string) {
 const id = input.id ? String(input.id).trim() : '';
 let row: any = null;
 if (id && !id.includes('/')) row = db.prepare('SELECT * FROM documents WHERE id=?').get(id);
 const path = id.includes('/') ? id : input.path;
 if (!row && path) row = documentByPath(space, String(path), prefer);
 if (!row || !readableScopes(space).includes(row.space_id)) {
  throw httpError('资料不存在或无权读取（id 用检索结果里的 id；path 如 /library/<范围>/<路径>）', 404);
 }
 const body = row.body.length > READ_BODY_CHARS
  ? row.body.slice(0, READ_BODY_CHARS) + `\n\n…（共 ${row.body.length} 字，后文用 bash 读取 /library/${row.path}）`
  : row.body;
 return {
  id: row.id, scope: row.space_id, space_id: row.space_id, path: '/library/' + row.path, title: row.title,
  summary: row.summary, tags: row.tags, source: row.source, version: row.version, updated: row.updated, kind: row.kind, body,
 };
}

function bundled(path: string, readmes: Set<string>) {
 const parts = path.split('/');
 for (let i = parts.length - 1; i >= 2; i--) {
  const dir = parts.slice(0, i).join('/');
  if (readmes.has(dir) && path !== dir + README) return true;
 }
 return false;
}

function readmeDirs() {
 const rows = db.prepare("SELECT path FROM documents WHERE path LIKE '%/README.md'").all() as any[];
 return new Set(rows.map(r => r.path.slice(0, -README.length)));
}

export function kbOverview(space: LibraryReader, limit = 60) {
 const readmes = readmeDirs();
 const scopes = readableScopes(space);
 const marks = scopes.map(() => '?').join(',');
 const sql = `SELECT space_id scope,path,title,summary FROM documents WHERE kind='page' AND path IS NOT NULL AND space_id IN (${marks}) ORDER BY updated DESC LIMIT ?`;
 const rows = db.prepare(sql).all(...scopes, limit * OVERVIEW_OVERFETCH) as any[];
 return rows.filter(r => !bundled(r.path, readmes)).slice(0, limit).map(out);
}
