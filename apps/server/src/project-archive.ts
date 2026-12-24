import { zipSync } from 'fflate';
import { z } from 'zod';
import { ApiError } from './errors';

const maxBytes = 512 * 1024;
const input = z.strictObject({
  name: z.string().min(1).max(48).describe('Project folder name, letters, numbers, - or _, without .zip'),
  files: z.array(z.strictObject({
    path: z.string().min(1).max(160).describe('Relative path inside the project, e.g. src/app.js'),
    content: z.string().max(maxBytes).describe('Complete UTF-8 source, not Base64'),
  })).min(2).max(64),
});
export const projectSchema = z.toJSONSchema(input, { target: 'draft-7' });

const reserved = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const invalid = () => new ApiError('invalid_project', 422, 'Provide 2–64 UTF-8 project files with safe, non-conflicting paths and a total size of at most 512 KiB');

// The model supplies only text. Never unpack, write a workspace or run project code.
export function projectArchive(raw: unknown, scrub: (value: string) => string) {
  const parsed = input.safeParse(raw);
  if (!parsed.success) throw invalid();
  const { name, files } = parsed.data;
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(name) || reserved.test(name)) throw invalid();
  const entries: Record<string, Uint8Array> = Object.create(null);
  const paths = new Set<string>();
  let bytes = 0;
  for (const { path, content } of files) {
    const parts = path.split('/');
    if (parts.some(part => !/^[a-zA-Z0-9_\u4e00-\u9fff][a-zA-Z0-9_.\u4e00-\u9fff-]*$/.test(part)
      || part.endsWith('.') || reserved.test(part) || Buffer.byteLength(part) > 255)) throw invalid();
    const key = path.toLowerCase();
    if (paths.has(key) || content.includes('\0') || /[\ud800-\udfff]/u.test(content)) throw invalid();
    paths.add(key);
    bytes += Buffer.byteLength(content);
    if (bytes > maxBytes) throw invalid();
    const full = name + '/' + path;
    if (scrub(full) !== full || scrub(content) !== content)
      throw new ApiError('artifact_contains_secret', 422, 'Project contains known credentials from the current run and was not saved');
    entries[full] = Buffer.from(content);
  }
  for (const path of paths) {
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1))
      if (paths.has(path.slice(0, i))) throw invalid();
  }
  const zip = zipSync(entries, { level: 1 });
  return { name: name + '.zip', mediaType: 'application/zip', contentBase64: Buffer.from(zip).toString('base64') };
}
