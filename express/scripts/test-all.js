import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const express = fileURLToPath(new URL('../', import.meta.url));
const frontend = fileURLToPath(new URL('../../frontend/', import.meta.url));
const python = process.env.PYTHON || 'python';
const jobs = [
  [process.execPath, ['--test'], express],
  [process.execPath, ['--test'], frontend],
  [python, ['-m', 'unittest', 'discover', '-s', 'tests', '-v'], `${root}/python`],
  [python, ['-m', 'unittest', 'discover', '-s', 'contracts/tests', '-v'], root],
];
// Los evaluadores pueden dejar pruebas Node adicionales en tests/evaluation/.
const evaluation = `${express}/tests/evaluation`;
if (existsSync(evaluation)) jobs.push([process.execPath, ['--test', evaluation], express]);
else console.log('Sin tests externos en express/tests/evaluation/.');
let failed = false;
for (const [command, args, cwd] of jobs) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', env: process.env });
  if (result.error || result.status !== 0) { console.error(`Falló ${command} ${args.join(' ')}`); failed = true; }
}
if (failed) process.exitCode = 1;
