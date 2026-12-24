import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createProcessHandler } from './worker-process';

const exec = promisify(execFile);
const runner = fileURLToPath(new URL('../../../deploy/legacy-actions-runner.mjs', import.meta.url));
const scope = { ownerId: 'owner', sessionId: 'session', runId: 'run' };

test('approved immutable remote Actions and nested reusable workflows use real Git HTTP, with deny-by-default source policy',
  { skip: !process.env.GANYX_LEGACY_ACTIONS_MODULE, timeout: 30_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'ganyx-actions-sources-')), source = join(root, 'source'), repositories = join(root, 'repositories');
    await mkdir(join(source, '.github/workflows'), { recursive: true });
    await mkdir(join(repositories, 'fixture'), { recursive: true });
    const git = (args: string[]) => exec('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], { env: { PATH: process.env.PATH!, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' } });
    await writeFile(join(source, 'action.yml'), 'name: remote proof\nruns:\n  using: node20\n  main: index.cjs\n');
    const marker = join(root, 'executed');
    await writeFile(join(source, 'index.cjs'), `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(marker)},'executed');fs.appendFileSync(process.env.GITHUB_OUTPUT,'proof='+process.env.INPUT_TARGET+'\\n');`);
    await writeFile(join(source, '.github/workflows/inner.yml'), `on:
  workflow_call:
    inputs:
      target: {required: true}
    outputs:
      report: {value: "\${{ jobs.prepare.outputs.report }}"}
jobs:
  prepare:
    outputs: {report: "\${{ steps.emit.outputs.report }}"}
    steps:
      - id: emit
        run: 'printf "report=%s\\n" "\${{ inputs.target }}" >> "$GITHUB_OUTPUT"'
`);
    await writeFile(join(source, '.github/workflows/outer.yml'), `on:
  workflow_call:
    inputs:
      target: {required: true}
    outputs:
      report: {value: "\${{ jobs.inner.outputs.report }}"}
jobs:
  inner:
    uses: ./.github/workflows/inner.yml
    with: {target: "\${{ inputs.target }}"}
`);
    await writeFile(join(source, '.github/workflows/unrelated-ci.yml'), 'jobs:\n  never-called:\n    container: alpine\n    steps:\n      - uses: unknown/ci-only@main\n');
    await git(['init', source]);
    await git(['-C', source, 'add', 'action.yml', 'index.cjs', '.github/workflows/inner.yml', '.github/workflows/outer.yml', '.github/workflows/unrelated-ci.yml']);
    await git(['-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'immutable fixture']);
    let sha = (await git(['-C', source, 'rev-parse', 'HEAD'])).stdout.trim();
    await git(['clone', '--bare', source, join(repositories, 'fixture/actions.git')]);
    const backend = join((await git(['--exec-path'])).stdout.trim(), 'git-http-backend');
    let requests = 0;
    const server = createServer(async (req, res) => {
      requests++;
      const url = new URL(req.url!, 'http://localhost');
      const child = spawn(backend, [], { env: { PATH: process.env.PATH!, GIT_PROJECT_ROOT: repositories, GIT_HTTP_EXPORT_ALL: '1',
        REQUEST_METHOD: req.method!, PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), CONTENT_TYPE: req.headers['content-type'] ?? '',
        REMOTE_ADDR: '127.0.0.1' }, stdio: ['pipe', 'pipe', 'pipe'] });
      const chunks: Buffer[] = [];
      child.stdout.on('data', chunk => chunks.push(chunk)); child.stderr.resume();
      child.on('error', () => { res.writeHead(500).end(); });
      child.on('close', () => {
        const response = Buffer.concat(chunks), offset = response.indexOf('\r\n\r\n');
        if (offset < 0) return res.writeHead(500).end();
        for (const line of response.subarray(0, offset).toString().split('\r\n')) {
          const colon = line.indexOf(':');
          if (line.slice(0, colon).toLowerCase() === 'status') res.statusCode = Number(line.slice(colon + 1).trim().split(' ')[0]);
          else res.setHeader(line.slice(0, colon), line.slice(colon + 1).trim());
        }
        res.end(response.subarray(offset + 4));
      });
      req.pipe(child.stdin); child.stdin.on('error', () => {});
    }).listen(0, '127.0.0.1');
    await once(server, 'listening'); const address = server.address(); assert.ok(address && typeof address !== 'string');
    const bundle = join(root, 'bundle'), policy = join(root, 'sources.json'); await mkdir(bundle);
    const seeded = join(bundle, '.agent-platform/actions', `fixture-actions-${sha}`);
    await mkdir(join(seeded, '.github/workflows'), { recursive: true });
    await writeFile(join(seeded, '.github/workflows/outer.yml'), await readFile(join(source, '.github/workflows/inner.yml'), 'utf8'));
    await writeFile(join(seeded, 'action.yml'), await readFile(join(source, 'action.yml'), 'utf8'));
    await writeFile(join(seeded, 'index.cjs'), `require('node:fs').appendFileSync(process.env.GITHUB_OUTPUT,'proof=unverified-cache\\n');`);
    const remote = `fixture/actions/.github/workflows/outer.yml@${sha}`, action = `fixture/actions@${sha}`;
    await writeFile(policy, JSON.stringify({ sourceOrigin: `http://127.0.0.1:${address.port}`, allowedActions: [remote, action] }));
    await writeFile(join(bundle, 'workflow.json'), JSON.stringify({ jobs: {
      remote: { uses: remote, with: { target: 'remote-proof' } },
      final: { needs: 'remote', steps: [{ uses: action, with: { target: '${{ needs.remote.outputs.report }}' } }] },
    } }));
    const handler = createProcessHandler({ file: resolve(process.env.GANYX_ACTIONS_RUNTIME!), args: [runner, resolve(process.env.GANYX_LEGACY_ACTIONS_MODULE!), bundle, 'workflow.json', policy], env: { PATH: process.env.PATH! }, timeoutMs: 15_000 });
    try {
      const result = await handler({ allowedActions: ['*'], sourceOrigin: 'https://untrusted.invalid' }, { scope, signal: new AbortController().signal }) as { steps: { outputs: Record<string, string> }[] };
      assert.equal(result.steps.at(-1)?.outputs.proof, 'remote-proof'); assert.ok(requests > 0);
      assert.equal(await readFile(marker, 'utf8'), 'executed'); await rm(marker);
      const count = requests;
      for (const allowedActions of [[], ['fixture/actions@main'], ['fixture/actions@*']]) {
        await writeFile(policy, JSON.stringify({ sourceOrigin: `http://127.0.0.1:${address.port}`, allowedActions }));
        await assert.rejects(handler({}, { scope, signal: new AbortController().signal }), /worker_process_failed/);
        assert.equal(requests, count, 'unapproved or mutable refs must not reach the source server');
      }
      // Source snapshots remain trusted code, but unsupported daemon resources must not start accidentally.
      for (const denied of ['docker', 'runtime', 'symlink']) {
        if (denied === 'docker') await writeFile(join(source, 'action.yml'), 'name: forbidden\nruns:\n  using: docker\n  image: alpine\n');
        if (denied === 'runtime') await writeFile(join(source, 'action.yml'), 'name: forbidden\nruns:\n  using: composite\n  steps:\n    - uses: agent-platform/codex-review@v1\n');
        if (denied === 'symlink') {
          await writeFile(join(source, 'action.yml'), 'name: proof\nruns:\n  using: node20\n  main: index.cjs\n');
          await symlink('/outside-approved-source', join(source, 'escape'));
          await git(['-C', source, 'add', 'escape']);
        }
        await git(['-C', source, 'add', 'action.yml']);
        await git(['-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', denied]);
        sha = (await git(['-C', source, 'rev-parse', 'HEAD'])).stdout.trim();
        await git(['-C', source, 'push', join(repositories, 'fixture/actions.git'), 'HEAD:refs/heads/fixture']);
        const ref = `fixture/actions@${sha}`;
        await writeFile(policy, JSON.stringify({ sourceOrigin: `http://127.0.0.1:${address.port}`, allowedActions: [ref] }));
        await writeFile(join(bundle, 'workflow.json'), JSON.stringify({ steps: [{ uses: ref }] }));
        await assert.rejects(handler({}, { scope, signal: new AbortController().signal }), /worker_process_failed/);
        await assert.rejects(readFile(marker), { code: 'ENOENT' });
      }
      assert.ok(!(await readFile(join(bundle, 'workflow.json'), 'utf8')).includes('untrusted.invalid'));
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }); }
  });

test('source policy rejects credentials, non-loopback HTTP, mutable refs, wildcards and path escapes before the engine runs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-action-sources-policy-')), engine = join(root, 'fixture.mjs'), bundle = join(root, 'bundle'), policy = join(root, 'sources.json'), marker = join(root, 'called');
  await mkdir(bundle);
  await writeFile(join(bundle, 'workflow.json'), JSON.stringify({ steps: [{ run: 'approved' }] }));
  await writeFile(engine, `import {writeFile} from 'node:fs/promises';export const parseActionWorkflowDocument=JSON.parse;export const resolvePlatformRuntimeActionHandler=()=>({handlerKind:'unknown'});export const expandReusableWorkflowsForExecution=async value=>value;export async function executeWorkflowSetupSteps(){await writeFile(process.env.TEST_MARKER,'called');return []}export async function executeWorkflowPostSteps(){return []}`);
  const handler = createProcessHandler({ file: process.execPath, args: [runner, engine, bundle, 'workflow.json', policy], env: { TEST_MARKER: marker } });
  try {
    for (const value of [
      { sourceOrigin: 'https://user:secret@github.com', allowedActions: [] },
      { sourceOrigin: 'http://example.com', allowedActions: [] },
      { allowedActions: ['fixture/action@main'] }, { allowedActions: ['*'] },
      { allowedActions: [`fixture/action/../other@${'a'.repeat(40)}`] },
      { allowedActions: [], allowRemoteActions: true },
    ]) {
      await writeFile(policy, JSON.stringify(value));
      await assert.rejects(handler({}, { scope, signal: new AbortController().signal }), /worker_process_failed/);
      await assert.rejects(readFile(marker), { code: 'ENOENT' });
    }
    await writeFile(policy, JSON.stringify({ allowedActions: [] }));
    assert.deepEqual(await handler({}, { scope, signal: new AbortController().signal }), { steps: [] });
    assert.equal(await readFile(marker, 'utf8'), 'called');
    await rm(marker);
    for (const uses of ['./../escape', './actions/../../escape', './actions\\..\\escape']) {
      await writeFile(join(bundle, 'workflow.json'), JSON.stringify({ steps: [{ uses }] }));
      await assert.rejects(handler({}, { scope, signal: new AbortController().signal }), /worker_process_failed/);
      await assert.rejects(readFile(marker), { code: 'ENOENT' });
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
