import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const gate = readFileSync(new URL('../workflows/ci-gate.yml', import.meta.url), 'utf8');
const scan = gate.split('      - name: Grype vulnerability scan\n')[1].split('        run: |\n')[1]
  .split(/^  \S/m)[0].replace(/^ {10}/gm, '');

test('requirements changes run both scans under base policy and compare version and ecosystem', t => {
  const root = mkdtempSync(join(tmpdir(), 'grype-policy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(repo, '.grype.yaml'), 'base policy\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'requirements.txt'), 'example==2\n');
  git('add', 'requirements.txt');
  git('commit', '-qm', 'requirements');
  // Untracked or working-tree policy at the scan target must have no effect.
  writeFileSync(join(repo, '.grype.yaml'), 'candidate policy\n');
  const fake = join(root, 'grype');
  writeFileSync(fake, `#!/bin/bash
set -eu
[ "$(cat .grype.yaml)" = 'base policy' ] || exit 3
if [ "$1" = db ]; then exit 0; fi
tree="\${1#dir:}"
version=1
ecosystem=pypi
if [ -f "$tree/requirements.txt" ]; then
  version="$HEAD_VERSION"
  ecosystem="$HEAD_TYPE"
fi
for arg in "$@"; do
  case "$arg" in
    json=*) jq -n --arg version "$version" --arg eco "$ecosystem" '{matches:[{vulnerability:{id:"test",severity:"High"},artifact:{name:"example",version:$version,type:$eco}}]}' >"\${arg#json=}" ;;
  esac
done
exit 2
`);
  chmodSync(fake, 0o755);
  for (const [version, ecosystem, introduced] of [['1', 'pypi', false], ['2', 'pypi', true], ['1', 'npm', true]]) {
    const run = spawnSync('bash', ['-c', scan], { cwd: repo, encoding: 'utf8', env: {
      PATH: root + ':' + process.env.PATH, RUNNER_TEMP: root, EVENT_NAME: 'pull_request',
      PR_BASE: base, PR_HEAD: git('rev-parse', 'HEAD'), HEAD_VERSION: version, HEAD_TYPE: ecosystem,
    } });
    assert.equal(run.status, introduced ? 1 : 0, run.stderr + run.stdout);
    assert.ok(run.stdout.includes('compared with the merge base'), run.stdout);
    assert.ok(run.stdout.includes('Introduced by this pull request (' + Number(introduced) + ')'), run.stdout);
  }
});
