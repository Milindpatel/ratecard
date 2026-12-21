import type { z } from 'zod';

export class AppError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const notFound = (what: string) => new AppError(404, 'not_found', `${what} not found`);
export const conflict = (message: string, details?: unknown) =>
  new AppError(409, 'conflict', message, details);
export const unprocessable = (message: string, details?: unknown) =>
  new AppError(422, 'unprocessable', message, details);

export function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new AppError(
      400,
      'validation_error',
      'request validation failed',
      result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    );
  }
  return result.data;
}

/** Map PostgreSQL constraint violations onto API errors. */
export function fromPgError(err: unknown): AppError | null {
  const e = err as { code?: string; constraint?: string; detail?: string };
  if (e?.code === '23505') return conflict(`already exists (${e.constraint ?? 'unique'})`);
  if (e?.code === '23503') return unprocessable(`referenced record does not exist (${e.constraint ?? 'fk'})`);
  return null;
}
