import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runIsolatedScenario } from './runner-helpers.js';

export function runBaseline({ env = process.env, mode = 'check' } = {}) {
  return runIsolatedScenario({
    scenario: 'baseline',
    env,
    mode,
    allowThresholdBreach: false,
    strictTrafficCounts: true,
    notApplicable: ['batch completion', 'worker metrics', 'real provider monetary cost'],
    finalizeManifest: () => ({ stage2Measured: true }),
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argument = process.argv.slice(2);
  if (argument.length !== 1 || !['--check', '--run'].includes(argument[0])) {
    console.error('Usage: node scripts/performance/stage2-baseline.js --check|--run');
    process.exitCode = 1;
  } else {
    runBaseline({ mode: argument[0] === '--run' ? 'run' : 'check' }).then((result) => console.log(JSON.stringify(result)), (error) => {
      // Never print pg/tool errors: they may contain hosts, credentials or SQL.
      console.error(error.message.startsWith('Missing explicit isolated settings:') ? error.message
        : 'Baseline prerequisite or verification failed; no complete baseline result is available.');
      process.exitCode = 1;
    });
  }
}
