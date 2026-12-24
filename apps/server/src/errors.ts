export class ApiError extends Error {
  constructor(readonly code: string, readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 503, message: string) {
    super(message);
  }
}
export const notFound = () => new ApiError('not_found', 404, 'Resource not found or inaccessible');
