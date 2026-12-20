
import {chmodSync, chownSync, existsSync, mkdirSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {root} from '../store.ts';

export type CachePool='private'|'shared'|'guest';
export const cachePool=(space:string):CachePool=>space==='private'?'private':space==='guest'?'guest':'shared';
const MOUNT='/cache';
// Content-addressed or locked caches that are safe to use from several containers at once.
const CACHE_ENV:Record<string,string>={
 GOMODCACHE:'go/mod',
 GOCACHE:'go/build',
 npm_config_cache:'npm',
 npm_config_store_dir:'pnpm',
 COREPACK_HOME:'corepack',
 PIP_CACHE_DIR:'pip',
 UV_CACHE_DIR:'uv',
 PLAYWRIGHT_BROWSERS_PATH:'ms-playwright',
 ELAN_HOME:'elan',
 TORCH_HOME:'torch',
 MPLCONFIGDIR:'matplotlib',
 // The hub cache only: HF_HOME would also hold a login token.
 HF_HUB_CACHE:'huggingface/hub',
};
export const cacheDir=(pool:CachePool)=>join(root,'cache',pool);

// docker run arguments: the pool's folder at /cache and the variables pointing into it. Put them after any other
// cache variables (a later -e wins).
export function depCacheArgs(space:string):string[]{
 const dir=cacheDir(cachePool(space));
 if(!existsSync(dir)){
  try{mkdirSync(dir,{recursive:true,mode:0o770});}catch{return [];}
  try{
   chownSync(dir,10001,10001);
   chmodSync(dir,0o770);
  }catch{/* Not privileged (tests, a dev machine): the folder stays the service's. */}
 }
 const env=Object.entries(CACHE_ENV).flatMap(([k,sub])=>['-e',`${k}=${MOUNT}/${sub}`]);
 return ['-v',`${dir}:${MOUNT}:rw`,...env];
}

export const cachePools=():CachePool[]=>existsSync(join(root,'cache'))
 ?readdirSync(join(root,'cache')).filter((p):p is CachePool=>['private','shared','guest'].includes(p))
 :[];
