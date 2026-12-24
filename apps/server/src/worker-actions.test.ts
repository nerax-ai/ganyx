import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProcessHandler } from './worker-process';

const runner = fileURLToPath(new URL('../../../deploy/legacy-actions-runner.mjs', import.meta.url));
const scope = { ownerId: 'owner', sessionId: 'session', runId: 'run' };

test('the legacy Actions adapter admits approved structure and rejects external resources before invoking the engine (admission fixture)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-actions-policy-')), bundle = join(root, 'bundle'), engine = join(root, 'fixture-engine.mjs'), marker = join(root, 'executed');
  await mkdir(bundle);
  await writeFile(engine, `import {writeFile} from 'node:fs/promises';
    export const parseActionWorkflowDocument=JSON.parse;
    export const expandReusableWorkflowsForExecution=async value=>value;
    export const actionWorkflowStepContexts=value=>value.jobs?[{step:{run:'test'},jobContainer:value.jobs.test.container}]:value.steps.map(step=>({step}));
    export const resolvePlatformRuntimeActionHandler=step=>({handlerKind:step.uses==='agent-platform/codex-review@v1'?'runtime':'unknown'});
    export async function executeWorkflowSetupSteps(){await writeFile(process.env.TEST_ENGINE_MARKER,'called');return []}
    export async function executeWorkflowPostSteps(){return []}
  `);
  try {
    const handler = createProcessHandler({ file: process.execPath, args: [runner, engine, bundle, 'workflow.json'], env: { TEST_ENGINE_MARKER: marker } });
    for (const workflow of [
      { steps: [{ uses: 'actions/checkout@v4' }] },
      { steps: [{ uses: 'agent-platform/codex-review@v1' }] },
      { jobs: { test: { container: { image: 'unapproved' }, steps: [{ run: 'echo test' }] } } },
    ]) {
      await writeFile(join(bundle, 'workflow.json'), JSON.stringify(workflow));
      await assert.rejects(handler({}, { scope, signal: new AbortController().signal }), /worker_process_failed/);
      await assert.rejects(readFile(marker), { code: 'ENOENT' });
    }
    await writeFile(join(bundle, 'workflow.json'), JSON.stringify({ steps: [{ run: 'approved by operator' }] }));
    assert.deepEqual(await handler({}, { scope, signal: new AbortController().signal }), { steps: [] });
    assert.equal(await readFile(marker, 'utf8'), 'called');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the optional real legacy Actions engine runs approved host steps, outputs, conditions and a local composite without changing Cortx execution', { skip: !process.env.GANYX_LEGACY_ACTIONS_MODULE, timeout: 15_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-actions-real-')), bundle = join(root, 'bundle');
  await mkdir(join(bundle, 'actions/check'), { recursive: true });
  await writeFile(join(bundle, 'actions/check/action.yml'), `name: check
outputs:
  checked:
    value: \${{ steps.inner.outputs.checked }}
runs:
  using: composite
  steps:
    - id: inner
      shell: sh
      run: 'test -f "$GANYX_INPUT_FILE"; printf "checked=yes\\n" >> "$GITHUB_OUTPUT"'
`);
  await writeFile(join(bundle, 'inspect.mjs'), `import {readFileSync,appendFileSync} from 'node:fs';
    const {input,scope}=JSON.parse(readFileSync(process.env.GANYX_INPUT_FILE,'utf8'));
    if(scope.ownerId!==process.env.GANYX_OWNER_ID||scope.runId!==process.env.GANYX_RUN_ID)process.exit(3);
    appendFileSync(process.env.GITHUB_OUTPUT,'echo='+JSON.stringify(input)+'\\n');
  `);
  await writeFile(join(bundle, 'workflow.json'), JSON.stringify({ steps: [
    { id: 'prepare', run: 'printf "answer=ready\\n" >> "$GITHUB_OUTPUT"' },
    { id: 'condition', if: "steps.prepare.outputs.answer == 'ready'", run: 'test "$GANYX_OWNER_ID" = owner' },
    { id: 'local', uses: './actions/check' },
    { id: 'read', run: 'node inspect.mjs' },
  ] }));
  try {
    const handler = createProcessHandler({ file: resolve(process.env.GANYX_ACTIONS_RUNTIME!), args: [runner, resolve(process.env.GANYX_LEGACY_ACTIONS_MODULE!), bundle, 'workflow.json'],
      env: { PATH: process.env.PATH! }, timeoutMs: 10_000 });
    const input = { prompt: '$(touch injected); `uname`', workflow: { steps: [{ run: 'untrusted override' }] } };
    const result = await handler(input, { scope, signal: new AbortController().signal }) as { steps: { status: string; outputs: Record<string, string> }[] };
    assert.equal(result.steps.length, 4); assert.ok(result.steps.every(step => step.status === 'completed'));
    assert.equal(result.steps[0]?.outputs.answer, 'ready');
    assert.equal(result.steps[2]?.outputs.checked, 'yes');
    assert.deepEqual(JSON.parse(result.steps[3]!.outputs.echo!), input);

    await mkdir(join(bundle, 'actions/lifecycle'));
    await writeFile(join(bundle, 'actions/lifecycle/action.yml'), 'name: lifecycle\nruns:\n  using: node20\n  pre: pre.cjs\n  main: main.cjs\n  post: post.cjs\n');
    await writeFile(join(bundle, 'actions/lifecycle/pre.cjs'), `require('node:fs').appendFileSync(process.env.GITHUB_STATE,'tag=pre\\n');`);
    await writeFile(join(bundle, 'actions/lifecycle/main.cjs'), `if(process.env.STATE_tag!=='pre')process.exit(3);require('node:fs').appendFileSync(process.env.GITHUB_STATE,'proof=main\\n');`);
    await writeFile(join(bundle, 'actions/lifecycle/post.cjs'), `if(process.env.STATE_tag!=='pre'||process.env.STATE_proof!=='main')process.exit(4);require('node:fs').appendFileSync(process.env.GITHUB_OUTPUT,'lifecycle=closed\\n');`);
    await writeFile(join(bundle, 'workflow.json'), JSON.stringify({ jobs: {
      build: { strategy: { matrix: { target: ['a', 'b'] } }, outputs: { target: '${{ steps.emit.outputs.target }}' },
        steps: [{ id: 'emit', run: 'printf "target=${{ matrix.target }}\\n" >> "$GITHUB_OUTPUT"' }] },
      check: { needs: 'build', if: "${{ needs.build.result == 'success' }}", steps: [{ run: 'printf "needs=${{ needs.build.outputs.target }}\\n" >> "$GITHUB_OUTPUT"' }] },
      lifecycle: { needs: 'check', steps: [{ uses: './actions/lifecycle' }] },
    } }));
    const jobs = await handler({}, { scope, signal: new AbortController().signal }) as typeof result;
    assert.equal(jobs.steps.length, 5); assert.ok(jobs.steps.every(step => step.status === 'completed'));
    assert.deepEqual(jobs.steps.filter(step => step.outputs.target).map(step => step.outputs.target), ['a', 'b']);
    assert.ok(['a', 'b'].includes(jobs.steps.find(step => step.outputs.needs)!.outputs.needs!));
    assert.equal(jobs.steps.at(-1)?.outputs.lifecycle, 'closed', 'registered JS post hooks finish before the Worker acknowledges');
  } finally { await rm(root, { recursive: true, force: true }); }
});
