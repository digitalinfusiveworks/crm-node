import { findUnsafeKey, isPrototypeKey } from '../../../src/utils/untrustedInput';

describe('utils/untrustedInput', () => {
  it('TC-UNIT-UNTRUSTED-001 @regression isPrototypeKey flags Object.prototype member names', () => {
    for (const k of ['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf', '__defineGetter__']) {
      expect(isPrototypeKey(k)).toBe(true);
    }
    for (const k of ['name', 'email', 'f_1a2b3c', 'f_1a2b3c__countryIso', 'toStringer']) {
      expect(isPrototypeKey(k)).toBe(false);
    }
  });

  it('TC-UNIT-UNTRUSTED-002 @smoke ordinary form data passes', () => {
    const data = { f_abc: 'Asha', f_phone: '9876543210', f_phone__countryIso: 'IN', tags: ['a', 'b'], nested: { ok: [{ x: 1 }] } };
    expect(findUnsafeKey(data)).toBeNull();
  });

  it('TC-UNIT-UNTRUSTED-003 @regression a top-level "toString" key is found', () => {
    expect(findUnsafeKey(JSON.parse('{"toString":{"call":1}}'))).toEqual({ path: 'toString', reason: 'prototype-key' });
  });

  it('TC-UNIT-UNTRUSTED-004 @regression an own "__proto__" key from JSON.parse is found (it is an own property there)', () => {
    expect(findUnsafeKey(JSON.parse('{"a":{"__proto__":{"polluted":true}}}'))).toEqual({ path: 'a.__proto__', reason: 'prototype-key' });
  });

  it('TC-UNIT-UNTRUSTED-005 @regression "constructor" / "prototype" are found at any depth, including inside arrays', () => {
    expect(findUnsafeKey({ a: [{ b: { constructor: 1 } }] })).toEqual({ path: 'a.0.b.constructor', reason: 'prototype-key' });
    expect(findUnsafeKey({ list: [{ prototype: 1 }] })?.reason).toBe('prototype-key');
  });

  it('TC-UNIT-UNTRUSTED-006 @regression a dotted key (a mongoose nested path) is found', () => {
    expect(findUnsafeKey(JSON.parse('{"meta.toString.call":1}'))).toEqual({ path: 'meta.toString.call', reason: 'dotted-key' });
  });

  it('TC-UNIT-UNTRUSTED-007 @regression an over-deep payload is refused without overflowing the stack', () => {
    let deep: any = { leaf: 1 };
    for (let i = 0; i < 5000; i++) deep = { n: deep };
    expect(findUnsafeKey(deep)?.reason).toBe('too-deep');
    expect(findUnsafeKey({ a: { b: { c: 1 } } }, { maxDepth: 1 })?.reason).toBe('too-deep');
  });

  it('TC-UNIT-UNTRUSTED-008 @regression an oversized payload is refused', () => {
    const big: Record<string, number> = {};
    for (let i = 0; i < 50; i++) big['k' + i] = i;
    expect(findUnsafeKey(big, { maxNodes: 10 })?.reason).toBe('too-large');
    expect(findUnsafeKey(big)).toBeNull();
  });

  it('TC-UNIT-UNTRUSTED-009 @regression non-objects, Buffers and class instances are ignored (not walked)', () => {
    for (const v of ['text', 42, null, undefined, true, Buffer.from('{"toString":1}'), new Date(), new Map([['toString', 1]])]) {
      expect(findUnsafeKey(v)).toBeNull();
    }
  });
});
