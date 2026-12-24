import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CortxPlugin } from '@cortx/sdk';
import { validateExtensionAssets } from './extension-assets';

/** Local deployment code only. Content-address the entry; versioned imported modules retain Node's native identity. */
export async function loadExtensionModule(path: string) {
  try {
    if (/^[a-z][a-z0-9+.-]*:/i.test(path) && !isAbsolute(path)) throw new Error();
    const file = await realpath(resolve(path)), metadata = await stat(file);
    if (!metadata.isFile() || metadata.size > 8 * 1024 * 1024) throw new Error();
    const url = pathToFileURL(file);
    url.searchParams.set('ganyx', createHash('sha256').update(await readFile(file)).digest('hex'));
    const entry = await import(url.href);
    if (!Array.isArray(entry.default) || entry.default.length > 128) throw new Error();
    return { plugins: entry.default as readonly CortxPlugin[], assets: validateExtensionAssets(entry.webAssets ?? [], dirname(file)) };
  } catch { throw new Error('invalid_GANYX_EXTENSION_MODULE'); }
}
