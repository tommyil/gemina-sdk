// Compiles the consumer fixtures beside this file against the package as npm
// publishes it: `npm pack` (so `files` decides what ships), the tarball
// installed into a temp `"type": "module"` project with this Node's
// @types/node, and `@gemina/sdk` imported there by name, so its `exports`
// conditions pick the types. Run after `npm run build`.
//   - Node project, no DOM lib (tsconfig.node.json), under NodeNext and
//     Node16: consumer.ts is ESM (`import` → dist/index.d.ts) and
//     consumer-cjs.cts is CommonJS (`require` → dist/index.d.cts).
//   - Browser project, DOM lib and no Node types (tsconfig.browser.json).
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const packageDir = fileURLToPath(new URL('../..', import.meta.url));
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
const nodeMajor = process.versions.node.split('.')[0];
const FIXTURES = ['consumer.ts', 'consumer-cjs.cts', 'tsconfig.node.json', 'tsconfig.browser.json'];
const SHIPPED_ENTRIES = ['dist/index.js', 'dist/index.cjs', 'dist/index.d.ts', 'dist/index.d.cts'];

function run(command, args, cwd) {
  console.log(`$ ${[command, ...args].join(' ')}`);
  execFileSync(command, args, { cwd, stdio: ['ignore', 'inherit', 'inherit'] });
}

const work = mkdtempSync(join(tmpdir(), 'gemina-types-consumer-'));
try {
  const packOutput = execFileSync('npm', ['pack', '--json', '--pack-destination', work], {
    cwd: packageDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const [packed] = JSON.parse(packOutput);
  const shipped = new Set(packed.files.map((file) => file.path));
  const missing = SHIPPED_ENTRIES.filter((entry) => !shipped.has(entry));
  if (missing.length > 0) {
    throw new Error(`The packed tarball lacks ${missing.join(', ')}`);
  }
  console.log(`${packed.filename} ships ${SHIPPED_ENTRIES.join(', ')}`);

  const consumer = join(work, 'consumer');
  mkdirSync(consumer);
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'types-consumer', private: true, type: 'module' }));
  run(
    'npm',
    ['install', '--no-audit', '--no-fund', join(work, packed.filename), `@types/node@${nodeMajor}`],
    consumer,
  );
  for (const fixture of FIXTURES) {
    copyFileSync(join(here, fixture), join(consumer, fixture));
  }

  const node = join(consumer, 'tsconfig.node.json');
  run(process.execPath, [tsc, '-p', node], consumer);
  run(process.execPath, [tsc, '-p', node, '--module', 'Node16', '--moduleResolution', 'Node16'], consumer);
  run(process.execPath, [tsc, '-p', join(consumer, 'tsconfig.browser.json')], consumer);
  console.log(`types ok: NodeNext + Node16 (ESM and CJS, @types/node@${nodeMajor}, no DOM) and browser`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
