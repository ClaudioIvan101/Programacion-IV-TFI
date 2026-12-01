import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const project = 'leadqual-test-' + randomBytes(5).toString('hex');
const root = fileURLToPath(new URL('../', import.meta.url));

function compose(...args) {
  const result = spawnSync('docker', ['compose', '-f', 'compose.test.yaml', '-p', project, ...args], {
    cwd: root,
    stdio: 'inherit',
  });
  if (result.error) console.error(result.error.message);
  return result.status ?? 1;
}

let status;
try {
  status = compose('build', 'express', 'suites');
  if (!status) status = compose('up', '-d', '--wait', '--wait-timeout', '90', 'db');
  if (!status) {
    const express = compose('run', '--rm', '--no-deps', 'express');
    const suites = compose('run', '--rm', '--no-deps', 'suites');
    status = express || suites;
  }
} finally {
  const cleanup = compose('down', '--remove-orphans', '--rmi', 'local');
  process.exitCode = status || cleanup;
}
