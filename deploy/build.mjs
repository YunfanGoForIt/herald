// Headless installations need only runtime dependencies. Never delete an existing dashboard.
import {execFileSync} from 'node:child_process';
import {modules} from '../core/modules.ts';
import {join} from 'node:path';

if (modules.dashboard) {
 const run = (bin,...args) => execFileSync(join('node_modules','.bin',bin),args,{stdio:'inherit'});
 run('tsc','-p','tsconfig.web.json','--noEmit');
 run('vite','build');
} else console.log('Headless build: dashboard disabled');
