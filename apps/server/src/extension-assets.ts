import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { parseCortxContributionReference, validUiId } from '@cortx/sdk';
import type { ReviewedWebExtensionAssets } from '@cortx/server/web-extension-host';

/** Operator-reviewed native assets, never an author-controlled trust field. */
export type ExtensionAssetReview = Omit<ReviewedWebExtensionAssets, 'candidateFingerprint'> & { pluginId: string; version: string };
const reviewSchema = z.array(z.object({
  pluginId: z.string().min(1).max(160), version: z.string().min(1).max(128), reference: z.string().min(1).max(256),
  root: z.string().min(1).max(4096).refine(value => !!value.trim() && !value.includes('\0')),
  files: z.array(z.object({
    id: z.string().refine(validUiId), file: z.string().min(1).max(1024).refine(value =>
      !isAbsolute(value) && !/[\\\0:]/.test(value) && value.split('/').every(part => part && part !== '.' && part !== '..')),
    mediaType: z.enum(['text/javascript', 'text/css', 'image/png', 'image/jpeg', 'image/webp', 'font/woff2']),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict()).min(1).max(32),
}).strict()).max(128);

export const assetReviewKey = (review: ExtensionAssetReview) => `${review.pluginId}@${review.version}/${review.reference}`;

export function validateExtensionAssets(input: unknown, baseRoot = process.cwd()): readonly ExtensionAssetReview[] {
  const parsed = reviewSchema.safeParse(input);
  if (!parsed.success) throw new Error('invalid_extension_asset_reviews');
  const keys = new Set<string>();
  for (const review of parsed.data) {
    let reference;
    try { reference = parseCortxContributionReference(review.reference); }
    catch { throw new Error('invalid_extension_asset_reviews'); }
    const key = assetReviewKey(review);
    if (reference.pluginId !== review.pluginId || keys.has(key) || new Set(review.files.map(file => file.id)).size !== review.files.length)
      throw new Error('invalid_extension_asset_reviews');
    keys.add(key);
    review.root = resolve(baseRoot, review.root);
  }
  return parsed.data;
}
