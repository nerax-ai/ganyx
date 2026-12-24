import { spawn, execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { WorkerCleanupError, type WorkerHandlerContext } from './worker-client';

const execFileAsync = promisify(execFile);

export interface ProcessHandlerOptions {
  file: string;
  args?: readonly string[];
  env?: Readonly<Record<string, string>>;
  workspaceRoot?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** Deployment-owned resources must be confirmed closed before deleting a mounted workspace. */
  cleanupResources?: (workspace: string) => Promise<void>;
}

/** Operator-owned argv only. User/model data is JSON stdin, never a shell/argv/environment template. */
export function createProcessHandler(options: ProcessHandlerOptions): (input: unknown, context: Pick<WorkerHandlerContext, 'scope' | 'signal'>) => Promise<unknown> {
  if (!['linux', 'darwin'].includes(process.platform)) throw new Error('worker_process_platform_unsupported');
  const { file } = options, args = [...options.args ?? []], env = { ...options.env }, workspaceRoot = options.workspaceRoot ?? tmpdir();
  const timeoutMs = options.timeoutMs ?? 60_000, maxOutputBytes = options.maxOutputBytes ?? 128_000, cleanup = options.cleanupResources;
  if (!isAbsolute(file) || file.includes('\0') || !isAbsolute(workspaceRoot) || workspaceRoot.includes('\0') ||
    args.some(value => typeof value !== 'string' || value.includes('\0')) || Buffer.byteLength(JSON.stringify(args)) > 64_000 ||
    Object.entries(env).some(([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || value.includes('\0')) || Buffer.byteLength(JSON.stringify(env)) > 64_000 ||
    !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000 || !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > 128_000 ||
    (cleanup !== undefined && typeof cleanup !== 'function')) throw new Error('invalid_worker_process_options');
  return async (input, context) => {
    context.signal.throwIfAborted();
    const encoded = JSON.stringify({ input, scope: context.scope });
    if (Buffer.byteLength(encoded) > 129_000) throw new Error('worker_process_input_limit');
    await mkdir(workspaceRoot, { recursive: true, mode: 0o700 });
    const cwd = await mkdtemp(join(workspaceRoot, 'ganyx-cli-'));
    let resourceCleanup: Promise<void> | undefined;
    const cleanupResources = () => resourceCleanup ??= Promise.resolve().then(() => cleanup?.(cwd)).catch(() => { throw new WorkerCleanupError(); });
    let child: ReturnType<typeof spawn>;
    try {
      context.signal.throwIfAborted();
      child = spawn(file, args, { cwd, env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) { await cleanupResources(); await rm(cwd, { recursive: true, force: true }); throw error; }
    const stdout: Buffer[] = [];
    let size = 0, code: number | null = null, failure: Error | undefined, closed = false, delivered = false, cleaned = false;
    let wake!: () => void;
    const finished = new Promise<void>(resolve => { wake = resolve; });
    const fail = (value: string) => { failure ??= new Error(value); wake(); };
    const abort = () => fail('worker_process_cancelled');
    const timer = setTimeout(() => fail('worker_process_timeout'), timeoutMs);
    context.signal.addEventListener('abort', abort, { once: true });
    const receive = (chunk: Buffer, keep: boolean) => {
      size += chunk.length;
      if (size > maxOutputBytes) fail('worker_process_output_limit');
      else if (keep) stdout.push(chunk);
    };
    child.stdout!.on('data', (chunk: Buffer) => receive(chunk, true));
    child.stderr!.on('data', (chunk: Buffer) => receive(chunk, false));
    child.stdout!.on('error', () => fail('worker_process_failed'));
    child.stderr!.on('error', () => fail('worker_process_failed'));
    child.once('error', () => fail('worker_process_failed'));
    child.once('exit', value => { code = value; wake(); });
    child.once('close', () => { closed = true; wake(); });
    child.stdin!.once('error', () => fail('worker_process_input_failed'));
    child.stdin!.once('finish', () => { delivered = true; });
    child.stdin!.end(encoded);
    if (context.signal.aborted) abort();
    try {
      await finished;
      if (child.pid) await cleanupGroup(child.pid);
      for (let n = 0; !closed && n < 50; n++) await delay(10);
      if (!closed) throw new WorkerCleanupError();
      await cleanupResources();
      cleaned = true;
      if (failure) throw failure;
      if (code !== 0 || !delivered) throw new Error('worker_process_failed');
      try { return JSON.parse(Buffer.concat(stdout).toString('utf8')) as unknown; }
      catch { throw new Error('worker_process_invalid_output'); }
    } finally {
      clearTimeout(timer); context.signal.removeEventListener('abort', abort);
      child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy();
      await cleanupResources();
      if (cleaned) {
        try { await rm(cwd, { recursive: true, force: true }); }
        catch { throw new WorkerCleanupError(); }
      }
    }
  };
}

async function groupAlive(pid: number) {
  try {
    process.kill(-pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw new WorkerCleanupError();
  }
  try {
    // A zombie cannot execute; Linux PID 1 may reap it later. An inspection failure is not proof of exit.
    const { stdout } = await execFileAsync('/bin/ps', ['-eo', 'pgid=,stat='], { timeout: 1000, maxBuffer: 4_000_000, env: { LC_ALL: 'C' } });
    return stdout.split('\n').some(line => { const [group, state] = line.trim().split(/\s+/); return Number(group) === pid && state && !state.startsWith('Z'); });
  } catch { throw new WorkerCleanupError(); }
}

async function cleanupGroup(pid: number) {
  for (const [signal, graceMs] of [['SIGTERM', 100], ['SIGKILL', 1000]] as const) {
    if (!(await groupAlive(pid))) return;
    try { process.kill(-pid, signal); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH' && await groupAlive(pid)) throw new WorkerCleanupError(); }
    const deadline = performance.now() + graceMs;
    do { await delay(20); if (!(await groupAlive(pid))) return; } while (performance.now() < deadline);
  }
  throw new WorkerCleanupError();
}
