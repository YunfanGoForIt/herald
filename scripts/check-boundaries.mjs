// Inspect source syntax without loading any component code. Runtime-computed
// module URLs are outside this static check.
import {globSync, readFileSync} from 'node:fs';
import {posix} from 'node:path';
import {parseSync} from 'vite';

const sdk = new Set(['core/sdk.ts', 'core/sdk-base.ts', '#herald/sdk',
  '@herald/sdk', '@herald/sdk/driver', '@herald/sdk/tasks', '@herald/sdk/messaging']);
const webSdk = new Set(['web/sdk', 'web/sdk.ts', '@herald/sdk/web', '@herald/web-sdk']);
const roots = ['extensions','examples','channels','harnesses'];
const internal = new Set([...roots,'core','prompts','mcp','web']);

function specifier(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral') {
    return node.quasis.map(q => q.value.cooked).join('*');
  }
  if (node?.type === 'BinaryExpression' && node.operator === '+') {
    return (specifier(node.left) ?? '*') + (specifier(node.right) ?? '*');
  }
}

function visit(node, check) {
  if (!node || typeof node !== 'object') return;
  switch (node.type) {
    case 'ImportDeclaration':
    case 'ExportNamedDeclaration':
    case 'ExportAllDeclaration':
    case 'ImportExpression':
    case 'TSImportType':
      if (node.source) check(node.source);
      break;
    case 'TSExternalModuleReference':
      check(node.expression);
      break;
    case 'CallExpression': {
      const callee = node.callee;
      if (callee.name === 'require' || (callee.object?.name === 'require' && callee.property?.name === 'resolve')) {
        if (node.arguments.length) check(node.arguments[0]);
      }
    }
  }
  for (const child of Object.values(node)) if (typeof child === 'object') visit(child, check);
}

function violation(file, name) {
  const [root, component, area] = file.split('/');
  const web = area === 'web';
  const allowed = web ? webSdk : sdk;
  if (/^(?:@herald\/(?:sdk|web-sdk)|#herald\/sdk)(?:\/|$)/.test(name)) return !allowed.has(name);
  if (!name.startsWith('.') && !name.startsWith('/')) return false;
  const target = posix.normalize(name.startsWith('/') ? name.slice(1) : posix.join(posix.dirname(file), name));
  if (target.startsWith(root+'/'+component+'/')) return !web && target.startsWith(root+'/'+component+'/web/');
  return internal.has(target.split('/')[0]) && !allowed.has(target);
}

const files = globSync(roots.map(root => root+'/*/**/*.{mjs,cjs,js,jsx,ts,tsx,mts,cts}'), {
  exclude:['channels/cli/**','**/tests/**','**/node_modules/**','**/dist/**'],
}).sort();
let failed = 0;
for (const path of files) {
  const file = path.replaceAll('\\','/');
  const source = readFileSync(path,'utf8');
  function report(at, reason) {
    const lines = source.slice(0,at).split('\n');
    const position = [lines.length, lines.at(-1).length+1];
    const message = file+':'+position.join(':')+' '+reason;
    if (process.env.GITHUB_ACTIONS) {
      const escape = s => s.replaceAll('%','%25').replaceAll('\r','%0D').replaceAll('\n','%0A');
      const name = escape(file).replaceAll(',','%2C').replaceAll(':','%3A');
      console.error(`::error file=${name},line=${position[0]},col=${position[1]}::${escape(reason)}`);
    } else console.error(message);
    failed++;
  }
  const ast = parseSync(file, source);
  for (const error of ast.errors) report(error.labels?.[0]?.start ?? 0, error.message);
  visit(ast.program, node => {
    const name = specifier(node)?.replaceAll('\\','/').split('?')[0];
    if (name && violation(file,name)) report(node.start, 'Use the public component SDK instead of '+JSON.stringify(name));
  });
}
console.log(`Component boundaries: ${files.length} files, ${failed} violations`);
if (!files.length) console.error('No component sources found. Run the check from the repository root.');
if (failed || !files.length) process.exitCode = 1;
