#!/usr/bin/env bun
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = resolve(root, 'dist');
const vendorNuc = resolve(root, '../../vendor/nucleation');

function run(cmd, args) {
  execFileSync(cmd, args, { cwd: root, stdio: 'inherit' });
}

// 1. Build standard ESM library + TypeScript declarations via tsup
run('bunx', [
  'tsup',
  'src/index.ts',
  'src/node.ts',
  'src/parallel.ts',
  '--format', 'esm',
  '--dts',
  '--clean',
  '--sourcemap',
  '--target', 'es2022',
  '--out-dir', 'dist',
  '--external', 'nucleation',
  '--external', '@flow/core',
]);

// Plugin that keeps ONLY bare `"nucleation"` external while bundling pure-JS
// `"nucleation/script"` directly into the standalone bundle.
const externalBareNucleation = {
  name: 'external-bare-nucleation',
  setup(build) {
    build.onResolve({ filter: /^nucleation$/ }, () => ({
      path: 'nucleation',
      external: true,
    }));
  },
};

// 2. Build self-contained portable ESM bundle (`dist/flow-runtime.bundle.mjs`)
const rtRes = await Bun.build({
  entrypoints: [resolve(root, 'src/index.ts')],
  outdir: dist,
  naming: 'flow-runtime.bundle.mjs',
  target: 'browser',
  format: 'esm',
  minify: true,
  plugins: [externalBareNucleation],
});
if (!rtRes.success) {
  console.error(rtRes.logs);
  process.exit(1);
}

// 3. Build standalone executable CLI bundle (`dist/flow-cli.mjs`) for Node & Bun
const cliRes = await Bun.build({
  entrypoints: [resolve(root, 'src/cli.ts')],
  outdir: dist,
  naming: 'flow-cli.mjs',
  target: 'node',
  format: 'esm',
  minify: true,
  plugins: [externalBareNucleation],
});
if (!cliRes.success) {
  console.error(cliRes.logs);
  process.exit(1);
}

// Ensure executable shebang on flow-cli.mjs
const cliPath = resolve(dist, 'flow-cli.mjs');
const cliCode = readFileSync(cliPath, 'utf8');
if (!cliCode.startsWith('#!')) {
  writeFileSync(cliPath, `#!/usr/bin/env node\n${cliCode}`, 'utf8');
}
chmodSync(cliPath, 0o755);

// 3b. Build self-contained multi-core worker bundle (`dist/parallel.worker.mjs`)
const workerRes = await Bun.build({
  entrypoints: [resolve(root, 'src/parallel.worker.ts')],
  outdir: dist,
  naming: 'parallel.worker.mjs',
  target: 'node',
  format: 'esm',
  minify: true,
  plugins: [externalBareNucleation],
});
if (!workerRes.success) {
  console.error(workerRes.logs);
  process.exit(1);
}

// 4. Stage vendored nucleation WASM runtime alongside dist/flow-cli.mjs so the
// standalone CLI runs from any working directory with zero node_modules.
if (existsSync(resolve(vendorNuc, 'nucleation.wasm'))) {
  const nucOut = resolve(dist, 'nucleation');
  mkdirSync(nucOut, { recursive: true });
  for (const file of ['index.bundle.mjs', 'diplomat.config.mjs', 'nucleation.wasm']) {
    const src = resolve(vendorNuc, file);
    if (existsSync(src)) copyFileSync(src, resolve(nucOut, file));
  }
}

console.log('Built @flow/runtime (ESM + flow-runtime.bundle.mjs + standalone flow-cli.mjs)');
