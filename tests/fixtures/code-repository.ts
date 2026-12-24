import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createProcessHandler } from '../../apps/server/src/worker-process';

const exec = promisify(execFile);
export const buggy = 'export const add = (a, b) => a - b;\n';
const patch = (file = 'add.mjs', replacement = 'a + b') => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-export const add = (a, b) => a - b;\n+export const add = (a, b) => ${replacement};\n`;
const scope = { ownerId: 'fixture-owner', sessionId: 'fixture-session', runId: 'fixture-run' };

export async function codeRepositoryFixture() {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-code-example-')), source = join(root, 'source'), remote = join(root, 'remote.git'), workspaces = join(root, 'workspaces');
  await mkdir(source); await mkdir(workspaces);
  const git = async (cwd: string, args: string[]) => (await exec('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-C', cwd, ...args],
    { env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } })).stdout.trim();
  await git(source, ['init', '-b', 'main']);
  await writeFile(join(source, 'add.mjs'), buggy); await writeFile(join(source, 'other.mjs'), buggy);
  await writeFile(join(source, 'check.mjs'), "import assert from 'node:assert/strict'; import {add} from './add.mjs'; assert.equal(add(2,3),5);\n");
  await git(source, ['add', '.']); await git(source, ['commit', '-m', 'fixture base']);
  const baseCommit = await git(source, ['rev-parse', 'HEAD']);
  await git(source, ['clone', '--bare', source, remote]);
  const policy = { repository: remote, baseBranch: 'main', baseCommit, editableFiles: ['add.mjs'], contextFiles: ['check.mjs'],
    checks: [{ name: 'arithmetic regression', file: process.execPath, args: ['check.mjs'] }] };
  const policyFile = join(root, 'policy.json'); await writeFile(policyFile, JSON.stringify(policy));
  const handler = (action: string) => createProcessHandler({ file: process.execPath, args: [resolve('deploy/code-workspace.mjs'), policyFile, action], workspaceRoot: workspaces, timeoutMs: 10_000 });
  const invoke = (action: string, input: unknown) => handler(action)(input, { scope, signal: new AbortController().signal });
  const refs = () => git(remote, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads']);
  return { root, source, remote, workspaces, policy, policyFile, git, handler, invoke, refs, baseCommit, patch,
    close: () => rm(root, { recursive: true, force: true }) };
}
