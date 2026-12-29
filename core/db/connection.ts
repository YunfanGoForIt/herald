// SQLite connection, data root paths, and master key material.
import {instance} from '../instance.ts';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync, readFileSync, existsSync} from 'node:fs';
import {join} from 'node:path';

export const INSTANCE_TAG = instance.tag;

/** Per-instance /dev/shm directory; defaults to herald-<name> when HERALD_INSTANCE is unset. */
export function instanceShmDir(name: string) {
 return join('/dev/shm', INSTANCE_TAG ? `herald-${INSTANCE_TAG}-${name}` : `herald-${name}`);
}

export const root = instance.data;
for (const dir of ['control', 'control/claude-sessions', 'spaces', 'snapshots', 'chambers']) {
 mkdirSync(join(root, dir), {recursive: true, mode: 0o700});
}

export const keyPath = instance.key;
if (!existsSync(keyPath)) throw new Error('缺少独立主密钥文件 HERALD_KEY / HERALD_KEY');
export const master = readFileSync(keyPath);
if (master.length !== 32) throw new Error('主密钥长度错误');

export const db = new DatabaseSync(join(root, 'control', 'herald.sqlite'));
