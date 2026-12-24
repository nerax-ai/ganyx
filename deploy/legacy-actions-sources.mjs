import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readdir, readFile } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { gitEnvironment } from './git-transport.mjs';

const exec = promisify(execFile);

/** Deployment-only policy. No model/input fields participate in code admission. */
export async function createActionSources(engine, workdir, policyFile, docker = false) {
  const image = value => typeof value === 'string' && /^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/.test(value) &&
    !value.includes('//') && value.split('/').every(part => part !== '.' && part !== '..');
  let sourceOrigin = 'https://github.com', allowedActions = [], transport;
  if (policyFile !== undefined) {
    if (!isAbsolute(policyFile) || (await lstat(policyFile)).size > 32_000) throw new Error('invalid_action_sources');
    const policy = JSON.parse(await readFile(policyFile, 'utf8'));
    if (!policy || typeof policy !== 'object' || Object.keys(policy).some(key => !['sourceOrigin', 'allowedActions', 'git'].includes(key))) throw new Error('invalid_action_sources');
    sourceOrigin = policy.sourceOrigin ?? sourceOrigin; allowedActions = policy.allowedActions;
    transport = policy.git;
  }
  const url = new URL(sourceOrigin);
  if (sourceOrigin !== url.origin || url.username || url.password || !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1')) ||
    !Array.isArray(allowedActions) || allowedActions.length > 64 || new Set(allowedActions).size !== allowedActions.length || allowedActions.some(value => {
      if (typeof value !== 'string' || value.length > 1024) return true;
      if (docker && value.startsWith('docker://')) return !image(value.slice(9));
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}(?:\/[A-Za-z0-9_.-]+)*@[a-f0-9]{40}$/.test(value)) return true;
      return value.split('@')[0].split('/').some(part => part === '.' || part === '..');
    })) throw new Error('invalid_action_sources');
  const allowed = new Set(allowedActions);
  const actionCacheDir = allowed.size ? await mkdtemp(join(workdir, '.ganyx-sources-')) : undefined;
  const check = value => {
    if (!value || typeof value !== 'object') return;
    if (value.uses !== undefined) {
      if (typeof value.uses !== 'string') throw new Error('unsupported_action');
      const local = value.uses.startsWith('./') && !value.uses.includes('\0') && !value.uses.includes('\\') &&
        value.uses.slice(2).split('/').every(part => part && part !== '.' && part !== '..');
      if ((!local && !allowed.has(value.uses)) || engine.resolvePlatformRuntimeActionHandler(value).handlerKind === 'runtime') throw new Error('unsupported_action');
    }
    if (value.container !== undefined) {
      if (!docker || !image(typeof value.container === 'string' ? value.container : value.container?.image)) throw new Error('unsupported_action');
    }
    if (value.services !== undefined && (!docker || !value.services || typeof value.services !== 'object' ||
      Object.values(value.services).some(service => !image(service?.image)))) throw new Error('unsupported_action');
    if (value.runs?.using === 'docker') {
      const source = value.runs.image;
      if (!docker || typeof source !== 'string' || (source.startsWith('docker://') ? !image(source.slice(9)) :
        !source || isAbsolute(source) || source.includes('\0') || source.includes('\\') || source.split('/').some(part => !part || part === '.' || part === '..'))) throw new Error('unsupported_action');
    }
    for (const child of Object.values(value)) check(child);
  };
  const inspect = async root => {
    let files = 0, bytes = 0;
    const walk = async path => {
      const info = await lstat(path);
      if ((!info.isFile() && !info.isDirectory()) || ++files > 8192 || (bytes += info.size) > 64_000_000) throw new Error('action_source_limit');
      if (info.isDirectory()) {
        for (const entry of await readdir(path)) if (entry !== '.git') await walk(join(path, entry));
      } else if (/[/\\]action\.ya?ml$/.test(path)) {
        check(engine.parseActionWorkflowDocument(await readFile(path, 'utf8')));
      }
    };
    await walk(root);
  };
  const fetchRemoteAction = async (reference, targetDir) => {
    if (!actionCacheDir || !allowed.has(reference.original) || !isAbsolute(targetDir) || relative(actionCacheDir, targetDir).startsWith('..') || isAbsolute(relative(actionCacheDir, targetDir))) throw new Error('unapproved_action_source');
    await mkdir(targetDir, { recursive: true, mode: 0o700 });
    const repository = `${sourceOrigin}/${reference.owner}/${reference.repo}.git`, env = await gitEnvironment(repository, transport);
    const git = args => exec('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.file.allow=never', '-c', 'protocol.ext.allow=never', '-c', 'http.followRedirects=false', '-C', targetDir, ...args], {
      env,
      timeout: 30_000, maxBuffer: 64_000,
    });
    await git(['init', '--template=']);
    await git(['remote', 'add', 'origin', repository]);
    await git(['fetch', '--depth', '1', 'origin', reference.ref]);
    await git(['checkout', '--detach', 'FETCH_HEAD']);
    if ((await git(['rev-parse', 'HEAD'])).stdout.trim() !== reference.ref) throw new Error('action_commit_mismatch');
    await inspect(targetDir);
  };
  return { check, inspect, resolver: { workspaceRoot: workdir, actionCacheDir, allowRemoteActions: allowed.size > 0, allowedActions, fetchRemoteAction } };
}
