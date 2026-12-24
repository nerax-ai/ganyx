import { randomBytes } from 'node:crypto';
import { createPlatform } from './src/platform';
import { createApp } from './src/app';

/** Generate from the actual Hono routes without opening sockets or reading deployment secrets. */
export async function apiDocument() {
  const platform = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: randomBytes(32) });
  try {
    const response = await createApp(platform).request('/openapi.json');
    if (!response.ok) throw new Error('openapi_generation_failed');
    return await response.json();
  } finally { await platform.close(); }
}
