import { spawn } from 'node:child_process';
process.loadEnvFile('.env');
const commands = [
  [
    'node_modules/next/dist/bin/next',
    'dev',
    'apps/web',
    '--hostname',
    '127.0.0.1',
    '--port',
    '3000',
  ],
  ['--import', 'tsx', '--watch', 'apps/api/src/index.ts'],
  ['--import', 'tsx', '--watch', 'apps/worker/src/index.ts'],
];
const children = commands.map((args) =>
  spawn(process.execPath, args, { stdio: 'inherit', env: process.env }),
);
let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill();
  process.exitCode = code;
}
process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());
for (const child of children)
  child.on('exit', (code) => {
    if (!stopping) stop(code ?? 1);
  });
