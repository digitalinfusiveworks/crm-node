import { sendErrorResponse } from '../../../src/utils/errorResponse';

function mockRes() {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

describe('utils/errorResponse — sendErrorResponse', () => {
  beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it('TC-UNIT-ERR-001 maps a Mongoose ValidationError to 400 with every message', () => {
    const res = mockRes();
    sendErrorResponse(res, { name: 'ValidationError', errors: { a: { message: 'A bad' }, b: { message: 'B bad' } } }, '[t]');
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ message: 'A bad; B bad', errors: ['A bad', 'B bad'] });
  });

  it('TC-UNIT-ERR-002 ValidationError without details falls back to "Validation failed"', () => {
    const res = mockRes();
    sendErrorResponse(res, { name: 'ValidationError' }, '[t]');
    expect(res.json).toHaveBeenCalledWith({ message: 'Validation failed', errors: [] });
  });

  it('TC-UNIT-ERR-003 maps a CastError to 400 naming the path and value', () => {
    const res = mockRes();
    sendErrorResponse(res, { name: 'CastError', path: '_id', value: 'abc' }, '[t]');
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ message: 'Invalid value for "_id": abc' });
  });

  it('TC-UNIT-ERR-004 maps a duplicate-key error (11000) to 409 naming the field', () => {
    const res = mockRes();
    sendErrorResponse(res, { code: 11000, keyPattern: { email: 1 } }, '[t]');
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({ message: 'A record with that email already exists' });
  });

  it('TC-UNIT-ERR-005 duplicate-key with no key info says "field"', () => {
    const res = mockRes();
    sendErrorResponse(res, { code: 11000 }, '[t]');
    expect(res.json).toHaveBeenCalledWith({ message: 'A record with that field already exists' });
  });

  it('TC-UNIT-ERR-006 anything else is a generic 500 that does not leak internals', () => {
    const res = mockRes();
    sendErrorResponse(res, new Error('db password is hunter2'), '[t]');
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ message: 'Server error' });
  });

  it('TC-UNIT-ERR-007 logs with the supplied tag', () => {
    const res = mockRes();
    const err = new Error('x');
    sendErrorResponse(res, err, '[leads/create]');
    expect(console.error).toHaveBeenCalledWith('[leads/create]', err);
  });
});
