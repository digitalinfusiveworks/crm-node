/** A user-correctable problem. Controllers turn it into `{ message, field?, code? }` with the status. */
export class AutoError extends Error {
  constructor(public status: number, message: string, public code = 'ERROR', public details: Record<string, any> = {}) {
    super(message);
  }
}
export const bad = (message: string, details: Record<string, any> = {}): never => { throw new AutoError(400, message, 'VALIDATION_ERROR', details); };
export const notFound = (what: string): never => { throw new AutoError(404, `${what} not found`, 'NOT_FOUND'); };
export const conflict = (message: string, code = 'CONFLICT'): never => { throw new AutoError(409, message, code); };
