import { ApiError } from './errors';

export interface PageQuery { limit?: number; cursor?: string }
export function pageWindow(query: PageQuery = {}) {
  const limit = query.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new ApiError('invalid_page', 400, 'Page size must be between 1 and 100');
  if (!query.cursor) return { limit, time: Number.MAX_SAFE_INTEGER, id: '' };
  try {
    if (!/^[A-Za-z0-9_-]{1,512}$/.test(query.cursor)) throw new Error();
    const [time, id, ...extra] = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'));
    if (extra.length || !Number.isSafeInteger(time) || time < 0 || typeof id !== 'string' || id.length > 128) throw new Error();
    return { limit, time: time as number, id };
  } catch { throw new ApiError('invalid_cursor', 400, 'Invalid pagination cursor'); }
}
export function pageResult<T>(rows: T[], limit: number, key: (row: T) => [number, string]) {
  const items = rows.slice(0, limit);
  return { items, ...(rows.length > limit && items.length ? { nextCursor: Buffer.from(JSON.stringify(key(items.at(-1)!))).toString('base64url') } : {}) };
}
