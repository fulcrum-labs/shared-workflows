import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const workflow = readFileSync(
  new URL('../workflows/ci-gate.yml', import.meta.url),
  'utf8',
);

test('the reusable gate pins its default Node patch without latest-cache drift', () => {
  assert.match(
    workflow,
    /node-version:\n        type: string\n        default: '24\.18\.0'/,
  );
  assert.doesNotMatch(workflow, /check-latest:/);
});

test('main push reruns keep a SHA-isolated concurrency group', () => {
  assert.match(
    workflow,
    /group: ci-gate-\$\{\{ github\.repository \}\}-\$\{\{ github\.ref == 'refs\/heads\/main' && github\.sha \|\| github\.ref \}\}/,
  );
  assert.match(
    workflow,
    /cancel-in-progress: \$\{\{ github\.ref != 'refs\/heads\/main' && github\.event\.action != 'edited' && github\.event\.action != 'ready_for_review' && github\.event\.action != 'converted_to_draft' \}\}/,
  );
  assert.doesNotMatch(workflow, /group: ci-gate-\$\{\{ github\.repository \}\}-\$\{\{ github\.ref \}\}/);
});

test('the reusable gate exposes optional signed Turbo cache configuration', () => {
  for (const input of [
    'turbo-cache-enabled:',
    'turbo-cache-api:',
    'turbo-cache-team:',
  ]) {
    assert.match(workflow, new RegExp(`^      ${input}$`, 'm'));
  }

  for (const secret of [
    'TURBO_CACHE_TOKEN:',
    'TURBO_CACHE_SIGNATURE_KEY:',
  ]) {
    assert.match(workflow, new RegExp(`^      ${secret}$`, 'm'));
  }
});

test('cache eligibility is an event allowlist resolved in a single step', () => {
  const eligibilityStart = workflow.indexOf('      - name: Resolve Turbo cache eligibility');
  const enforcementStart = workflow.indexOf('      - name: Enforce signed-cache consumer contract');
  const gateStart = workflow.indexOf('      - name: CI gate (typecheck + lint + test + build)');

  assert.ok(eligibilityStart >= 0, 'eligibility step must be present');
  assert.ok(enforcementStart > eligibilityStart, 'signature enforcement must follow eligibility');
  assert.ok(gateStart > enforcementStart, 'the CI gate must run after eligibility + enforcement');

  const eligibilityStep = workflow.slice(eligibilityStart, enforcementStart);
  const eligibilityScript = eligibilityStep.slice(eligibilityStep.indexOf('run: |'));
  const decision = eligibilityScript.slice(eligibilityScript.indexOf('eligible=false'));

  // The guard must be an allowlist: default false, explicit trusted events,
  // and same-repository comparison for pull_request. A denylist here is the
  // exact bug this test exists to prevent (pull_request_target leakage).
  assert.match(eligibilityStep, /eligible=false/);
  assert.match(eligibilityScript, /pr_checkout "Turbo cache" \|\| exit 1/);
  assert.match(decision, /case "\$kind" in/);
  assert.match(decision, /case "\$EVENT_NAME" in/);
  assert.match(decision, /push \| merge_group\) eligible=true/);
  assert.match(eligibilityStep, /\[ "\$HEAD_REPO" = "\$GITHUB_REPOSITORY" \]/);
  assert.equal(
    /pull_request_target\s*\)/.test(decision),
    false,
    'pull_request_target must never be a cache-eligible case label',
  );
  assert.equal(
    /!=/.test(decision.replace('if [ "$TURBO_CACHE_ENABLED" != "true" ]; then', '')),
    false,
    'event eligibility must not be a negated denylist; the disabled-cache refusal is a separate input guard',
  );
});

test('cache credentials are injected only via the eligibility gate', () => {
  const gateStart = workflow.indexOf('      - name: CI gate (typecheck + lint + test + build)');
  const gateEnd = workflow.indexOf('      - name: Lockfile integrity', gateStart);
  const gateStep = workflow.slice(gateStart, gateEnd);

  assert.ok(gateStart >= 0 && gateEnd > gateStart, 'CI gate step must be present');

  for (const variable of [
    'TURBO_API',
    'TURBO_TOKEN',
    'TURBO_TEAM',
    'TURBO_TEAMID',
    'TURBO_REMOTE_CACHE_SIGNATURE_KEY',
  ]) {
    const keyPattern = new RegExp(`^\\s+${variable}: (.*)$`, 'gm');
    const everywhere = [...workflow.matchAll(keyPattern)];
    assert.equal(
      everywhere.length,
      1,
      `${variable} must be assigned exactly once in the whole workflow (found ${everywhere.length})`,
    );

    const inGate = [...gateStep.matchAll(keyPattern)];
    assert.equal(inGate.length, 1, `${variable} must be configured on the CI gate step`);

    const value = inGate[0][1];
    assert.ok(
      value.includes("steps.turbo-cache.outputs.eligible == 'true'"),
      `${variable} must be gated on the eligibility step output`,
    );
    assert.match(value, /\|\| ''/, `${variable} must collapse to empty when ineligible`);
  }
});

test('eligible callers must verify artifact signatures (fail closed)', () => {
  const enforcementStart = workflow.indexOf('      - name: Enforce signed-cache consumer contract');
  const gateStart = workflow.indexOf('      - name: CI gate (typecheck + lint + test + build)');
  const enforcementStep = workflow.slice(enforcementStart, gateStart);

  assert.ok(enforcementStart >= 0, 'signature enforcement step must be present');
  assert.match(
    enforcementStep,
    /if: \$\{\{ steps\.prior-verdict\.outputs\.reuse != 'true' && \(steps\.turbo-cache\.outputs\.eligible == 'true'\) \}\}/,
    'enforcement must run exactly when credentials would be injected',
  );
  assert.match(enforcementStep, /remoteCache\?\.signature !== true/);
  assert.match(enforcementStep, /process\.exit\(1\)/);
});

test('remote cache network timeouts are bounded', () => {
  assert.match(workflow, /^\s+TURBO_REMOTE_CACHE_TIMEOUT: '10'$/m);
  assert.match(workflow, /^\s+TURBO_REMOTE_CACHE_UPLOAD_TIMEOUT: '10'$/m);
});

test('pnpm cache discovery uses a store owned by the job or declared runner slot', () => {
  const guardStart = workflow.indexOf('      - name: Guard pnpm runner isolation');
  const setupNodeStart = workflow.indexOf('      - uses: actions/setup-node@v5', guardStart);
  const guardStep = workflow.slice(guardStart, setupNodeStart);

  assert.ok(guardStart >= 0 && setupNodeStart > guardStart, 'pnpm isolation guard must precede setup-node');
  assert.match(guardStep, /store="\$\{CI_PNPM_STORE_DIR:-\$RUNNER_TEMP\/pnpm-store\}"/);
  assert.match(guardStep, /"\$RUNNER_TEMP"\/\* \| \/var\/cache\/ci\/slot\/pnpm-store\) ;;/);
  assert.match(guardStep, /CI_PNPM_STORE_DIR must be the slot store or under RUNNER_TEMP/);
  assert.match(
    guardStep,
    /echo "npm_config_store_dir=\$store" >> "\$GITHUB_ENV"\s*\n\s*echo "pnpm_config_store_dir=\$store" >> "\$GITHUB_ENV"/,
  );
  // Execute only the store contract, leaving the unrelated home cleanup out
  // of this fixture. Both pnpm versions must use the same isolated location.
  const script = guardStep.slice(guardStep.indexOf('          store="')).split('\n').map(line => line.replace(/^ {10}/, '')).join('\n');
  const runnerTemp = mkdtempSync(join(tmpdir(), 'pnpm-store-guard-'));
  for (const store of ['', `${runnerTemp}/job-store`, '/var/cache/ci/slot/pnpm-store']) {
    const exported = join(runnerTemp, `exported-${store.length}`);
    writeFileSync(exported, '');
    const result = spawnSync('bash', ['-ec', script], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, RUNNER_TEMP: runnerTemp, CI_PNPM_STORE_DIR: store, GITHUB_ENV: exported },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const expected = store || `${runnerTemp}/pnpm-store`;
    assert.equal(readFileSync(exported, 'utf8'), `npm_config_store_dir=${expected}\npnpm_config_store_dir=${expected}\n`);
  }
  for (const store of ['/var/cache/ci/pnpm', '/var/cache/ci/slot/pnpm-store-other']) {
    const exported = join(runnerTemp, 'refused-exports');
    writeFileSync(exported, '');
    const result = spawnSync('bash', ['-ec', script], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, RUNNER_TEMP: runnerTemp, CI_PNPM_STORE_DIR: store, GITHUB_ENV: exported },
    });
    assert.notEqual(result.status, 0, `${store}: a shared or lookalike store must fail`);
    assert.match(result.stdout, /CI_PNPM_STORE_DIR must be the slot store or under RUNNER_TEMP/);
    assert.equal(readFileSync(exported, 'utf8'), '', 'a refused store must not be exported');
  }
});

const routedRunsOn = "${{ fromJSON(needs.route.outputs.runner || inputs.runs-on) }}";
// quality alone takes route's quality-runner first: the scan lane when a main push reuses its pull request's verdict.
const routedQualityRunsOn = "${{ fromJSON(needs.route.outputs.quality-runner || needs.route.outputs.runner || inputs.runs-on) }}";
const routedScanRunsOn = "${{ fromJSON(needs.route.outputs.scan-runner || (inputs.scan-runs-on != '' && inputs.scan-runs-on || inputs.runs-on)) }}";

test('non-container scanner jobs use the self-hosted fleet safely', () => {
  const jobNames = ['docs-lint', 'gitleaks', 'grype'];
  assert.match(workflow, /runs-on:\n        type: string\n        default: '\["self-hosted","Linux","X64"\]'/);
  assert.match(workflow, /scan-runs-on:\n        type: string\n        default: ''/);
  const jobStarts = new Map(
    [...workflow.matchAll(/^  ([a-z][a-z0-9-]+):$/gm)]
      .map(match => [match[1], match.index]),
  );

  for (const jobName of jobNames) {
    const start = jobStarts.get(jobName);
    assert.notEqual(start, undefined, `${jobName} job must exist`);
    const nextStart = [...jobStarts.values()].find(index => index > start) ?? workflow.length;
    const job = workflow.slice(start, nextStart);
    const expected = jobName === 'docs-lint'
      ? `    runs-on: ${routedRunsOn}`
      : `    runs-on: ${routedScanRunsOn}`;
    assert.ok(job.split('\n').includes(expected), `${jobName} must use its JSON runner input and declared scan override`);
    assert.match(job, /break-glass: swap runs-on back to ubuntu-24\.04/);
  }

  const docsLint = workflow.slice(jobStarts.get('docs-lint'), jobStarts.get('gitleaks'));
  assert.match(docsLint, /dest: \$\{\{ runner\.temp \}\}\/setup-pnpm/);
  assert.match(docsLint, /PNPM_HOME must be under RUNNER_TEMP/);

  const gitleaks = workflow.slice(jobStarts.get('gitleaks'), jobStarts.get('semgrep'));
  // its own directory under RUNNER_TEMP and no move: Forgejo's RUNNER_TEMP is /tmp, where the old mv moved onto itself
  assert.match(gitleaks, /dir="\$\(mktemp -d "\$RUNNER_TEMP\/gitleaks\.XXXXXX"\)"/);
  assert.match(gitleaks, /tar -xzf "\$dir\/gitleaks\.tar\.gz" -C "\$dir" gitleaks/);
  assert.match(gitleaks, /echo "\$dir" >> "\$GITHUB_PATH"/);
  assert.doesNotMatch(gitleaks, /\bmv\b|\/tmp\//);
  assert.equal(gitleaks.includes('sudo '), false, 'gitleaks install must not require privileged mutation');
});

test('semgrep uses a pinned ephemeral pip install on the self-hosted fleet', () => {
  const semgrepStart = workflow.indexOf('  semgrep:');
  const grypeStart = workflow.indexOf('  grype:', semgrepStart);
  const semgrep = workflow.slice(semgrepStart, grypeStart);

  assert.ok(semgrepStart >= 0 && grypeStart > semgrepStart, 'semgrep job must exist');
  assert.ok(semgrep.split('\n').includes(`    runs-on: ${routedRunsOn}`));
  assert.match(semgrep, /break-glass: swap runs-on back to ubuntu-24\.04/);
  assert.equal(semgrep.includes('container:'), false, 'semgrep must not require Docker');
  assert.equal(semgrep.includes('returntocorp/semgrep'), false, 'legacy container image must be removed');
  assert.equal(
    (semgrep.match(/^        env:\n          PYTHONUSERBASE: \$\{\{ runner\.temp \}\}\/semgrep-user$/gm) ?? []).length,
    2,
    'install and scan must retain the same Python user base',
  );
  assert.match(
    semgrep,
    /python3 -m pip install --user --break-system-packages --quiet semgrep==1\.180\.0/,
  );
  assert.match(semgrep, /echo "\$PYTHONUSERBASE\/bin" >> "\$GITHUB_PATH"/);
  assert.equal(semgrep.includes('sudo '), false, 'semgrep install must not require privileged mutation');

  for (const config of ['p/security-audit', 'p/owasp-top-ten', 'p/typescript']) {
    assert.match(semgrep, new RegExp(`--config=${config.replace('/', '\\/')}`));
  }
  for (const flag of ['--error', '--severity=ERROR']) {
    assert.ok(semgrep.includes(flag), `semgrep scan must retain ${flag}`);
  }
  const scan = semgrep.slice(semgrep.indexOf('      - name: Semgrep scan'));
  const invocation = scan.match(/semgrep scan ([\s\S]*?)2>&1/)[1];
  for (const flag of ['--disable-nosem', '--no-git-ignore', '--x-ignore-semgrepignore-files']) {
    assert.ok(invocation.includes(flag), 'candidate suppressions must stay disabled: ' + flag);
  }
  assert.deepEqual([...invocation.matchAll(/--config=(\S+)/g)].map(match => match[1]),
    ['p/security-audit', 'p/owasp-top-ten', 'p/typescript']);
  assert.equal(
    scan.includes('--quiet'),
    false,
    'semgrep must preserve actionable scanner errors in the job log',
  );
});

test('the D1 LIKE/GLOB pattern length step rejects literals over 50 bytes in migrations', async () => {
  const stepStart = workflow.indexOf('      - name: D1 LIKE/GLOB pattern length');
  const stepEnd = workflow.indexOf('      - name: Accessibility (axe-core)', stepStart);
  assert.ok(stepStart >= 0 && stepEnd > stepStart, 'pattern-length step must precede the axe step');
  const step = workflow.slice(stepStart, stepEnd);
  const scriptMatch = step.match(/node - <<'D1_PATTERN_SCAN'\n([\s\S]*?)\n\s*D1_PATTERN_SCAN/);
  assert.ok(scriptMatch, 'the step must embed its scanner as a heredoc');
  const script = scriptMatch[1].replace(/^ {10}/gm, '');

  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const run = (files) => {
    const root = mkdtempSync(join(tmpdir(), 'd1-pattern-'));
    try {
      for (const [rel, body] of Object.entries(files)) {
        mkdirSync(join(root, rel, '..'), { recursive: true });
        writeFileSync(join(root, rel), body);
      }
      return spawnSync(process.execPath, ['-'], { cwd: root, input: script, encoding: 'utf8' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const long = `NEW.id GLOB '${'[0-9a-f]'.repeat(8)}'`;

  const clean = run({
    'migrations/0001.sql': "CREATE TABLE t (email TEXT CHECK (email NOT LIKE '% %'));",
    'src/notes.sql': `-- outside migrations: ${long}`,
    'node_modules/x/migrations/0001.sql': long,
  });
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.match(clean.stdout, /1 migration file\(s\) scanned/);

  const dirty = run({ 'migrations/0002.sql': `CREATE TRIGGER g BEFORE INSERT ON t WHEN NOT (${long}) BEGIN SELECT 1; END;` });
  assert.equal(dirty.status, 1);
  assert.match(dirty.stdout, /::error::D1 LIKE\/GLOB pattern too long — migrations\/0002.sql:1 pattern is 64 bytes/);

  const superseded = run({ 'migrations/0002.sql': `-- d1-like-pattern-limit: superseded\n${long}` });
  assert.equal(superseded.status, 0, superseded.stdout + superseded.stderr);

  const exactly50 = run({ 'migrations/0003.sql': `x LIKE '${'a'.repeat(50)}'` });
  assert.equal(exactly50.status, 0, exactly50.stdout + exactly50.stderr);
});

test('vitest workers are capped to the node class envelope in the gate step', () => {
  assert.match(workflow, /vitest-max-workers:\n        type: string\n        default: '2'/);
  const capStart = workflow.indexOf('      - name: Cap Vitest workers to the job class envelope');
  const gateStart = workflow.indexOf('      - name: CI gate (typecheck + lint + test + build)');
  const nextStep = workflow.indexOf('      - name: Lockfile integrity');
  assert.ok(capStart >= 0 && gateStart > capStart && nextStep > gateStart, 'the cap step must precede the gate step');
  const cap = workflow.slice(capStart, gateStart);
  assert.match(cap, /\*\[!0-9\]\*\|0\) echo "::error::vitest-max-workers must be a positive integer/);
  assert.match(cap, /vitest workers capped at \$VITEST_CAP/);
  const gate = workflow.slice(gateStart, nextStep);
  for (const variable of ['VITEST_MAX_WORKERS', 'VITEST_MAX_THREADS', 'VITEST_MAX_FORKS']) {
    assert.match(gate, new RegExp(`${variable}: \\$\\{\\{ steps\\.vitest-cap\\.outputs\\.workers \\}\\}`));
  }
});

test('the Go cold-cache leg proves its caches are empty scratch before building', () => {
  const cold = readFileSync(new URL('../workflows/go-cold-cache.yml', import.meta.url), 'utf8');
  assert.match(cold, /^  workflow_call:$/m);
  assert.match(cold, /cache: false/);
  for (const variable of ['GOCACHE', 'GOMODCACHE', 'GOTMPDIR', 'TMPDIR']) {
    assert.match(cold, new RegExp(`echo "${variable}=\\$cold/`));
  }
  const prove = cold.indexOf('      - name: Prove the caches are cold');
  const build = cold.indexOf('      - name: Build from cold caches');
  assert.ok(prove >= 0 && build > prove, 'the coldness proof must precede the build');
  assert.match(cold.slice(prove, build), /is not empty at the start of the cold leg/);
  // The caller's build command reaches the shell through the environment, never as an expression in the script.
  const buildStep = cold.slice(build, cold.indexOf('      - name: Cold-cache footprint'));
  assert.match(buildStep, /\n        env:\n          BUILD_COMMAND: \$\{\{ inputs\.build-command \}\}\n/);
  assert.match(buildStep, /\n          eval "\$BUILD_COMMAND"\n/);
  assert.doesNotMatch(buildStep.slice(buildStep.indexOf('run: |')), /\$\{\{/);
  assert.doesNotMatch(cold, /always\(\)/);
  // The job's budget is a literal; no caller can raise it.
  assert.match(cold, /^    timeout-minutes: 30$/m);
  assert.doesNotMatch(cold, /inputs\.timeout-minutes/);
  // Every action is SHA-pinned: this leg builds release packages.
  for (const use of cold.matchAll(/uses: ([^\s]+)/g)) {
    assert.match(use[1], /@[0-9a-f]{40}$/, `${use[1]} is not pinned to a commit`);
  }
  // The module cache is read-only on disk: every removal makes it writable
  // first (fulcrum-projects#424's first run failed its cleanup on exactly this).
  const removals = cold.match(/rm -rf "\$(cold|RUNNER_TEMP\/go-cold-cache)"/g) ?? [];
  const chmods = cold.match(/chmod -R u\+w "\$(cold|RUNNER_TEMP\/go-cold-cache)"/g) ?? [];
  assert.equal(removals.length, 2);
  assert.equal(chmods.length, removals.length);
});

test('the Go cold-cache leg uses a Go already on PATH and runs setup-go only on GitHub when go is absent', () => {
  const cold = readFileSync(new URL('../workflows/go-cold-cache.yml', import.meta.url), 'utf8');
  assert.match(cold, /^      GOTOOLCHAIN: local$/m);
  const uses = [...cold.matchAll(/uses: actions\/setup-go@/g)];
  assert.equal(uses.length, 1, 'exactly one setup-go step');
  const setupAt = cold.indexOf('uses: actions/setup-go@');
  const stepStart = cold.lastIndexOf('\n      - ', setupAt);
  const stepEnd = cold.indexOf('\n      - ', setupAt);
  const step = cold.slice(stepStart, stepEnd);
  // Gated on both conditions, and on nothing that would let Forgejo through.
  assert.match(step, /if: \$\{\{ steps\.go-probe\.outputs\.present != 'true' && github\.server_url == 'https:\/\/github\.com' \}\}/);
  // The probe precedes setup-go and reads PATH.
  const probe = cold.indexOf('id: go-probe');
  assert.ok(probe >= 0 && probe < setupAt, 'the go probe must precede setup-go');
  assert.match(cold.slice(probe, setupAt), /command -v go/);
  assert.match(cold.slice(probe, setupAt), /present=true/);
  // A plain `go version` follows, unconditional, so Forgejo fails loudly with no go.
  const after = cold.slice(stepEnd, cold.indexOf('- name: Point every Go cache'));
  assert.match(after, /- name: Go toolchain\n(?:        #.*\n)*        run: go version\n/);
  assert.doesNotMatch(after, /\n        if:/);
});

test('a strict Turbo repo that runs vitest must pass the cap through, or the gate says so', async () => {
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const start = workflow.indexOf("          node - <<'VITEST_PASSTHROUGH'")
  const end = workflow.indexOf('          VITEST_PASSTHROUGH', start + 10)
  assert.ok(start > 0 && end > start, 'the pass-through check must be present')
  const script = workflow.slice(start, end).split('\n').slice(1).map(line => line.replace(/^ {10}/, '')).join('\n')
  const run = files => {
    const dir = mkdtempSync(path.join(tmpdir(), 'vitest-passthrough-'))
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
      writeFileSync(path.join(dir, name), body)
    }
    try {
      execFileSync('node', ['-e', script], { cwd: dir, stdio: 'pipe' })
      return 'ok'
    } catch (error) {
      return String(error.stdout)
    }
  }
  const pkg = JSON.stringify({ devDependencies: { vitest: '4.0.0' } })
  const turbo = pass => `{\n  // growth-labs style\n  "envMode": "strict",\n  "globalPassThroughEnv": ${JSON.stringify(pass)},\n}`
  assert.match(run({ 'turbo.json': turbo(['CI']), 'packages/a/package.json': pkg }), /does not pass VITEST_MAX_WORKERS, VITEST_MAX_THREADS, VITEST_MAX_FORKS through/)
  assert.equal(run({ 'turbo.json': turbo(['CI', 'VITEST_MAX_WORKERS', 'VITEST_MAX_THREADS', 'VITEST_MAX_FORKS']), 'packages/a/package.json': pkg }), 'ok')
  assert.equal(run({ 'turbo.json': turbo(['CI']), 'package.json': JSON.stringify({}) }), 'ok', 'no vitest, nothing to strip')
  assert.equal(run({ 'package.json': pkg }), 'ok', 'no turbo, nothing strips the env')
})

test('the gate reports the vitest worker count it observed, not only the cap it set', () => {
  const gateStart = workflow.indexOf('      - name: CI gate (typecheck + lint + test + build)')
  const gate = workflow.slice(gateStart, workflow.indexOf('      - name: Lockfile integrity'))
  // Counted: node processes with vitest's fork-worker script anywhere in
  // argv, and only inside this step's own process tree (root=$$).
  assert.match(gate, /root=\$\$/)
  assert.match(gate, /for \(i = 4; i <= NF; i\+\+\) if \(\$i ~ \/vitest/)
  assert.match(gate, /\(ppid\[p\] in desc\)/)
  assert.match(gate, /vitest workers observed \(this step only\): at most \$per fork workers/)
  assert.match(gate, /exit "\$status"/)
})

test('the caller\'s check command reaches the gate through env, never spliced into the script', () => {
  const gateStart = workflow.indexOf('      - name: CI gate (typecheck + lint + test + build)')
  const gate = workflow.slice(gateStart, workflow.indexOf('      - name: Lockfile integrity', gateStart))
  const run = gate.slice(gate.indexOf('run: |'), gate.indexOf('        env:'))
  assert.doesNotMatch(run, /\$\{\{/, 'no ${{ }} expression inside the gate run script (run-shell-injection)')
  assert.match(run, /eval "\$CHECK_COMMAND"/)
  assert.match(gate, /CHECK_COMMAND: \$\{\{ inputs\.check-command \}\}/)
})

test('gitleaks scans the commits of the event, not every branch of the checkout', () => {
  const start = workflow.indexOf('      - name: Gitleaks scan')
  const step = workflow.slice(start, workflow.indexOf('\n  semgrep:', start))
  const run = step.slice(step.indexOf('run: |'))
  assert.doesNotMatch(run, /\$\{\{/, 'no ${{ }} expression inside the scan script (run-shell-injection)')
  for (const name of ['EVENT_NAME', 'PR_BASE', 'PR_HEAD', 'PUSH_AFTER', 'MG_BASE', 'MG_HEAD', 'PUSHED_SHA']) {
    assert.match(step, new RegExp(`${name}: \\$\\{\\{ github\\.`), `${name} is passed through env`)
  }

  // Run the step's own script with a gitleaks that records its argv.
  const dir = mkdtempSync(join(tmpdir(), 'gitleaks-scope-'))
  writeFileSync(join(dir, 'gitleaks'), '#!/bin/sh\necho "ARGS: $*"\n')
  chmodSync(join(dir, 'gitleaks'), 0o755)
  const script = run.split('\n').slice(1).map(line => line.replace(/^ {10}/, '')).join('\n')
  // A real repository, so that "is this SHA a commit here" is answered by git, not by the test.
  const repo = mkdtempSync(join(tmpdir(), 'gitleaks-scope-repo-'))
  const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).stdout.trim()
  git('init', '-q', '-b', 'main')
  git('commit', '-q', '--allow-empty', '-m', 'one')
  const one = git('rev-parse', 'HEAD')
  git('commit', '-q', '--allow-empty', '-m', 'two')
  const two = git('rev-parse', 'HEAD')
  const runScan = (event, vars) => spawnSync('bash', ['-c', script], {
    cwd: repo,
    encoding: 'utf8',
    env: { PATH: `${dir}:${process.env.PATH}`, EVENT_NAME: event, PR_BASE: '', PR_HEAD: '', PUSH_AFTER: '', MG_BASE: '', MG_HEAD: '', PUSHED_SHA: two, ...vars },
  })
  const scan = (event, vars, payload, scope, logOpts = '') => {
    const result = runScan(event, vars);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const lines = result.stdout.trim().split('\n');
    assert.equal(lines.length, 2, 'the scope diagnostic and scanner argv must both be retained');
    assert.ok(lines[0].startsWith(`gitleaks: event ${event}, pull_request payload ${payload}, scanning ${scope}`), lines[0]);
    assert.equal(lines[1], `ARGS: detect --source . --no-banner --redact --verbose${logOpts ? ` --log-opts=${logOpts}` : ''}`);
  };
  const pr = { PR_BASE: one, PR_HEAD: two };
  scan('pull_request', pr, 'present', "the pull request's commits", `${one}..${two}`);
  scan('workflow_call', pr, 'present', "the pull request's commits", `${one}..${two}`);
  git('checkout', '-q', one); // pull_request_target checks out the base.
  scan('pull_request_target', pr, 'present', "the pull request's commits", `${one}..${two}`);
  git('checkout', '-q', two);
  scan('merge_group', { MG_BASE: one, MG_HEAD: two }, 'absent', "the merge group's commits", `${one}..${two}`);
  scan('push', { PUSH_AFTER: two }, 'absent', "the pushed commit's history", two);
  scan('workflow_call', { PUSH_AFTER: two }, 'absent', "the pushed commit's history", two);
  scan('schedule', {}, 'absent', 'every branch');
  scan('workflow_dispatch', {}, 'absent', 'every branch');
})

test('gitleaks fails closed on a scan range it cannot read: gitleaks itself exits 0 on a missing commit', () => {
  const start = workflow.indexOf('      - name: Gitleaks scan')
  const step = workflow.slice(start, workflow.indexOf('\n  semgrep:', start))
  const script = step.slice(step.indexOf('run: |')).split('\n').slice(1).map(line => line.replace(/^ {10}/, '')).join('\n')
  const dir = mkdtempSync(join(tmpdir(), 'gitleaks-closed-'))
  writeFileSync(join(dir, 'gitleaks'), '#!/bin/sh\necho "GITLEAKS RAN"\n')
  chmodSync(join(dir, 'gitleaks'), 0o755)
  const repo = mkdtempSync(join(tmpdir(), 'gitleaks-closed-repo-'))
  const g = (...a) => spawnSync('git', a, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).stdout.trim()
  g('init', '-q', '-b', 'main'); g('commit', '-q', '--allow-empty', '-m', 'one')
  const sha = g('rev-parse', 'HEAD')
  const missing = '0123456789abcdef0123456789abcdef01234567'
  const run = vars => spawnSync('bash', ['-c', script], { cwd: repo, encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH}`, ...vars } })
  const cases = [
    ['a missing head', { EVENT_NAME: 'pull_request', PR_BASE: sha, PR_HEAD: missing }],
    ['a missing base', { EVENT_NAME: 'pull_request_target', PR_BASE: missing, PR_HEAD: sha }],
    ['an empty base', { EVENT_NAME: 'pull_request', PR_BASE: '', PR_HEAD: sha }, /gitleaks: event pull_request: the pull request's base '' is not a commit SHA.*failing closed/],
    ['a branch name for a SHA', { EVENT_NAME: 'pull_request', PR_BASE: 'main', PR_HEAD: sha }, /gitleaks: event pull_request: the pull request's base 'main' is not a commit SHA.*failing closed/],
    ['a missing merge-group head', { EVENT_NAME: 'merge_group', MG_BASE: sha, MG_HEAD: missing }],
    ['a missing pushed commit', { EVENT_NAME: 'push', PUSH_AFTER: missing, PUSHED_SHA: missing }],
    ['an empty pushed commit', { EVENT_NAME: 'push', PUSH_AFTER: sha, PUSHED_SHA: '' }],
  ]
  for (const [why, vars, diagnostic = /gitleaks scan range/] of cases) {
    const result = run(vars)
    assert.notEqual(result.status, 0, `${why}: the job must fail`)
    assert.doesNotMatch(result.stdout, /GITLEAKS RAN/, `${why}: gitleaks must not run on a range it cannot read`)
    assert.match(result.stderr, diagnostic, why)
  }
  // The same step still runs for a readable range.
  const good = run({ EVENT_NAME: 'pull_request', PR_BASE: sha, PR_HEAD: sha })
  assert.equal(good.status, 0)
  assert.match(good.stdout, /GITLEAKS RAN/)
})

test('the gitleaks download is pinned by sha256 and verified before it is unpacked', () => {
  const start = workflow.indexOf('      - name: Install gitleaks')
  const step = workflow.slice(start, workflow.indexOf('      - name: Gitleaks scan', start))
  const version = /gitleaks\/releases\/download\/(v\d+\.\d+\.\d+)\/gitleaks_(\d+\.\d+\.\d+)_linux_x64\.tar\.gz/.exec(step)
  assert.ok(version, 'the download URL is versioned')
  assert.equal(version[1], `v${version[2]}`, 'tag and file version agree')
  const check = /echo "([0-9a-f]{64})  \$dir\/gitleaks\.tar\.gz" \| sha256sum -c -/.exec(step)
  assert.ok(check, 'a 64-hex sha256 is checked with sha256sum -c')
  assert.ok(step.indexOf('sha256sum -c -') > step.indexOf('curl -sSL'), 'the check follows the download')
  assert.ok(step.indexOf('sha256sum -c -') < step.indexOf('tar -xzf'), 'the check precedes the unpack')
  // gitleaks 8.21.2 linux_x64, from the release's checksums file; changing the version means changing this value.
  assert.equal(check[1], '5bc41815076e6ed6ef8fbecc9d9b75bcae31f39029ceb55da08086315316e3ba')
  assert.equal(version[2], '8.21.2')
})

test('no checkout in the gate leaves the job token in .git/config', () => {
  // Every job here goes on to run repository code (pnpm install, the consumer's scripts, a scanner), and a token left in
  // .git/config by actions/checkout is readable by all of it. No step runs git against the remote after the checkout, so no
  // checkout needs the credential. A new job that does need it must say why in this test, not drop the line.
  const lines = workflow.split('\n')
  const checkouts = []
  lines.forEach((line, index) => {
    if (!/^\s*(- )?uses:\s*actions\/checkout@/.test(line)) return
    const indent = line.match(/^\s*/)[0].length + (line.trimStart().startsWith('- ') ? 2 : 0)
    let end = index + 1
    while (end < lines.length && (lines[end].trim() === '' ? false : lines[end].match(/^\s*/)[0].length >= indent)) end += 1
    checkouts.push(lines.slice(index, end).join('\n'))
  })
  assert.equal(checkouts.length, 5, 'quality, docs-lint, gitleaks, semgrep and grype each check out once')
  for (const checkout of checkouts) {
    assert.match(checkout, /persist-credentials: false/, checkout)
  }
  assert.doesNotMatch(workflow, /persist-credentials: true/)
})

test('the quality job refuses any tracked node_modules entry, symlinks included', () => {
  const start = workflow.indexOf('      - name: Refuse a tracked node_modules')
  assert.ok(start > workflow.indexOf('  quality:'), 'the step is in the quality job')
  assert.ok(start < workflow.indexOf('      - name: Resolve pnpm version'), 'and runs before anything is installed')
  const block = workflow.slice(start, workflow.indexOf('      - name: Resolve pnpm version', start))
  const script = block
    .slice(block.indexOf('run: |\n') + 'run: |\n'.length)
    .split('\n')
    .map(line => line.slice(10))
    .join('\n')
  const verdict = (setup, source = script) => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-gate-node-modules-'))
    const git = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
    git('init', '-q')
    git('config', 'user.email', 'test@example.invalid')
    git('config', 'user.name', 'test')
    setup(dir)
    git('add', '-A', '-f')
    git('commit', '-q', '--allow-empty', '-m', 'fixture')
    return spawnSync('bash', ['-ec', source], { cwd: dir, encoding: 'utf8' })
  }
  const clean = dir => writeFileSync(join(dir, 'a.txt'), 'x')
  const symlink = (dir) => symlinkSync('/tmp', join(dir, 'node_modules'))
  const nested = (dir) => {
    mkdirSync(join(dir, 'packages', 'x', 'node_modules'), { recursive: true })
    writeFileSync(join(dir, 'packages', 'x', 'node_modules', 'index.js'), '1')
  }
  const lookalike = (dir) => {
    mkdirSync(join(dir, 'node_modules_backup'))
    writeFileSync(join(dir, 'node_modules_backup', 'a'), '1')
    writeFileSync(join(dir, 'my_node_modules.txt'), '1')
  }
  assert.equal(verdict(clean).status, 0, 'a tree without node_modules passes')
  assert.equal(verdict(lookalike).status, 0, 'names that only contain the word pass')
  const refused = verdict(symlink)
  assert.notEqual(refused.status, 0, 'a tracked node_modules symlink fails the job')
  assert.match(refused.stderr, /node_modules is tracked/)
  assert.match(refused.stderr, /^node_modules$/m, 'and the offending path is printed')
  assert.notEqual(verdict(nested).status, 0, 'a tracked nested node_modules tree fails the job')
  // Mutation checks: the fixtures must tell the real step from a weaker one. A pattern that needs the trailing slash
  // (what a `node_modules/` ignore rule matches) lets the symlink through, and so does a step that never fails.
  const needsSlash = script.replace('(^|/)node_modules(/|$)', '(^|/)node_modules/')
  assert.notEqual(needsSlash, script, 'the mutation changed the script')
  assert.equal(verdict(symlink, needsSlash).status, 0, 'mutation: a slash-only pattern misses the symlink')
  const neverFails = script.replaceAll('exit 1', 'exit 0')
  assert.notEqual(neverFails, script)
  assert.equal(verdict(nested, neverFails).status, 0, 'mutation: a step that cannot fail passes the nested tree')
  // Fail closed: where git cannot list the index (no repository here), the job fails instead of reading that as a clean tree.
  const notARepository = spawnSync('bash', ['-ec', script], { cwd: mkdtempSync(join(tmpdir(), 'ci-gate-no-repo-')), encoding: 'utf8', env: { ...process.env, GIT_CEILING_DIRECTORIES: tmpdir() } })
  assert.notEqual(notARepository.status, 0, 'a git that cannot list the index fails the job')
  // grep exits 2 on an error (an unreadable list); that must fail too, not pass as "no match".
  const grepErrors = script.replace("grep -zE '(^|/)node_modules(/|$)'", "grep -zE '(^|/)node_modules(/|$)' --no-such-flag")
  assert.notEqual(grepErrors, script)
  assert.notEqual(verdict(clean, grepErrors).status, 0, 'a grep that errors fails the job')
})

// PF #691 (2026-10-22): a Draft run's skipped required job posted success and auto-merge fired before
// the Ready run started. No job may skip on a Draft. quality, docs-lint and semgrep fail it in their first
// step on the light lane; gitleaks and grype are the Draft's light checks and run in full, while quality's
// failure keeps the Draft red.
test('every gate job runs on a Draft pull request: the heavy ones fail it first, the scans run on the light lane', () => {
  const starts = [...workflow.matchAll(/^  (quality|docs-lint|gitleaks|semgrep|grype):$/gm)];
  assert.match(workflow, /^  docs-lint:\n    if: \$\{\{ !cancelled\(\) && inputs\.enabled && inputs\.docs-lint-enabled && \(needs\.route\.outputs\.inert != 'true' \|\| needs\.route\.outputs\.docs-changed == 'true'\) \}\}$/m);
  assert.deepEqual(starts.map(m => m[1]), ['quality', 'docs-lint', 'gitleaks', 'semgrep', 'grype']);
  for (const [i, m] of starts.entries()) {
    const job = workflow.slice(m.index, starts[i + 1]?.index ?? workflow.length);
    // Forgejo evaluates runs-on at run creation with no github context, so the lane comes from the route job's output.
    const head = job.split('\n    steps:')[0];
    assert.match(head, /^    needs: \[route\]$/m, `${m[1]} needs route`);
    assert.doesNotMatch(head, /runs-on:.*github\./, `${m[1]} runs-on must not read the github context`);
    assert.ok(
      head.split('\n').includes(`    runs-on: ${['gitleaks', 'grype'].includes(m[1]) ? routedScanRunsOn : m[1] === 'quality' ? routedQualityRunsOn : routedRunsOn}`),
      `${m[1]} lane`,
    );
    // PF #691: a failed route must not skip a required job.
    assert.match(head, /^    if: \$\{\{ !cancelled\(\) && inputs\.enabled( && inputs\.docs-lint-enabled)?( && needs\.route\.outputs\.(inert|code-free) != 'true')?( && \(needs\.route\.outputs\.inert != 'true' \|\| needs\.route\.outputs\.docs-changed == 'true'\))? \}\}$/m, `${m[1]} must survive a failed route`);
    const steps = job.slice(job.indexOf('    steps:\n') + '    steps:\n'.length);
    const first = steps.slice(steps.indexOf('      - '));
    if (['gitleaks', 'grype'].includes(m[1])) {
      assert.doesNotMatch(job, /Draft runs are never green/, `${m[1]} runs on a Draft`);
      assert.match(first, /^      - \*prior-verdict\n/, `${m[1]} first step`);
    } else {
      assert.match(first, /^      - name: Draft runs are never green\n        if: \$\{\{ github\.event\.pull_request\.draft == true \}\}\n/, `${m[1]} first step`);
    }
    assert.doesNotMatch(job.split('\n    steps:')[0], /\n    if: .*draft/, `${m[1]} must not skip on a draft`);
  }
  // The guard reads the payload, never the event name: Forgejo names a local reusable call workflow_call
  // (infra run 10501, 2026-11-10), and a guard that also required event_name == 'pull_request' never fired.
  const guards = [...workflow.matchAll(/- name: Draft runs are never green\n        if: \$\{\{ (.+) \}\}\n/g)].map(g => g[1]);
  assert.equal(guards.length, 3, 'quality, docs-lint and semgrep');
  for (const expression of guards) {
    assert.doesNotMatch(expression, /event_name/, 'a Draft guard must not read the event name');
    const fires = event => Function('github', `return ${expression.replaceAll('.pull_request.', '.pull_request?.').replaceAll(' == ', ' === ')}`)(event);
    const pr = draft => ({ number: 7, draft, head: { sha: 'a'.repeat(40) }, base: { sha: 'b'.repeat(40) } });
    assert.equal(fires({ event_name: 'pull_request', event: { pull_request: pr(true) } }), true, 'a Draft on pull_request');
    assert.equal(fires({ event_name: 'workflow_call', event: { pull_request: pr(true) } }), true, 'a Draft through a Forgejo local call');
    assert.equal(fires({ event_name: 'workflow_call', event: { pull_request: pr(false) } }), false, 'a Ready pull request');
    assert.equal(fires({ event_name: 'workflow_call', event: { before: 'c'.repeat(40), after: 'a'.repeat(40) } }), false, 'a push');
    assert.equal(fires({ event_name: 'merge_group', event: { merge_group: {} } }), false, 'a merge group');
  }
  const step = workflow.match(/- name: Draft runs are never green\n        if: [^\n]+\n        run: \|\n((?:          [^\n]*\n)+)/)[1].replace(/^ {10}/gm, '');
  const r = spawnSync('bash', ['-c', step], { encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Draft runs are never green; the Ready run decides\./);
});

// Forgejo evaluates runs-on at run creation, without github context; only a needs.<job>.outputs.* is
// re-evaluated after that job finishes. The route job therefore picks the labels at run time.
test('the route job picks the runner labels at run time: Draft light lane, optional main lane, else the inputs', () => {
  const routeStart = workflow.indexOf('\n  route:\n');
  assert.ok(routeStart > workflow.indexOf('\njobs:\n'), 'route must be a job');
  const next = workflow.indexOf('\n  quality:\n');
  assert.ok(next > routeStart, 'route must come before quality');
  const route = workflow.slice(routeStart, next);
  assert.match(route, /^    runs-on: \$\{\{ fromJSON\(inputs\.scan-runs-on != '' && inputs\.scan-runs-on \|\| inputs\.runs-on\) \}\}$/m, 'route runs on inputs only');
  assert.match(route, /^    timeout-minutes: 2$/m);
  assert.match(route, /^      runner: \$\{\{ steps\.route\.outputs\.runner \}\}$/m);
  assert.match(route, /^      scan-runner: \$\{\{ steps\.route\.outputs\.scan-runner \}\}$/m);
  assert.doesNotMatch(route, /actions\/checkout|secrets\./, 'route has no checkout and no secrets');
  assert.doesNotMatch(route, /^    needs:/m);
  assert.match(workflow, /main-runs-on:\n        type: string\n        default: ''/);

  const script = route.match(/        run: \|\n((?:          [^\n]*\n)+)/)[1].replace(/^ {10}/gm, '');
  const run = env => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-gate-route-'));
    const out = join(dir, 'out');
    writeFileSync(out, '');
    const r = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, EVENT_NAME: '', IS_DRAFT: '', PR_NUMBER: '', BEFORE: '', REF: '', RUNS_ON: '["go-heavy"]', SCAN_RUNS_ON: '', MAIN_RUNS_ON: '', ENABLED: 'true', ...env, GITHUB_OUTPUT: out },
    });
    assert.equal(r.status, 0, r.stderr);
    return Object.fromEntries(readFileSync(out, 'utf8').trim().split('\n').map(l => l.split(/=(.*)/s).slice(0, 2)));
  };
  const light = '["fulcrum-light"]';
  const heavy = '["go-heavy"]';
  const main = '["main-heavy"]';
  const scans = '["scan-lane"]';
  const draftPr = { EVENT_NAME: 'pull_request', IS_DRAFT: 'true', REF: 'refs/pull/7/merge' };
  const readyPr = { EVENT_NAME: 'pull_request', IS_DRAFT: 'false', REF: 'refs/pull/7/merge' };
  const pushMain = { EVENT_NAME: 'push', REF: 'refs/heads/main' };

  assert.deepEqual(run(draftPr), { runner: light, 'scan-runner': light }, 'a Draft runs on the light lane');
  // Forgejo runs a local reusable call as workflow_call: the payload, not the event name, says Draft.
  assert.deepEqual(run({ ...draftPr, EVENT_NAME: 'workflow_call' }), { runner: light, 'scan-runner': light }, 'a Forgejo-called Draft runs on the light lane');
  assert.deepEqual(run({ ...readyPr, EVENT_NAME: 'workflow_call' }), { runner: heavy, 'scan-runner': heavy }, 'a Forgejo-called Ready PR uses runs-on');
  assert.deepEqual(run({ ...draftPr, MAIN_RUNS_ON: main, SCAN_RUNS_ON: scans }), { runner: light, 'scan-runner': light }, 'a Draft ignores both overrides');
  assert.deepEqual(run(readyPr), { runner: heavy, 'scan-runner': heavy }, 'a Ready PR uses runs-on');
  assert.deepEqual(run({ ...readyPr, MAIN_RUNS_ON: main }), { runner: heavy, 'scan-runner': heavy }, 'a PR never takes the main lane');
  assert.deepEqual(run({ ...pushMain, MAIN_RUNS_ON: main }), { runner: main, 'scan-runner': heavy }, 'a push to main takes main-runs-on, scans stay');
  assert.deepEqual(run({ ...pushMain, MAIN_RUNS_ON: main, SCAN_RUNS_ON: scans }), { runner: main, 'scan-runner': scans }, 'main scans stay on scan-runs-on');
  assert.deepEqual(run(pushMain), { runner: heavy, 'scan-runner': heavy }, 'main-runs-on empty means runs-on');
  // Forgejo runs a local reusable call as workflow_call: a push is a before commit and no pull request in the payload.
  const calledPush = { EVENT_NAME: 'workflow_call', REF: 'refs/heads/main', BEFORE: 'b'.repeat(40) };
  assert.deepEqual(run({ ...calledPush, MAIN_RUNS_ON: main }), { runner: main, 'scan-runner': heavy }, 'a Forgejo-called push to main takes main-runs-on');
  assert.deepEqual(run({ ...calledPush, PR_NUMBER: '7', IS_DRAFT: 'false', MAIN_RUNS_ON: main }), { runner: heavy, 'scan-runner': heavy }, 'a Forgejo-called pull request never takes the main lane');
  assert.deepEqual(run({ ...calledPush, BEFORE: '', MAIN_RUNS_ON: main }), { runner: heavy, 'scan-runner': heavy }, 'a Forgejo call without a push payload is not a push');
  assert.deepEqual(run({ ...calledPush, REF: 'refs/heads/other', MAIN_RUNS_ON: main }), { runner: heavy, 'scan-runner': heavy }, 'a Forgejo-called push elsewhere uses runs-on');
  assert.deepEqual(run({ EVENT_NAME: 'push', REF: 'refs/heads/other', MAIN_RUNS_ON: main }), { runner: heavy, 'scan-runner': heavy }, 'a push elsewhere uses runs-on');
  assert.deepEqual(run({ EVENT_NAME: 'workflow_dispatch', REF: 'refs/heads/main', MAIN_RUNS_ON: main, SCAN_RUNS_ON: scans }), { runner: heavy, 'scan-runner': scans }, 'only a push takes the main lane');
  for (const event of [readyPr, draftPr, pushMain]) {
    assert.deepEqual(run({ ...event, ENABLED: 'false', MAIN_RUNS_ON: main, SCAN_RUNS_ON: scans }), { runner: light, 'scan-runner': light }, 'a disabled gate skips on the light lane');
  }
});

// Forgejo copies a caller's if: onto every job of the called workflow (runner v12.10.2 act/jobparser
// expandReusableWorkflow). A false one skips route, and a gate job with an if: of its own is still moved
// to waiting (services/actions/job_emitter.go Resolve), where its runs-on is re-read with route's missing
// outputs and the whole run fails (pre-execution error 8, publishing run 79705, 2026-10-24). So route
// carries no if:, and a caller turns the gate off with enabled: false.
test('the gate turns off with enabled: false, never by skipping route', () => {
  assert.match(workflow, /^      enabled:\n        type: boolean\n        default: true\n/m);
  const route = workflow.slice(workflow.indexOf('\n  route:\n'), workflow.indexOf('\n  quality:\n'));
  assert.doesNotMatch(route, /^    if:/m, 'route must never skip');
  assert.match(route, /^          ENABLED: \$\{\{ inputs\.enabled \}\}$/m);
  const jobs = [...workflow.matchAll(/^  ([a-z][a-z0-9-]*):\n/gm)];
  const routed = [];
  for (const [i, m] of jobs.entries()) {
    const head = workflow.slice(m.index, jobs[i + 1]?.index ?? workflow.length).split('\n    steps:')[0];
    if (!/^    runs-on:.*needs\.route\.outputs/m.test(head)) continue;
    routed.push(m[1]);
    assert.match(head, /^    if: \$\{\{ !cancelled\(\) && inputs\.enabled[ }&]/m, `${m[1]} must skip on enabled: false`);
  }
  assert.deepEqual(routed, ['quality', 'docs-lint', 'gitleaks', 'semgrep', 'grype']);
});

// Inert changes: route classifies the changed files and the heavy gate jobs skip when every file is inert.
// The classifier is the python heredoc in route's "Classify changed files" step; it is run here as shipped.
const classifier = workflow.match(/python3 - <<'INERT_CLASSIFIER'\n([\s\S]*?)\n\s*INERT_CLASSIFIER\n/)[1]
  .split('\n').map((line) => line.replace(/^          /, '')).join('\n');

function classify(files) {
  const script = `import json\nns = {'__name__': 'test'}\nexec(${JSON.stringify(classifier)}, ns)\nprint(json.dumps(ns['classify'](json.loads(${JSON.stringify(JSON.stringify(files))}))))`;
  const result = spawnSync('python3', ['-I', '-c', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('the agent-instruction, settings and docs files are inert', () => {
  const inert = [
    'CLAUDE.md', 'AGENTS.md', 'GEMINI.md', 'README.md', 'PROJECT-NOTES.md', '.platform/generated-manifest.json',
    '.claude/rules/scope-control.md', '.claude/skills/x/SKILL.md', '.agents/skills/x/SKILL.md',
    'docs/agent/shared-capabilities.md',
  ];
  assert.deepEqual(classify(inert), { inert: 'true', 'code-free': 'true', 'docs-changed': 'true' });
  assert.deepEqual(classify(['.codex/hooks.json']), { inert: 'false', 'code-free': 'false', 'docs-changed': 'false' });
});

test('a hook script requires every check', () => {
  assert.deepEqual(classify(['.claude/hooks/shared/pr-completion.mjs', 'scripts/ci/finish-pr.mjs', 'AGENTS.md']), { inert: 'false', 'code-free': 'false', 'docs-changed': 'true' });
});

test('anything else runs the full gate', () => {
  for (const file of [
    '.claude/settings.json', '.claude/hooks/manifest.json', '.gemini/settings.json', '.forgejo/workflows/ci.yml', '.github/workflows/ci.yml', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'biome.json',
    'tsconfig.json', '.gitleaksignore', '.grype.yaml', 'src/pages/index.astro', 'src/content/post.md', 'packages/a/README.md',
    'apps/web/docs/x.md', 'scripts/ci/forge.mjs', '.claude/package.json', '.claude/pnpm-lock.yaml', 'docs/package.json',
    'docs/agent/mechanisms.md', 'docs/specs/a.mdx', 'docs/reference/a.md', 'docs/benchmarks/b.md', 'docs/production-deployment-policy.md', 'docs/agent/other/shared-capabilities.md', 'docs/build.mjs', 'docs/site/index.ts', 'docs/img/a.png', 'docs/agent/package-catalog.yaml', 'docs/log/receipt.json', 'docs/evidence/q.sql', '.platform/other.json', '.publication/cloudflare-security.mjs', '../AGENTS.md', 'docs/../src/a.ts',
  ]) {
    assert.equal(classify([file]).inert, 'false', file);
    assert.equal(classify(['AGENTS.md', file]).inert, 'false', `${file} beside an inert file`);
  }
  assert.equal(classify([]).inert, 'false', 'an empty listing is not inert');
});

test('a doc change keeps docs-lint on, an inert change without one does not', () => {
  assert.equal(classify(['docs/agent/shared-capabilities.md']).inert === 'true' && classify(['docs/agent/shared-capabilities.md'])['docs-changed'], 'true');
  assert.equal(classify(['.codex/hooks.json'])['docs-changed'], 'false');
});

test('only the heavy jobs skip on an inert change; gitleaks always runs', () => {
  const job = (name) => workflow.slice(workflow.indexOf(`\n  ${name}:\n`)).split('\n    steps:')[0];
  assert.match(job('quality'), /needs\.route\.outputs\.inert != 'true'/);
  assert.match(job('grype'), /needs\.route\.outputs\.inert != 'true'/);
  assert.match(job('semgrep'), /needs\.route\.outputs\.code-free != 'true'/);
  assert.match(job('docs-lint'), /needs\.route\.outputs\.docs-changed == 'true'/);
  assert.doesNotMatch(job('gitleaks'), /needs\.route\.outputs\.(inert|code-free)/);
  assert.match(workflow, /^      skip-inert-changes:\n        type: boolean\n        default: true\n/m);
  assert.match(workflow, /SKIP_INERT: \$\{\{ inputs\.skip-inert-changes \}\}/);
});

test('a draft is never classified, so its run still fails by design', () => {
  const script = `import os\nns = {'__name__': 'test'}\nexec(${JSON.stringify(classifier)}, ns)\nprint(ns['changed_files']())`;
  const result = spawnSync('python3', ['-I', '-c', script], { encoding: 'utf8', env: { EVENT_NAME: 'pull_request', IS_DRAFT: 'true', REPOSITORY: 'o/r', PR_NUMBER: '1', API: 'http://127.0.0.1:9', TOKEN: 'x' } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'None');
  const push = spawnSync('python3', ['-I', '-c', script], { encoding: 'utf8', env: { EVENT_NAME: 'push', REPOSITORY: 'o/r', API: 'http://127.0.0.1:9', TOKEN: 'x' } });
  assert.equal(push.stdout.trim(), 'None', 'a push: full gate');
});

// Forgejo names a local reusable call workflow_call, so the classifier reads the event from the payload: an
// event-name test listed no files there and every Forgejo change ran the full gate (ci-draft-light, 2026-11-10).
// A push lists nothing, on either forge: main pushes keep the full run (coordinator ruling, 10 Nov 2026).
test('a Forgejo-called run is classified from its payload, not its event name, and a push is never classified', () => {
  const script = `import json
ns = {'__name__': 'test'}
exec(${JSON.stringify(classifier)}, ns)
seen = []
def fixed_diff(base, head):
    seen.append([base, head])
    return ['AGENTS.md']
ns['fixed_diff'] = fixed_diff
print(json.dumps({'files': ns['changed_files'](), 'seen': seen}))`;
  const run = env => {
    const r = spawnSync('python3', ['-I', '-c', script], { encoding: 'utf8', env: { REPOSITORY: 'o/r', API: 'x', TOKEN: 'x', BEFORE: '', HEAD: 'a'.repeat(40), BASE: 'b'.repeat(40), PR_NUMBER: '', IS_DRAFT: '', ...env } });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const before = 'b'.repeat(40);
  for (const event of ['pull_request', 'workflow_call']) {
    assert.deepEqual(run({ EVENT_NAME: event, PR_NUMBER: '7', IS_DRAFT: 'false' }), { files: ['AGENTS.md'], seen: [['b'.repeat(40), 'a'.repeat(40)]] }, event);
    assert.deepEqual(run({ EVENT_NAME: event, PR_NUMBER: '7', IS_DRAFT: 'true' }), { files: null, seen: [] }, `${event} Draft`);
  }
  for (const event of ['push', 'workflow_call']) {
    assert.deepEqual(run({ EVENT_NAME: event, BEFORE: before }), { files: null, seen: [] }, `${event} push: full gate`);
  }
  assert.doesNotMatch(classifier, /compare\//, 'no push listing to fall back on');
  assert.deepEqual(run({ EVENT_NAME: 'workflow_call' }), { files: null, seen: [] }, 'neither payload: full gate');
  assert.deepEqual(run({ EVENT_NAME: 'workflow_dispatch', BEFORE: before }), { files: null, seen: [] }, 'another event: full gate');
  assert.deepEqual(run({ EVENT_NAME: 'pull_request_target', PR_NUMBER: '7', IS_DRAFT: 'false' }), { files: null, seen: [] }, 'pull_request_target: full gate');
});

test('classification uses git data with both rename paths and refuses HTTP redirects', () => {
  assert.match(classifier, /"http.followRedirects=false"/);
  assert.match(classifier, /"diff", "--no-renames", "--name-only", "-z", bases\[0\], head/);
  assert.doesNotMatch(classifier, /pulls\/|urlopen/);
});

test('content markdown anywhere is never inert, so a content change runs the full gate', () => {
  for (const file of [
    'src/content/articles/a.md', 'src/content/pages/b.mdx', 'content/a.md', 'publications/fronts/content/a.md',
    'publications/fronts/src/content/b.mdx', 'apps/web/src/content/c.md', 'apps/web/README.md', 'packages/cms/docs/a.md',
    'public/llms.txt', 'src/pages/about.md', 'pages/index.mdx', 'articles/2026/a.md', 'a/docs/b.md',
  ]) {
    assert.equal(classify([file]).inert, 'false', file);
    assert.equal(classify(['AGENTS.md', file]).inert, 'false', `${file} beside an inert file`);
  }
});

test('older callers can still pass the retired StarwindUI input', () => {
  assert.match(workflow, /starwind-check:\n        type: boolean\n        default: false\n/);
  assert.doesNotMatch(workflow, /inputs\.starwind-check|scripts\/ci\/starwind-check\.mjs/);
});

test('fixed diff reads both rename paths and refuses divergent or out-of-depth commits', () => {
  const script = `
import os, pathlib, subprocess, sys, tempfile
ns = {"__name__": "test"}
exec(sys.stdin.read(), ns)
with tempfile.TemporaryDirectory() as directory:
    root = pathlib.Path(directory)
    source = root / "source.git"
    work = root / "work"
    def git(*args):
        return subprocess.check_output(["git", "-C", str(work), *args], text=True).strip()
    work.mkdir()
    git("init", "--quiet", "-b", "main")
    git("config", "user.name", "Fixture")
    git("config", "user.email", "fixture@example.invalid")
    (work / "old.md").write_text("rename fixture")
    git("add", "old.md")
    git("commit", "--quiet", "-m", "base")
    base = git("rev-parse", "HEAD")
    git("mv", "old.md", "new.md")
    git("commit", "--quiet", "-m", "rename")
    head = git("rev-parse", "HEAD")
    git("checkout", "--quiet", "-b", "side", base)
    git("commit", "--quiet", "--allow-empty", "-m", "diverge")
    side = git("rev-parse", "HEAD")
    git("checkout", "--quiet", "main")
    for i in range(65):
        git("commit", "--quiet", "--allow-empty", "-m", str(i))
    deep = git("rev-parse", "HEAD")
    git("clone", "--quiet", "--bare", ".", str(source))
    ns["repository_url"] = source.as_uri
    os.environ["TOKEN"] = "fixture"
    assert ns["fixed_diff"](base, head) == ["new.md", "old.md"]
    for first, last in [(side, head), (base, deep)]:
        try:
            ns["fixed_diff"](first, last)
        except (ValueError, subprocess.CalledProcessError):
            continue
        raise AssertionError("an unproved range returned a path listing")
`;
  const result = spawnSync('python3', ['-I', '-c', script], {
    input: classifier, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
  assert.equal(result.status, 0, result.stderr);
});
