import { copyFile, mkdir, readFile, readdir } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const [mode, ...rest] = process.argv.slice(2);
if (rest.length || (mode !== 'build' && mode !== 'check' && mode !== 'check-server')) {
  throw new Error('Expected runtime-files.mts build, check or check-server.');
}

const root = fileURLToPath(new URL('../', import.meta.url));
const source = join(root, 'src');
const generated = join(root, 'artifacts', 'build', 'src');
const entries = await readdir(source, { recursive: true, withFileTypes: true });
const runtimes = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.mts') && !entry.name.endsWith('.d.mts'))
  .map((entry) => join(relative(source, entry.parentPath), entry.name.replace(/\.mts$/, '.mjs')));

if (mode !== 'build') {
  const expected = new Set(runtimes.map((runtime) => join(source, runtime)));
  const directories = mode === 'check-server' ? [source] : [source, join(root, 'tests'), join(root, 'scripts')];
  for (const directory of directories) {
    const files = directory === source ? entries : await readdir(directory, { recursive: true, withFileTypes: true });
    for (const entry of files) {
      if (entry.isDirectory() || !/\.(?:js|jsx|mjs|cjs)$/.test(entry.name)) continue;
      const file = join(entry.parentPath, entry.name);
      if (!expected.has(file)) throw new Error(`Unexpected JavaScript file ${relative(root, file)}. First-party programs use TypeScript sources.`);
    }
  }
}

for (const runtime of runtimes) {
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
