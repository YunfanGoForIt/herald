// Headless installations need only runtime dependencies. Never delete an existing dashboard.
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {join,resolve} from 'node:path';

const {modules}=await import(pathToFileURL(resolve('core/modules.ts')).href);

if (modules.dashboard) {
 const run = (bin,...args) => execFileSync(join('node_modules','.bin',bin),args,{stdio:'inherit'});
 run('tsc','-p','tsconfig.web.json','--noEmit');
 run('vite','build');
} else console.log('Headless build: dashboard disabled');
