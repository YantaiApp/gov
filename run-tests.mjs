import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

const roots = ['packages', 'services', 'scripts', 'tests'];
const testFileRe = /^(?:test\.(?:ts|mjs)|.+\.test\.(?:ts|mjs))$/;
const discovered = [];

function walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.wrangler' || entry.name === '.git') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
    } else if (entry.isFile() && testFileRe.test(entry.name)) {
      discovered.push(relative(process.cwd(), full));
    }
  }
}

for (const root of roots) walk(root);
discovered.sort();

if (discovered.length === 0) {
  console.error('未发现任何测试文件');
  process.exit(1);
}

const args = ['--test', ...process.argv.slice(2), ...discovered];
const result = spawnSync(process.execPath, args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
