import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, writeFileSync, constants } from 'node:fs';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);

function run(script, ...args) {
  const result = spawnSync(process.execPath, [script, ...args], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

if (!existsSync('.env')) copyFileSync('.env.example', '.env', constants.COPYFILE_EXCL);
const original = readFileSync('.env', 'utf8');
const env = { ...parseEnv(original), ...process.env };
if (!/(^test_|_test$)/.test(env.POSTGRES_DB ?? '')) {
  throw new Error('POSTGRES_DB debe empezar con test_ o terminar en _test para preparar datos ficticios.');
}
let config = original;
if (!process.env.POSTGRES_PASSWORD && env.POSTGRES_PASSWORD === 'CHANGE_ME_LOCAL_DEVELOPMENT_ONLY') {
  config = config.replace(/^POSTGRES_PASSWORD=CHANGE_ME_LOCAL_DEVELOPMENT_ONLY$/m, 'POSTGRES_PASSWORD=' + randomBytes(24).toString('hex'));
}
if (!env.JWT_SECRET_HEX) {
  const line = 'JWT_SECRET_HEX=' + randomBytes(32).toString('hex');
  config = /^JWT_SECRET_HEX=.*$/m.test(config) ? config.replace(/^JWT_SECRET_HEX=.*$/m, line) : config + '\n' + line + '\n';
}
if (!env.MESSAGING_WEBHOOK_SECRET_HEX) {
  const line = 'MESSAGING_WEBHOOK_SECRET_HEX=' + randomBytes(32).toString('hex');
  config = /^MESSAGING_WEBHOOK_SECRET_HEX=.*$/m.test(config)
    ? config.replace(/^MESSAGING_WEBHOOK_SECRET_HEX=.*$/m, line) : config + '\n' + line + '\n';
}
if (config !== original) writeFileSync('.env', config);

if (!existsSync('secrets/service-jwt-private.pem') || !existsSync('secrets/service-jwt-public.pem')) {
  run('scripts/generate-service-jwt-keys.mjs');
}
run('scripts/compose-t4.mjs', 'up', '-d', '--build', '--wait', '--wait-timeout', '240');
run('scripts/compose-t4.mjs', 'exec', '-T', '-e', 'NODE_ENV=test', '-e', 'ALLOW_DEMO_SEED=yes', 'core-api', 'npm', 'run', 'setup');
run('scripts/compose-t4.mjs', '--profile', 'worker', 'up', '-d', '--wait', 'core-worker');
