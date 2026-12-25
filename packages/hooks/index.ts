import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRAND } from '../core/brand.ts';

const SCRIPTS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'scripts');

export function loadHookFiles(): Readonly<Record<string, string>> {
  const result: Record<string, string> = {};
  const entries = readdirSync(SCRIPTS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const content = readFileSync(join(SCRIPTS_DIR, entry.name), 'utf8').replace(/\r\n/g, '\n');
    result[`${BRAND.hooksPath}/${entry.name}`] = content;
  }
  return Object.freeze(result);
}
