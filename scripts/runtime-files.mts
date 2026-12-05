import { copyFile, mkdir, readFile, readdir } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const [mode, ...rest] = process.argv.slice(2);
if (rest.length || (mode !== 'build' && mode !== 'check')) throw new Error('Expected runtime-files.mts build or check.');

const root = fileURLToPath(new URL('../', import.meta.url));
const source = join(root, 'src');
const generated = join(root, 'artifacts', 'build', 'src');
const entries = await readdir(source, { recursive: true, withFileTypes: true });
for (const entry of entries) {
  if (!entry.isFile() || !entry.name.endsWith('.mts') || entry.name.endsWith('.d.mts')) continue;
  const runtime = join(relative(source, entry.parentPath), entry.name.replace(/\.mts$/, '.mjs'));
  const output = join(generated, runtime);
  const destination = join(source, runtime);
  if (mode === 'build') {
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(output, destination);
  } else {
    const [compiled, checkedIn] = await Promise.all([readFile(output), readFile(destination)]);
    if (!compiled.equals(checkedIn)) throw new Error(`Generated runtime differs for src/${runtime}. Run npm run build.`);
  }
}
