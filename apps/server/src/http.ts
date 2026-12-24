import { z, type OpenAPIHono } from '@hono/zod-openapi';
import { errorSchema, externalIdSchema } from '@ganyx/contracts';
import type { AuthContext } from './auth';

export const userHeader = z.object({ 'x-ganyx-user': externalIdSchema.optional() });
export type ApiApp = OpenAPIHono<{ Variables: { auth: AuthContext } }>;
export const json = <T extends z.ZodType>(schema: T) => ({ content: { 'application/json': { schema } } });
export const responses = <T extends z.ZodType>(schema: T) => ({
  200: { description: 'Success', ...json(schema) }, 201: { description: 'Created', ...json(schema) },
  400: { description: 'Invalid request', ...json(errorSchema) }, 401: { description: 'Unauthenticated', ...json(errorSchema) },
  403: { description: 'Forbidden', ...json(errorSchema) }, 404: { description: 'Not found or inaccessible', ...json(errorSchema) },
  409: { description: 'State conflict', ...json(errorSchema) }, 413: { description: 'Request too large', ...json(errorSchema) },
  422: { description: 'Configuration or execution validation failed', ...json(errorSchema) }, 429: { description: 'Too many requests', ...json(errorSchema) },
  500: { description: 'Internal server error', ...json(errorSchema) }, 503: { description: 'Service unavailable', ...json(errorSchema) },
});
export const input = <T extends z.ZodType>(schema: T) => ({ required: true, ...json(schema) });
export const idParams = z.object({ id: z.string().min(1).max(128) });
