/**
 * Thin Supertest wrapper around the real Express app.
 *
 *   await api().get('/health')                       // anonymous
 *   await as(owner.token).post('/api/leads').send(…) // Bearer-authenticated
 */
import request from 'supertest';
import app from '../../src/app';

export const api = () => request(app);

export function as(token: string) {
  const agent = request(app);
  const withAuth = <T extends request.Test>(t: T) => t.set('Authorization', `Bearer ${token}`);
  return {
    get: (url: string) => withAuth(agent.get(url)),
    post: (url: string) => withAuth(agent.post(url)),
    put: (url: string) => withAuth(agent.put(url)),
    patch: (url: string) => withAuth(agent.patch(url)),
    delete: (url: string) => withAuth(agent.delete(url)),
  };
}

/** Asserts an HTTP status and, on mismatch, shows the response body in the failure. */
export function expectStatus(res: { status: number; body: any }, status: number): void {
  if (res.status !== status) {
    throw new Error(`Expected HTTP ${status} but got ${res.status}: ${JSON.stringify(res.body).slice(0, 500)}`);
  }
}
