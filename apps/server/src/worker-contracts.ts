import { z } from 'zod';
import { createRunArtifactSchema } from '@ganyx/contracts';

export const workerLeaseSchema = z.object({ fence: z.number().int().positive(), leaseToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
export const workerCompletionSchema = workerLeaseSchema.extend({ outcome: z.enum(['succeeded', 'failed', 'cancelled']), output: z.unknown().optional() }).strict();
export const workerArtifactUploadSchema = workerLeaseSchema.extend({ artifact: createRunArtifactSchema }).strict();
export const workerJobSchema = workerLeaseSchema.extend({ id: z.string().uuid(), action: z.string(), input: z.unknown(),
  scope: z.object({ runId: z.string(), sessionId: z.string(), ownerId: z.string() }).strict(), expiresAt: z.number(), leaseTtlMs: z.number().int().min(100).max(60_000) }).strict();
export const workerClaimResultSchema = z.object({ job: workerJobSchema.nullable() }).strict();
export const workerStartResultSchema = z.object({ expiresAt: z.number().int().positive() }).strict();
export const workerHeartbeatResultSchema = workerStartResultSchema.extend({ cancelled: z.boolean() }).strict();
export type WorkerLease = z.infer<typeof workerLeaseSchema>;
export type WorkerCompletion = z.infer<typeof workerCompletionSchema>;
export type WorkerJob = z.infer<typeof workerJobSchema>;
