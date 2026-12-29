// Shared by Node and Vite. A deployment may point to a plugin checkout or to its
// extensions/ directory. Stable ordering matters for hook precedence.
import {existsSync, readdirSync} from 'node:fs';
import {delimiter, join, resolve} from 'node:path';

export function externalDirs(raw = ''): string[] {
 const entries = raw.split(delimiter).flatMap(part => part.split(',')).map(s => s.trim()).filter(Boolean);
 const dirs = entries.flatMap(entry => {
  const path = resolve(entry);
  if (existsSync(join(path, 'extension.json'))) return [path];
  try {
   const dirs = readdirSync(path, {withFileTypes:true})
    .filter(d => d.isDirectory() && !/^[._]/.test(d.name) && existsSync(join(path, d.name, 'extension.json')))
    .map(d => join(path,d.name)).sort();
   if (dirs.length) return dirs;
   console.warn('[extensions] No extension.json found under', path);
  } catch { console.warn('[extensions] Cannot open extension directory', path); }
  return [];
 });
 return [...new Set(dirs)];
}

export function serverEntry(dir: string) {
 return ['index.ts', 'index.mjs', 'index.js'].map(file => join(dir,file)).find(path => existsSync(path));
}

export function webEntry(dir: string) {
 return ['index.tsx','index.jsx','index.mjs','index.js'].map(file => join(dir,'web',file)).find(path => existsSync(path));
}
