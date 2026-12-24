import { writeFile, mkdir } from 'node:fs/promises';
import { apiDocument } from './api-document';

await mkdir('docs', { recursive: true });
await writeFile('docs/openapi.json', JSON.stringify(await apiDocument(), null, 2) + '\n');
console.log('Generated docs/openapi.json from the actual Hono application.');
