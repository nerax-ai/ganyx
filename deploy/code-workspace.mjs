import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { gitEnvironment } from './git-transport.mjs';

const exec = promisify(execFile);
const fail = code => { throw new Error(code); };
const strict = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const paths = value => Array.isArray(value) && value.length <= 32 && new Set(value).size === value.length && value.every(path =>
  typeof path === 'string' && path.length <= 256 && path.split('/').every(part => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(part) && part !== '.git'));
const command = value => strict(value, ['name', 'file', 'args']) && typeof value.name === 'string' && value.name.length > 0 && value.name.length <= 128 &&
  typeof value.file === 'string' && isAbsolute(value.file) && !value.file.includes('\0') && Array.isArray(value.args) && value.args.length <= 32 && value.args.every(arg => typeof arg === 'string' && arg.length <= 2048 && !arg.includes('\0'));

async function run() {
  const [policyFile, action, ...extra] = process.argv.slice(2);
  if (extra.length || !policyFile || !isAbsolute(policyFile) || !['inspect_code', 'test_and_push_patch'].includes(action)) fail('invalid_code_workspace_options');
  const policyInfo = await lstat(policyFile);
  if (!policyInfo.isFile() || policyInfo.size > 32_000) fail('invalid_code_workspace_policy');
  const policy = JSON.parse(await readFile(policyFile, 'utf8'));
  if (!strict(policy, ['repository', 'baseBranch', 'baseCommit', 'editableFiles', 'contextFiles', 'checks', 'git']) || !sha(policy.baseCommit) ||
    typeof policy.baseBranch !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9/_-]{0,127}$/.test(policy.baseBranch) ||
    !paths(policy.editableFiles) || !policy.editableFiles.length || !paths(policy.contextFiles ?? []) ||
    !Array.isArray(policy.checks) || !policy.checks.length || policy.checks.length > 8 || !policy.checks.every(command)) fail('invalid_code_workspace_policy');
  if (typeof policy.repository !== 'string' || policy.repository.includes('\0')) fail('invalid_code_workspace_repository');
  if (isAbsolute(policy.repository)) {
    if (!(await lstat(policy.repository)).isDirectory()) fail('invalid_code_workspace_repository');
  } else {
    const url = new URL(policy.repository);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) fail('invalid_code_workspace_repository');
  }
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) { raw += chunk; if (Buffer.byteLength(raw) > 129_000) fail('code_workspace_input_limit'); }
  const request = JSON.parse(raw), input = request.input;
  if (!strict(input, action === 'inspect_code' ? [] : ['baseCommit', 'patch']) || (action !== 'inspect_code' &&
    (input.baseCommit !== policy.baseCommit || typeof input.patch !== 'string' || !input.patch.length || Buffer.byteLength(input.patch) > 64_000))) fail('invalid_code_workspace_input');

  const work = join(process.cwd(), 'repository'), env = await gitEnvironment(policy.repository, policy.git);
  await mkdir(work, { mode: 0o700 });
  const git = async args => (await exec('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', '-c', 'http.followRedirects=false', '-c', 'protocol.ext.allow=never', '-C', work, ...args], { env, timeout: 30_000, maxBuffer: 128_000 })).stdout;
  await git(['init', '--template=']);
  await git(['fetch', '--no-tags', '--no-recurse-submodules', '--depth=1', '--', policy.repository, `refs/heads/${policy.baseBranch}`]);
  if ((await git(['rev-parse', 'FETCH_HEAD'])).trim() !== policy.baseCommit) fail('code_workspace_base_changed');
  await git(['checkout', '--detach', 'FETCH_HEAD']);
  let entries = 0, bytes = 0;
  const inspect = async path => {
    const info = await lstat(path);
    if ((!info.isDirectory() && !info.isFile()) || ++entries > 8192 || (bytes += info.size) > 64_000_000) fail('code_workspace_source_limit');
    if (info.isDirectory()) for (const entry of await readdir(path)) if (entry !== '.git') await inspect(join(path, entry));
  };
  await inspect(work);
  if (action === 'inspect_code') {
    const files = Object.create(null); let size = 0;
    for (const path of new Set([...policy.editableFiles, ...policy.contextFiles ?? []])) {
      const content = await readFile(join(work, path)); size += content.length;
      if (size > 48_000 || content.includes(0)) fail('code_workspace_context_limit');
      files[path] = new TextDecoder('utf-8', { fatal: true }).decode(content);
    }
    return { baseCommit: policy.baseCommit, baseBranch: policy.baseBranch, files };
  }
  const patchFile = join(process.cwd(), 'approved.patch'); await writeFile(patchFile, input.patch, { mode: 0o600 });
  await git(['apply', '--index', '--whitespace=error', '--', patchFile]);
  const changed = (await git(['diff', '--cached', '--name-only', '-z'])).split('\0').filter(Boolean);
  if (!changed.length || changed.some(path => !policy.editableFiles.includes(path)) || (await git(['diff', '--cached', '--summary'])).trim()) fail('code_workspace_patch_scope');
  const staged = await git(['diff', '--cached', '--binary', '--no-ext-diff']);
  const checks = [];
  for (const check of policy.checks) {
    let exitCode = 0, stdout = '', stderr = '';
    try { ({ stdout, stderr } = await exec(check.file, check.args, { cwd: work, env: { PATH: '/usr/bin:/bin' }, timeout: 30_000, maxBuffer: 64_000 })); }
    catch (error) { if (!Number.isInteger(error.code) || error.killed) fail('code_workspace_check_failed'); exitCode = error.code; stdout = error.stdout ?? ''; stderr = error.stderr ?? ''; }
    checks.push({ name: check.name, exitCode, output: `${stdout}${stderr}`.replaceAll(work, '<workspace>').slice(0, 4000) });
    if (exitCode !== 0) return { status: 'tests_failed', baseCommit: policy.baseCommit, branch: null, commit: null, checks };
  }
  if ((await git(['rev-parse', 'HEAD'])).trim() !== policy.baseCommit || (await git(['diff', '--cached', '--binary', '--no-ext-diff'])) !== staged ||
    (await git(['diff', '--no-ext-diff'])).trim() || (await git(['ls-files', '--others', '--exclude-standard'])).trim()) fail('code_workspace_checks_changed_source');
  await git(['-c', 'user.name=Ganyx Worker', '-c', 'user.email=ganyx@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'Ganyx: apply approved patch']);
  const commit = (await git(['rev-parse', 'HEAD'])).trim(), branch = `ganyx/${randomUUID()}`, ref = `refs/heads/${branch}`;
  // Empty expected ref is a create-only CAS, NOT permission to overwrite or force-update an existing branch.
  await git(['push', '--porcelain', `--force-with-lease=${ref}:`, '--', policy.repository, `HEAD:${ref}`]);
  return { status: 'pushed', baseCommit: policy.baseCommit, branch, commit, checks };
}

try { process.stdout.write(JSON.stringify(await run())); }
catch { process.stderr.write('code_workspace_failed\n'); process.exitCode = 1; }
