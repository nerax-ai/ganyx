import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

const fail = () => { throw new Error('invalid_git_transport'); };
const strict = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));

function repositoryUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) fail();
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || value !== `${url.origin}${url.pathname}` ||
    !/^\/[A-Za-z0-9_~.-]+(?:\/[A-Za-z0-9_~.-]+)*$/.test(url.pathname) || url.pathname.split('/').some(part => part === '.' || part === '..')) fail();
  return value;
}

async function checkedFile(path, limit, secret) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) fail();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > limit || (secret && process.platform !== 'win32' &&
      ((info.mode & 0o077) !== 0 || info.uid !== process.getuid()))) fail();
    const content = await file.readFile();
    if (content.length > limit) fail();
    return content;
  } finally { await file.close(); }
}

/** Only the fixed Git subprocess receives this environment. Never merge it into workflow/check environments. */
export async function gitEnvironment(repository, options) {
  const env = { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: isAbsolute(repository) ? 'file' : new URL(repository).protocol.slice(0, -1),
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '', GIT_CONFIG_KEY_1: 'http.sslVerify', GIT_CONFIG_VALUE_1: 'true' };
  if (options === undefined) return env;
  if (!strict(options, ['credentialFile', 'caFile']) || !Object.keys(options).length) fail();
  repositoryUrl(repository);
  if (options.caFile !== undefined) {
    await checkedFile(options.caFile, 256_000, false);
    env.GIT_SSL_CAINFO = options.caFile;
  }
  if (options.credentialFile !== undefined) {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await checkedFile(options.credentialFile, 32_000, true)));
    if (!strict(value, ['repositories']) || !Array.isArray(value.repositories) || !value.repositories.length || value.repositories.length > 64) fail();
    const seen = new Set();
    for (const entry of value.repositories) {
      if (!strict(entry, ['repository', 'username', 'token']) || typeof entry.username !== 'string' || !entry.username.length || entry.username.length > 256 || /[:\x00-\x1f\x7f]/.test(entry.username) ||
        typeof entry.token !== 'string' || !entry.token.trim() || entry.token.length > 4096 || /[\x00-\x1f\x7f]/.test(entry.token)) fail();
      const url = repositoryUrl(entry.repository);
      if (seen.has(url)) fail();
      seen.add(url);
      // Match the complete repository first; Git's URL-scoped header alone is a path-prefix match.
      if (url === repository) {
        env.GIT_CONFIG_COUNT = '3';
        env.GIT_CONFIG_KEY_2 = `http.${url}.extraHeader`;
        env.GIT_CONFIG_VALUE_2 = `Authorization: Basic ${Buffer.from(`${entry.username}:${entry.token}`).toString('base64')}`;
      }
    }
  }
  return env;
}
