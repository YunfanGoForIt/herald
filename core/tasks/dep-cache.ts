// Reuse package manager caches across sessions in the same trust pool.
// Keep personal, shared and guest caches separate because they contain executable code.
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
 PNPM_STORE_DIR:'pnpm',
 YARN_CACHE_FOLDER:'yarn',
 BUN_INSTALL_CACHE_DIR:'bun',
 COREPACK_HOME:'corepack',
 PIP_CACHE_DIR:'pip',
 UV_CACHE_DIR:'uv',
 UV_PYTHON_INSTALL_DIR:'uv-python',
 UV_TOOL_DIR:'uv-tools',
 CARGO_HOME:'cargo',
 RUSTUP_HOME:'rustup',
 R_LIBS_USER:'r-libs',
 XDG_CACHE_HOME:'xdg',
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
 const sharedPw=existsSync(join(root,'tools','ms-playwright'));
 const env=Object.entries(CACHE_ENV).flatMap(([k,sub])=>[
  '-e',
  k==='PLAYWRIGHT_BROWSERS_PATH'&&sharedPw?`${k}=/opt/tools/ms-playwright`:`${k}=${MOUNT}/${sub}`,
 ]);
 return ['-v',`${dir}:${MOUNT}:rw`,...env];
}

export const cachePools=():CachePool[]=>existsSync(join(root,'cache'))
 ?readdirSync(join(root,'cache')).filter((p):p is CachePool=>['private','shared','guest'].includes(p))
 :[];
