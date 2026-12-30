import { api } from '../helpers/api';

describe('Platform: health, docs & security headers', () => {
  it('TC-PLAT-001 GET /health returns ok with an ISO timestamp', async () => {
    const res = await api().get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(new Date(res.body.timestamp).toISOString()).toBe(res.body.timestamp);
  });
});
