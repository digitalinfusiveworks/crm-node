/** A small in-memory stand-in for the few Mongoose calls the leave code makes, so it can be tested without a database. */
/* eslint-disable @typescript-eslint/no-explicit-any */
function model() {
  let rows: any[] = [];
  let seq = 0;
  const same = (a: any, b: any) => (a instanceof Date || b instanceof Date
    ? new Date(a ?? 0).getTime() === new Date(b ?? 0).getTime()
    : String(a ?? null) === String(b ?? null));
  const matches = (row: any, filter: any = {}) => Object.entries(filter).every(([k, v]: [string, any]) => {
    const x = row[k];
    if (v && typeof v === 'object' && !(v instanceof Date) && Object.keys(v).some((o) => o.startsWith('$'))) {
      return Object.entries(v).every(([op, y]: [string, any]) => {
        if (op === '$gte') return x >= y;
        if (op === '$lte') return x <= y;
        if (op === '$lt') return x < y;
        if (op === '$gt') return x > y;
        if (op === '$ne') return !same(x, y);
        if (op === '$in') return y.some((i: any) => same(x, i));
        throw new Error(`unsupported ${op}`);
      });
    }
    return same(x, v);
  });
  const doc = (row: any) => {
    if (!row) return null;
    const d: any = { ...row };
    Object.defineProperty(d, 'save', { value: async () => { Object.assign(row, d); return d; } });
    Object.defineProperty(d, 'populate', { value: async () => d });
    return d;
  };
  const query = (value: any) => {
    const q: any = { then: (ok: any, no: any) => Promise.resolve(value).then(ok, no) };
    q.select = q.populate = q.sort = q.lean = () => q;
    q.distinct = async (f: string) => (value as any[]).map((d) => d[f]);
    return q;
  };
  const apply = (row: any, update: any) => {
    Object.assign(row, update.$set ?? {});
    Object.entries(update.$inc ?? {}).forEach(([k, n]: [string, any]) => { row[k] = (row[k] ?? 0) + n; });
  };
  return {
    rows: () => rows,
    reset: () => { rows = []; },
    add: (data: any) => { const row = { _id: data._id ?? `id${++seq}`, ...data }; rows.push(row); return row; },
    find: (f?: any) => query(rows.filter((r) => matches(r, f)).map(doc)),
    findOne: (f?: any) => query(doc(rows.find((r) => matches(r, f)))),
    findById: (id: any) => query(doc(rows.find((r) => same(r._id, id)))),
    create: async (data: any) => { const row = { _id: `id${++seq}`, ...data }; rows.push(row); return doc(row); },
    updateOne: async (f: any, u: any) => { const r = rows.find((x) => matches(x, f)); if (r) apply(r, u); },
    findOneAndUpdate: async (f: any, u: any, o?: any) => {
      const r = rows.find((x) => matches(x, f));
      if (!r) return null;
      const before = doc(r);
      apply(r, u);
      return o?.returnDocument === 'after' ? doc(r) : before;
    },
    updateMany: async (f: any, u: any) => { rows.filter((x) => matches(x, f)).forEach((r) => apply(r, u)); },
    countDocuments: async (f?: any) => rows.filter((r) => matches(r, f)).length,
  };
}
export const db = {
  LeaveRequest: model(), LeaveBalance: model(), LeaveType: model(), EarnedLeaveDeduction: model(),
  TeamMember: model(), Attendance: model(), User: model(),
  AttendanceCorrectionRequest: model(), PayrollRun: model(), WFHRequest: model(),
};
