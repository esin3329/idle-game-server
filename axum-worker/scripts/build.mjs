import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const exe = fileURLToPath(new URL(`../.tools/bin/worker-build${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url));
const run = (cmd, args) => { const r = spawnSync(cmd, args, { cwd: root, stdio: 'inherit' }); if (r.status !== 0) process.exit(r.status ?? 1); };
run(process.execPath, ['scripts/generate-catalog.mjs']);
if (!existsSync(exe)) run('cargo', ['install', 'worker-build', '--root', '.tools', '--locked']);
run(exe, ['--release']);
