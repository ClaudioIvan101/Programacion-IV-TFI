import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../../', import.meta.url));
const express = fileURLToPath(new URL('../', import.meta.url));
const frontend = fileURLToPath(new URL('../../frontend/', import.meta.url));
const python = process.env.PYTHON || 'python';
process.env.T4_SMOKE_PYTHON ??= python;
if (process.env.RUN_DB_TESTS === '1') {
  if (!process.env.PGDATABASE || !/(^test_|_test$)/i.test(process.env.PGDATABASE)) {
    throw new Error('RUN_DB_TESTS=1 requiere una base explícita cuyo nombre comience por test_ o termine en _test.');
  }
  for (const name of ['RUN_ASSIGNMENT_DB_TESTS', 'RUN_CAPTURE_DB_TESTS', 'RUN_USERS_DB_TESTS']) process.env[name] = '1';
}
const jobs = [
  [process.execPath, ['--test'], express],
  [process.execPath, ['--test'], frontend],
  [python, ['-m', 'unittest', 'discover', '-s', 'tests', '-v'], `${root}/python`],
  [python, ['-m', 'unittest', 'discover', '-s', 'contracts/tests', '-v'], root],
  [python, ['-m', 'django', 'check', '--settings=backend.settings'], `${root}/python`],
  [python, ['-m', 'unittest', 'discover', '-s', 'factory/tests', '-v'], root],
  [process.execPath, ['scripts/smoke-t4.mjs'], express],
];
// Los evaluadores pueden dejar pruebas Node adicionales en tests/evaluation/.
const evaluation = `${express}/tests/evaluation`;
function discoverEvaluationFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return discoverEvaluationFiles(path);
    return entry.isFile() && /\.(?:cjs|mjs|js)$/.test(entry.name) ? [path] : [];
  });
}
if (existsSync(evaluation)) {
  const files = discoverEvaluationFiles(evaluation);
  if (files.length) jobs.push([process.execPath, ['--test', ...files], express]);
  else console.log('El directorio de evaluación no contiene archivos JavaScript.');
}
else console.log('Sin tests externos en express/tests/evaluation/.');
let failed = false;
for (const [command, args, cwd] of jobs) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', env: process.env });
  if (result.error || result.status !== 0) { console.error(`Falló ${command} ${args.join(' ')}`); failed = true; }
}
if (failed) process.exitCode = 1;
