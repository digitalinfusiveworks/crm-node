import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import mongoose from 'mongoose';
import * as Models from '../src/models/Performance';
import TeamMember from '../src/models/TeamMember';
import User from '../src/models/User';
test('real API handlers enforce scope, preserve private drafts and complete an appraisal lifecycle', async t => {
  const auth = require('../src/middleware/auth');
  const wid = new mongoose.Types.ObjectId(),
    eid = new mongoose.Types.ObjectId(),
    mid = new mongoose.Types.ObjectId();
  let who: any = {
    id: wid,
    type: 'User'
  };
  const allowed = (key: string) => key === 'performance' || who.type === 'User' || who.hr === true;
  mock.method(auth, 'requireWorkspaceUser', (req: any, _res: any, next: any) => {
    req.userId = String(who.id);
    req.accountType = who.type === 'User' ? 'owner' : 'member';
    req.workspaceId = String(wid);
    next();
  });
  mock.method(auth, 'requirePermission', (key: string) => (req: any, res: any, next: any) => allowed(key) ? next() : res.status(403).json({
    message: 'Denied'
  }));
  mock.method(auth, 'hasModulePermission', async (_req: any, key: string, action?: string) => allowed(key) && !(who.readOnly && action==='update'));
  const employees: any[] = [{
    _id: eid,
    name: 'Employee',
    email: 'employee@example.test',
    employeeCode: 'EMP-1',
    invitedBy: wid,
    isEmployee: true,
    isDeleted: false,
    status: 'active',
    joiningDate: new Date('2020-01-01'),
    reportingManager: mid,
    reportingManagerModel: 'TeamMember'
  }, {
    _id: mid,
    name: 'Manager',
    email: 'manager@example.test',
    invitedBy: wid,
    isEmployee: false,
    isDeleted: false,
    status: 'active'
  }];
  employees.forEach(e=>{e.permissions=[{module:'performance',permission:{read:true}}];});
  const value = (obj: any, key: string) => key.split('.').reduce((a, k) => a?.[k], obj);
  function matches(obj: any, q: any): boolean {
    return Object.entries(q).every(([key, wanted]: any) => {
      if (key === '$or') return wanted.some((v: any) => matches(obj, v));
      if (key === '$and') return wanted.every((v: any) => matches(obj, v));
      const got = value(obj, key);
      if (wanted && typeof wanted === 'object' && !(wanted instanceof mongoose.Types.ObjectId) && !(wanted instanceof Date)) {
        if ('$elemMatch' in wanted) return (got || []).some((v: any) => matches(v, wanted.$elemMatch));
        return Object.entries(wanted).every(([op, v]: any) => op === '$exists' ? (got !== undefined) === v : op === '$in' ? v.some((x: any) => String(x) === String(got)) : op === '$nin' ? !v.some((x: any) => String(x) === String(got)) : op === '$ne' ? String(got) !== String(v) : op === '$lte' ? +new Date(got) <= +new Date(v) : op === '$gte' ? +new Date(got) >= +new Date(v) : op === '$lt' ? +new Date(got) < +new Date(v) : op === '$gt' ? +new Date(got) > +new Date(v) : true);
      }
      return String(got) === String(wanted);
    });
  }
  function chain(items: any[]) {
    const query: any = {
      select: () => query,
      populate: () => query,
      sort: () => query,
      skip: (n: number) => {
        items = items.slice(n);
        return query;
      },
      limit: (n: number) => {
        items = items.slice(0, n);
        return query;
      },
      then: (resolve: any, reject: any) => Promise.resolve(items).then(resolve, reject)
    };
    return query;
  }
  mock.method(TeamMember, 'find', (q: any) => chain(employees.filter(e => matches(e, q))));
  mock.method(TeamMember, 'findOne', async (q: any) => employees.find(e => matches(e, q)) || null);
  mock.method(User, 'findById', () => ({
    select: async () => ({
      _id: wid,
      name: 'Owner'
    })
  }));
  const stores = new Map<any, Map<string, any>>();
  for (const Model of Object.values(Models) as any[]) {
    const store = new Map<string, any>();
    stores.set(Model, store);
    mock.method(Model.prototype, 'save', async function (this: any) {
      await this.validate();
      const old = store.get(String(this._id));
      if (old && old.__v !== this.__v) throw Object.assign(new Error('Changed'), {
        name: 'VersionError'
      });
      this.__v = old ? old.__v + 1 : 0;
      store.set(String(this._id), this.toObject());
      return this;
    });
    mock.method(Model, 'findOne', (q: any) => {
      const obj = [...store.values()].find(v => matches(v, q));
      const doc = obj ? new Model(obj) : null;
      return {select: () => Promise.resolve(doc), then: (resolve: any, reject: any) => Promise.resolve(doc).then(resolve, reject)};
    });
    mock.method(Model, 'find', (q: any) => chain([...store.values()].filter(v => matches(v, q)).map(v => new Model(v))));
    mock.method(Model, 'countDocuments', async (q: any) => [...store.values()].filter(v => matches(v, q)).length);
    mock.method(Model, 'exists', async (q: any) => [...store.values()].some(v => matches(v, q)) ? {
      _id: 'yes'
    } : null);
    const setPath = (target: any, key: string, value: any) => {
      const parts = key.split('.'); let parent = target;
      for (const part of parts.slice(0, -1)) parent = parent[part] ||= {};
      parent[parts.at(-1)!] = value;
    };
    mock.method(Model, 'updateOne', async (q: any, u: any, options: any = {}) => {
      const found = [...store.values()].find(v => matches(v, q));
      if (found) {
        for (const [key, value] of Object.entries(u.$set || {})) setPath(found, key, value);
        for (const key of Object.keys(u.$unset || {})) {
          const parts = key.split('.');let parent=found;
          for (const part of parts.slice(0,-1)) parent=parent?.[part];
          if(parent)delete parent[parts.at(-1)!];
        }
        for (const [key, condition] of Object.entries(u.$pull || {}) as any[]) {
          found[key] = (found[key] || []).filter((v: any) => !matches(v, condition));
        }
        return {matchedCount:1,upsertedCount:0};
      }
      if (!options.upsert) return {matchedCount:0,upsertedCount:0};
      const doc = new Model({...q, ...u.$setOnInsert, ...u.$set});await doc.save();
      return {matchedCount:0,upsertedCount:1};
    });
    mock.method(Model, 'deleteMany', async (q: any) => {
      let deletedCount=0;
      for(const [key,doc] of store)if(matches(doc,q)){store.delete(key);deletedCount++;}
      return {deletedCount};
    });
    mock.method(Model, 'bulkWrite', async (operations: any[]) => {
      assert.ok(operations.length <= 200, 'Enrollment writes must be batched');
      for (const operation of operations) await Model.updateOne(operation.updateOne.filter, operation.updateOne.update, {upsert:operation.updateOne.upsert});
      return {ok:1};
    });
    mock.method(Model, 'create', async (b: any) => {
      const d = new Model(b);
      await d.save();
      return d;
    });
  }
  mock.method(Models.PerformanceParticipant, 'aggregate', async (pipeline: any[]) => {
    let rows = [...stores.get(Models.PerformanceParticipant)!.values()];
    for (const stage of pipeline) {
      if (stage.$match) rows = rows.filter(row => matches(row, stage.$match));
      if (stage.$unwind) rows = rows.flatMap(row => (row.history || []).map((event: any) => ({...row, history:event})));
      if (stage.$project) rows = rows.map(row => ({employeeName:row.employeeName,cycleId:row.cycleId,event:row.history}));
      if (stage.$sort) rows = rows.sort((a,b) => +new Date(b.event.at) - +new Date(a.event.at));
      if (stage.$skip) rows = rows.slice(stage.$skip);
      if (stage.$limit) rows = rows.slice(0, stage.$limit);
      if (stage.$count) rows = rows.length ? [{[stage.$count]:rows.length}] : [];
    }
    return rows;
  });
  const router = require('../src/routes/performance').default;
  const server = express().use(express.json()).use('/api/performance', router).listen(0, '127.0.0.1');
  await new Promise<void>(r => server.on('listening', r));
  t.after(async () => {
    await new Promise<void>(r => server.close(() => r()));
    mock.restoreAll();
  });
  const base = 'http://127.0.0.1:' + (server.address() as any).port + '/api/performance';
  async function call(method: string, path: string, body?: any, expected = 200) {
    const r = await fetch(base + path, {
      method,
      headers: {
        'Content-Type': 'application/json'
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const data: any = await r.json();
    assert.equal(r.status, expected, JSON.stringify(data));
    return data;
  }
  const future = (days: number) => new Date(Date.now() + days * 86400000).toISOString();
  let c = await call('POST', '/cycles', {
    name: 'Test cycle',
    start: future(-1),
    goalDeadline: future(1),
    selfDeadline: future(2),
    peerDeadline: future(2),
    managerDeadline: future(3),
    ackDeadline: future(4),
    end: future(5),
    config: {
      ...{
        goalWeight: 60,
        competencyWeight: 40,
        peerWeight: 0
      },
      requiredSelf: true,
      requiredCalibration: true,
      competencies: ['Ownership'],
      approverId: String(wid),
      approverType: 'User',
      policyConfirmed: true
    }
  }, 201);
  const cid = String(c._id);
  await t.test('FIX 9: validate templates on create, publish and final merge',async()=>{
    await call('POST','/templates',{name:'Duplicate keys',kind:'FORM',questions:[{key:'same',label:'First'},{key:'same',label:'Second'}]},400);
    const legacy=await Models.PerformanceTemplate.create({workspaceId:wid,name:'Legacy duplicate',kind:'FORM',questions:[{key:'same',label:'First'},{key:'same',label:'Second'}]});
    await call('POST','/templates/'+legacy._id,{revision:legacy.__v,action:'publish'},400);
    const legacyStored=stores.get(Models.PerformanceTemplate)!.get(String(legacy._id));legacyStored.status='PUBLISHED';
    await call('POST','/cycles',{name:'Template cycle',start:future(-1),goalDeadline:future(1),selfDeadline:future(2),peerDeadline:future(2),managerDeadline:future(3),ackDeadline:future(4),end:future(5),formTemplateId:String(legacy._id),config:{approverId:String(wid),approverType:'User',policyConfirmed:true}},400);
    for(const key of ['__proto__','constructor','bad.key'])await call('POST','/templates',{name:'Unsafe '+key,kind:'FORM',questions:[{key,label:'Unsafe'}]},400);
    const good=await call('POST','/templates',{name:'Valid form',kind:'FORM',questions:[{key:'delivery',label:'Delivery'}]},201);
    await call('POST','/templates/'+good._id,{revision:good.__v,action:'publish'});
  });
  assert.equal((await call('POST', `/cycles/${cid}/preview`, {
    revision: c.__v
  })).eligible, 1);
  await call('POST', `/cycles/${cid}/publish`, {revision:c.__v}, 400);
  c = await call('POST', `/cycles/${cid}/publish`, {
    revision: c.__v, employeeIds:[String(eid)]
  });
  assert.equal(stores.get(Models.PerformanceParticipant)!.size, 1);
  const pid = [...stores.get(Models.PerformanceParticipant)!.keys()][0];
  let p = await call('GET', '/participants/' + pid);
  const copy = (x:any)=>JSON.parse(JSON.stringify(x));
  const pstore=stores.get(Models.PerformanceParticipant)!;
  const cstore=stores.get(Models.PerformanceCycle)!;
  async function isolated(fn:()=>Promise<void>) {
    const oldP=copy(pstore.get(pid)),oldC=copy(cstore.get(cid)),oldWho=who;
    try {await fn();}finally{pstore.set(pid,new Models.PerformanceParticipant(oldP).toObject());cstore.set(cid,new Models.PerformanceCycle(oldC).toObject());who=oldWho;p=await call('GET','/participants/'+pid);}
  }
  const act = async (name: string, b: any = {}, expected = 200) => {
    const result = await call('POST', `/participants/${pid}/actions/${name}`, {
      revision: p.__v,
      ...(name==='goal'?{description:'Expected deliverable with reviewable evidence'}:{}),
      ...b
    }, expected);
    if (expected === 200) p = await call('GET', '/participants/' + pid);
    return result;
  };
  who = {
    id: eid,
    type: 'TeamMember'
  };
  p = await call('GET', '/participants/' + pid);
  await act('goal', {
    title: 'Ship product',
    metric: 'HIGHER',
    baseline: 0,
    target: 100,
    weight: 100,
    due: future(1)
  });
  await act('submit-goals');
  who = {
    id: mid,
    type: 'TeamMember'
  };
  p = await call('GET', '/participants/' + pid);
  await act('approve-goals');
  await t.test('missing manager model is visible in preview and goal evidence is required for scoring', async () => {
    const bad = new Models.PerformanceCycle({ ...c, _id: new mongoose.Types.ObjectId(), name: 'Preview test', status: 'DRAFT' });
    await bad.save();
    const model = employees[0].reportingManagerModel;
    employees[0].reportingManagerModel = undefined;
    const preview = await call('POST', `/cycles/${bad._id}/preview`, { revision: bad.__v }, 403);
    assert.ok(preview.message);
    who = {id: wid, type: 'User'};
    const ownerPreview = await call('POST', `/cycles/${bad._id}/preview`, { revision: bad.__v });
    assert.equal(ownerPreview.items[0].managerMissing, true);
    employees[0].reportingManagerModel = model;
    await act('reassign', {managerId: String(eid), managerType: 'TeamMember', reason: 'Invalid self manager'}, 400);
    who = {id: mid, type: 'TeamMember'};
    p = await call('GET', '/participants/' + pid);
  });
  await t.test('delivery stages and blockers are stored independently, with binary completion only when ready',()=>isolated(async()=>{
    who={id:eid,type:'TeamMember'};const g=pstore.get(pid).goals[0];g.metric='BINARY';g.baseline=0;g.target=1;g.current=0;
    p=await call('GET','/participants/'+pid);
    await act('progress',{goalId:p.goals[0]._id,current:0,deliveryStage:'PARTIALLY_COMPLETED',workStatus:'BLOCKED',note:'Waiting for the deployment access'});
    assert.equal(p.goals[0].current,0);assert.equal(p.goals[0].workStatus,'BLOCKED');assert.equal(p.goals[0].progress.at(-1).deliveryStage,'PARTIALLY_COMPLETED');
    await act('progress',{goalId:p.goals[0]._id,current:0,deliveryStage:'READY_FOR_REVIEW',workStatus:'ON_TRACK',note:'Delivered and ready for evidence review'});
    assert.equal(p.goals[0].current,1);assert.equal(p.goals[0].status,'COMPLETED');assert.equal(p.goals[0].verified,false);
  }));
  await t.test('FIX 4: notification failure preserves successful action and durable retry intent',()=>isolated(async()=>{
    pstore.get(pid).goals[0].agreement='SUBMITTED';p=await call('GET','/participants/'+pid);const old=p.__v;
    const stub=mock.method(Models.PerformanceEvent,'updateOne',async()=>{throw Error('audit simulated notification failure');});
    try {
      const result=await call('POST',`/participants/${pid}/actions/approve-goals`,{revision:p.__v});
      assert.equal(result.pendingNotifications,undefined);
      assert.equal(pstore.get(pid).goals[0].agreement,'APPROVED');assert.ok(pstore.get(pid).__v>old);
      assert.equal(pstore.get(pid).pendingNotifications.length,1);
    } finally {stub.mock.restore();}
    const {flushPerformanceNotifications}=require('../src/services/performanceNotifications');
    const pending=new Models.PerformanceParticipant(pstore.get(pid));
    const eventKey=pending.pendingNotifications[0].key,revision=pending.__v;
    await flushPerformanceNotifications(pending);
    assert.equal(pstore.get(pid).pendingNotifications.length,0);assert.equal(pstore.get(pid).__v,revision);
    assert.ok([...stores.get(Models.PerformanceEvent)!.values()].some(v=>v.key===eventKey));
    await flushPerformanceNotifications(pending);
    assert.equal([...stores.get(Models.PerformanceEvent)!.values()].filter(v=>v.key===eventKey).length,1);

  }));
  await t.test('FIX 7: new numeric goals start at baseline; amendments preserve progress',()=>isolated(async()=>{
    pstore.get(pid).goals=[];who={id:eid,type:'TeamMember'};p=await call('GET','/participants/'+pid);
    await act('goal',{title:'Baseline goal',metric:'HIGHER',baseline:20,target:100,weight:50,due:future(1)});
    assert.equal(p.goals.at(-1).baseline,20);assert.equal(p.goals.at(-1).current,20);
    const gid=p.goals.at(-1)._id;pstore.get(pid).goals.at(-1).agreement='APPROVED';p=await call('GET','/participants/'+pid);
    await act('progress',{goalId:gid,current:5,mode:'ADD',note:'Five more'});assert.equal(p.goals.at(-1).current,25);
    who={id:mid,type:'TeamMember'};p=await call('GET','/participants/'+pid);
    await act('goal',{goalId:gid,title:'Baseline amended',metric:'HIGHER',baseline:20,target:120,weight:50,due:future(1),reason:'Extend target'});assert.equal(p.goals.at(-1).current,25);
    await act('goal',{title:'Reduce defects',metric:'LOWER',baseline:100,target:20,weight:50,due:future(1)});assert.equal(p.goals.at(-1).current,100);
  }));
  await t.test('goal rules: employee suggestions need manager approval and near-100 weights normalize',()=>isolated(async()=>{
    pstore.get(pid).goals=[];who={id:eid,type:'TeamMember'};p=await call('GET','/participants/'+pid);
    await act('goal',{title:'First suggestion',metric:'BINARY',weight:49.5,due:future(1)});
    await act('goal',{title:'Second suggestion',metric:'BINARY',weight:50,due:future(1)});
    await act('goal',{title:'Overflow',metric:'BINARY',weight:1,due:future(1)},400);
    await act('submit-goals');assert.equal(p.goals.reduce((n:any,g:any)=>n+g.weight,0),100);
    await act('approve-goals',{},403);
    who={id:mid,type:'TeamMember'};p=await call('GET','/participants/'+pid);await act('return-goals',{reason:'Clarify deliverables'});
    assert.ok(pstore.get(pid).goals.every((g:any)=>g.agreement==='CHANGES_REQUIRED'));
    who={id:eid,type:'TeamMember'};p=await call('GET','/participants/'+pid);await act('submit-goals');
    who={id:mid,type:'TeamMember'};p=await call('GET','/participants/'+pid);await act('approve-goals');assert.ok(p.goals.every((g:any)=>g.agreement==='APPROVED'));
  }));
  await t.test('goal rules: reject empty descriptions and numeric booleans with clear messages',()=>isolated(async()=>{
    who={id:mid,type:'TeamMember'};p=await call('GET','/participants/'+pid);
    let result=await act('goal',{goalId:p.goals[0]._id,title:'Existing goal',metric:'HIGHER',baseline:0,target:100,weight:100,due:future(1),description:'  ',reason:'Edit'},400);
    assert.match(result.message,/expected result/i);
    result=await act('goal',{goalId:p.goals[0]._id,title:'Existing goal',metric:'HIGHER',baseline:true,target:100,weight:100,due:future(1),reason:'Edit'},400);assert.match(result.message,/Starting value/);
  }));
  await t.test('goal rules: changing measurement requires explicit reset and retains evidence history',()=>isolated(async()=>{
    const stored=pstore.get(pid),g=stored.goals[0];g.current=90;g.status='IN_PROGRESS';g.progress=[{at:new Date(),value:90,note:'Previous page evidence'}];
    who={id:mid,type:'TeamMember'};p=await call('GET','/participants/'+pid);
    const body={goalId:p.goals[0]._id,title:'One deliverable',metric:'BINARY',weight:100,due:future(1),reason:'Review as one release'};
    await act('goal',body,400);await act('goal',{...body,resetProgress:true});
    const changed=p.goals[0];assert.equal(changed.current,0);assert.equal(changed.status,'NOT_STARTED');assert.equal(changed.agreement,'DRAFT');assert.equal(changed.progress.length,0);
    assert.equal(pstore.get(pid).goals[0].versions.at(-1).progress[0].note,'Previous page evidence');
    assert.ok(changed.activity.some((e:any)=>e.action==='measurement-reset'));
  }));
  await t.test('goal rules: editing milestone metadata preserves completed steps',()=>isolated(async()=>{
    pstore.get(pid).goals=[];who={id:mid,type:'TeamMember'};p=await call('GET','/participants/'+pid);
    const body={title:'Release',metric:'MILESTONE',weight:100,due:future(1),milestones:[{title:'Design',weight:40},{title:'Release',weight:60}]};
    await act('goal',body);const stored=pstore.get(pid).goals[0];stored.milestones[0].done=true;stored.current=40;stored.agreement='APPROVED';
    p=await call('GET','/participants/'+pid);await act('goal',{...body,goalId:p.goals[0]._id,title:'Release clarified',reason:'Clarify title'});
    assert.equal(p.goals[0].milestones[0].done,true);assert.equal(p.goals[0].current,40);
  }));
  await t.test('RULE 2: concurrent overlapping cycles may enroll the same employee',async()=>{
    const previousWho=who;who={id:wid,type:'User'};const oldKeys=new Set(pstore.keys());const oldCycles=new Set(cstore.keys());
    const originalFind=Models.PerformanceCycle.find;const pending:Array<()=>void>=[];
    const gate=mock.method(Models.PerformanceCycle,'find',(query:any)=>{
      if(query.type!=='AUDIT_PARALLEL')return originalFind(query);
      const rows=[...cstore.values()].filter(v=>v.type==='AUDIT_PARALLEL'&&!['DRAFT','COMPLETED','CANCELLED'].includes(v.status));
      return {select:()=>new Promise(resolve=>{pending.push(()=>resolve(rows));if(pending.length===2)pending.forEach(release=>release());})} as any;
    });
    try{
      const cycles=[];for(let n=0;n<2;n++){const doc=new Models.PerformanceCycle({...copy(cstore.get(cid)),_id:new mongoose.Types.ObjectId(),__v:undefined,name:'Parallel '+n,type:'AUDIT_PARALLEL',status:'DRAFT',eligibility:{},history:[]});await doc.save();cycles.push(doc);}
      const result=await Promise.all(cycles.map(doc=>call('POST',`/cycles/${doc._id}/publish`,{revision:doc.__v,employeeIds:[String(eid)]})));
      assert.equal(result.length,2);assert.ok(result.every(x=>x.status==='GOAL_SETTING'));
      assert.equal([...pstore.values()].filter(v=>cycles.some(c=>String(c._id)===String(v.cycleId))&&String(v.employeeId)===String(eid)).length,2);
    } finally {gate.mock.restore();for(const k of pstore.keys())if(!oldKeys.has(k))pstore.delete(k);for(const k of cstore.keys())if(!oldCycles.has(k))cstore.delete(k);who=previousWho;p=await call('GET','/participants/'+pid);}
  });
  await t.test('FIX 3: retry reconciles draft enrollment with the current manager',async()=>{
    const previousWho=who;who={id:wid,type:'User'};const oldKeys=new Set(pstore.keys()),oldCycles=new Set(cstore.keys());
    const oldPerson={...employees[0]},oldManager={...employees[1]};const second={...employees[0],_id:new mongoose.Types.ObjectId(),employeeCode:'AUDIT-SECOND',name:'Second',reportingManager:wid,reportingManagerModel:'User'};employees.push(second);
    const original=Models.PerformanceParticipant.bulkWrite;let first=true;
    const fail=mock.method(Models.PerformanceParticipant,'bulkWrite',async(ops:any[])=>{if(first){first=false;await original(ops.slice(0,1));throw Error('audit interrupted batch');}return original(ops);});
    try{
      const doc=new Models.PerformanceCycle({...copy(cstore.get(cid)),_id:new mongoose.Types.ObjectId(),__v:undefined,name:'Partial retry',type:'AUDIT_RETRY',status:'DRAFT',eligibility:{},history:[]});await doc.save();
      const body={revision:doc.__v,employeeIds:[String(eid),String(second._id)]};
      await call('POST',`/cycles/${doc._id}/publish`,body,500);
      employees[0].reportingManager=wid;employees[0].reportingManagerModel='User';employees[1].status='archived';
      await call('POST',`/cycles/${doc._id}/publish`,body);
      const row=[...pstore.values()].find(v=>String(v.cycleId)===String(doc._id)&&String(v.employeeId)===String(eid));
      assert.notEqual(String(row.managerId),String(mid));assert.equal(String(row.managerId),String(employees[0].reportingManager));
    } finally{fail.mock.restore();Object.assign(employees[0],oldPerson);Object.assign(employees[1],oldManager);employees.pop();for(const k of pstore.keys())if(!oldKeys.has(k))pstore.delete(k);for(const k of cstore.keys())if(!oldCycles.has(k))cstore.delete(k);who=previousWho;p=await call('GET','/participants/'+pid);}
  });
  await act('progress', {
    goalId: p.goals[0]._id,
    current: 100,
    status: 'COMPLETED',
    note: 'Delivery evidence'
  });
  await act('verify-goal', {
    goalId: p.goals[0]._id
  });
  who = {
    id: wid,
    type: 'User'
  };
  c = await call('POST', `/cycles/${cid}/phase`, {
    revision: c.__v,
    status: 'IN_PROGRESS'
  });
  c = await call('POST', `/cycles/${cid}/phase`, {
    revision: c.__v,
    status: 'SELF_ASSESSMENT'
  });
  who = {
    id: eid,
    type: 'TeamMember'
  };
  p = await call('GET', '/participants/' + pid);
  const content = {
    kind: 'self',
    answers: {
      achievements: 'Achieved goals',
      development: 'Learn testing'
    },
    summary: 'EMPLOYEE PRIVATE DRAFT'
  };
  await act('assessment-save', content);
  who = {
    id: mid,
    type: 'TeamMember'
  };
  p = await call('GET', '/participants/' + pid);
  assert.ok(!JSON.stringify(p).includes('EMPLOYEE PRIVATE DRAFT'));
  who = {
    id: eid,
    type: 'TeamMember'
  };
  p = await call('GET', '/participants/' + pid);
  await act('assessment-submit', {
    ...content,
    summary: 'Employee submission'
  });
  await act('assessment-save', {
    kind: 'manager',
    answers: {},
    summary: 'Malicious'
  }, 403);
  who = {
    id: wid,
    type: 'User'
  };
  c = await call('POST', `/cycles/${cid}/phase`, {
    revision: c.__v,
    status: 'MANAGER_REVIEW'
  });
  who = {
    id: mid,
    type: 'TeamMember'
  };
  p = await call('GET', '/participants/' + pid);
  await t.test('manager goal ratings require an explanation for overriding completion',async()=>{
    const response=await act('assessment-save',{kind:'manager',goalRatings:{[p.goals[0]._id]:2}},400);
    assert.match(response.message,/Explain why/);
  });
  await act('assessment-submit', {
    kind: 'manager',
    answers: {
      achievements: 'Evaluation',
      development: 'Growth'
    },
    summary: 'PRIVATE MANAGER REVIEW',
    goalRatingReasons: {[p.goals[0]._id]:'Delivery complete; quality issues justify a lower final rating'},
    goalRatings: {
      [p.goals[0]._id]: 4
    },
    competencyRatings: {
      Ownership: 4
    }
  });
  who = {
    id: eid,
    type: 'TeamMember'
  };
  p = await call('GET', '/participants/' + pid);
  assert.ok(!JSON.stringify(p).includes('PRIVATE MANAGER REVIEW'));
  who = {
    id: wid,
    type: 'User'
  };
  p = await call('GET', '/participants/' + pid);
  await t.test('scoring rejects evidence that was not verified', async () => {
    const stored = stores.get(Models.PerformanceParticipant)!.get(pid);
    stored.goals[0].verified = false;
    await act('calculate', {}, 409);
    stored.goals[0].verified = true;
  });
  await t.test('FIX 5: both return aliases reset dependent manager review and scoring',()=>isolated(async()=>{
    for(const alias of ['assessment-return','return-assessment']) {
      Object.assign(pstore.get(pid).self,{status:'SUBMITTED'});Object.assign(pstore.get(pid).manager,{status:'SUBMITTED'});
      who={id:wid,type:'User'};p=await call('GET','/participants/'+pid);
      await act(alias,{kind:'self',reason:'Return for correction'});
      assert.equal(pstore.get(pid).self.status,'DRAFT');assert.equal(pstore.get(pid).manager.status,'DRAFT');
      assert.equal(pstore.get(pid).appraisal.calculation,null);
    }

  }));
  await act('calculate');
  c = await call('POST', `/cycles/${cid}/phase`, {
    revision: c.__v,
    status: 'CALIBRATION'
  });
  await act('calibrate', {
    rating: 4,
    reason: 'Consistent evidence'
  });
  c = await call('POST', `/cycles/${cid}/phase`, {
    revision: c.__v,
    status: 'FINALIZATION'
  });
  await act('approve');
  await t.test('FIX 8: unchanged calculation preserves HR check, approval and revision',()=>isolated(async()=>{
    p=await call('GET','/participants/'+pid);assert.ok(p.appraisal.approval);assert.ok(p.appraisal.calibration);
    const before=copy(p.appraisal),rev=p.__v;await act('calculate');assert.deepEqual(p.appraisal.approval,before.approval);assert.deepEqual(p.appraisal.calibration,before.calibration);assert.equal(p.__v,rev);
  }));
  await t.test('FIX 8: changed inputs require confirmation before resetting approved decisions',()=>isolated(async()=>{
    const stored=pstore.get(pid);stored.manager.goalRatings[String(stored.goals[0]._id)]=5;
    p=await call('GET','/participants/'+pid);await act('calculate',{},409);
    assert.ok(pstore.get(pid).appraisal.approval);assert.ok(pstore.get(pid).appraisal.calibration);
    await act('calculate',{confirmReset:true});assert.equal(p.appraisal.approval,null);assert.equal(p.appraisal.calibration,null);
  }));
  await act('publish', {
    summary: 'APPROVED EMPLOYEE SUMMARY'
  });
  await t.test('FIX 1: old publication receipt preserves correction and prevents closing the cycle',()=>isolated(async()=>{
    p=await call('GET','/participants/'+pid);
    await call('POST',`/participants/${pid}/released/correction`,{revision:p.__v,reason:'Audit correction'});
    who={id:eid,type:'TeamMember'};p=await call('GET','/participants/'+pid);
    await call('POST',`/participants/${pid}/released/acknowledge`,{revision:p.__v,version:1});
    assert.equal(pstore.get(pid).appraisal.status,'MANAGER_REVIEW');assert.equal(pstore.get(pid).appraisal.correcting,true);assert.equal(pstore.get(pid).manager.status,'DRAFT');
    const cs=cstore.get(cid);for(const [k,offset] of Object.entries({goalDeadline:8000,selfDeadline:7000,peerDeadline:6000,managerDeadline:5000,ackDeadline:1000}))cs[k]=new Date(Date.now()-(offset as number));
    who={id:wid,type:'User'};
    await call('POST',`/cycles/${cid}/complete`,{revision:cs.__v},409);assert.equal(pstore.get(pid).appraisal.correcting,true);
    pstore.get(pid).appraisal.status='COMPLETED';await call('POST',`/cycles/${cid}/complete`,{revision:cs.__v},409);
  }));
  await t.test('FIX 14: published result notification deep-links to shared history',()=>isolated(async()=>{
    const event=[...stores.get(Models.PerformanceEvent)!.values()].find(e=>String(e.key).includes(':publish:'));
    assert.match(event.link,/tab=history/);assert.ok(event.link.includes('participantId='+pid));who={id:eid,type:'TeamMember'};
    const queue=await call('GET','/participants?view=appraisals');assert.equal(queue.items.length,0);
    const history=await call('GET','/participants?view=history');assert.equal(history.items.length,1);
  }));
  await t.test('administrative closure waits for the employee confirmation deadline', async () => {
    await call('POST', `/participants/${pid}/released/close-exception`, {revision: p.__v, reason: 'Too early'}, 409);
  });
  await t.test('an HR employee cannot correct or administratively close their own appraisal', async () => {
    who = {id: eid, type: 'TeamMember', hr: true};
    p = await call('GET', '/participants/' + pid);
    for (const visibility of ['REVIEW_TEAM', 'EMPLOYEE_SHARED']) {
      const file = new Models.PerformanceFile({workspaceId:wid,participantId:pid,ownerId:mid,ownerType:'TeamMember',visibility,status:'CONFIRMED',name:visibility+'.pdf'});
      await file.save();
    }
    const files = await call('GET', `/participants/${pid}/files`);
    assert.equal(files.items.length, 1); assert.equal(files.items[0].visibility, 'EMPLOYEE_SHARED');
    await call('POST', `/participants/${pid}/released/correction`, {revision: p.__v, reason: 'Self correction'}, 403);
    await call('POST', `/participants/${pid}/released/close-exception`, {revision: p.__v, reason: 'Self closure'}, 403);
  });
  who = {
    id: eid,
    type: 'TeamMember'
  };
  p = await call('GET', '/participants/' + pid);
  assert.ok(JSON.stringify(p).includes('APPROVED EMPLOYEE SUMMARY'));
  assert.ok(!JSON.stringify(p).includes('PRIVATE MANAGER REVIEW'));
  assert.equal(p.appraisal.calibration, undefined);
  const revision = p.__v;
  p = await call('POST', `/participants/${pid}/released/acknowledge`, {
    revision,
    version: 1,
    comment: 'Receipt only'
  });
  assert.equal(p.appraisal.publications[0].version, 1);
  assert.equal(p.appraisal.status, 'COMPLETED');
  await call('POST', `/participants/${pid}/released/acknowledge`, {
    revision,
    version: 1
  }, 409);
  who = {
    id: new mongoose.Types.ObjectId(),
    type: 'TeamMember'
  };
  await call('GET', '/participants/' + pid, undefined, 404);
  who = {
    id: wid,
    type: 'User'
  };
  await call('POST', `/cycles/${cid}/complete`, {
    revision: c.__v
  }, 409);
  stores.get(Models.PerformanceCycle)!.get(cid).ackDeadline = new Date(Date.now() - 1000);
  c = await call('POST', `/cycles/${cid}/complete`, {
    revision: c.__v
  });
  assert.equal(c.status, 'COMPLETED');
  const foreign = new Models.PerformanceParticipant({
    workspaceId: new mongoose.Types.ObjectId(),
    cycleId: new mongoose.Types.ObjectId(),
    employeeId: new mongoose.Types.ObjectId(),
    employeeName: 'Foreign employee'
  });
  await foreign.save();
  await call('GET', '/participants/' + foreign._id, undefined, 404);
  assert.equal(stores.get(Models.PerformanceParticipant)!.size, 2);
  assert.equal(employees.length, 2);
  await t.test('peer and published-history filters run before pagination; totals cover all authorized pages', async (t) => {
    const activeCycle = new Models.PerformanceCycle({...c, _id: new mongoose.Types.ObjectId(), name: 'Next cycle', status: 'MANAGER_REVIEW'});
    await activeCycle.save();
    const ids: string[] = [];
    for (let i = 0; i < 30; i++) {
      const record = new Models.PerformanceParticipant({workspaceId: wid, cycleId: activeCycle._id,
        employeeId: new mongoose.Types.ObjectId(), employeeName: 'Employee ' + i,
        managerId: wid, managerType: 'User', status: 'ACTIVE',
        peers: i === 29 ? [{reviewerId: wid, reviewerType: 'User', status: 'PENDING'}] : [],
        appraisal: {status: i === 29 ? 'ACKNOWLEDGEMENT_PENDING' : 'MANAGER_REVIEW', publications: i === 29 ? [{version:1, rating:4, summary:'Published'}] : []}});
      await record.save(); ids.push(String(record._id));
    }
    const all = await call('GET', `/participants?cycleId=${activeCycle._id}`);
    assert.equal(all.items.length, 25); assert.equal(all.total, 30);
    assert.equal(all.summary.included, 30); assert.equal(all.summary.published, 1);
    const peer = await call('GET', `/participants?cycleId=${activeCycle._id}&view=peer`);
    assert.equal(peer.total, 1); assert.equal(String(peer.items[0]._id), ids[29]);
    assert.equal(peer.items[0].peerOnly, undefined); assert.equal(peer.items[0].hasPeerTask, true);
    const history = await call('GET', `/participants?cycleId=${activeCycle._id}&view=history`);
    assert.equal(history.total, 1); assert.equal(String(history.items[0]._id), ids[29]);
    const active = await call('GET', '/participants?activeOnly=true');
    assert.equal(active.total, 30);
    stores.get(Models.PerformanceParticipant)!.get(ids[0]).history = Array.from({length:60}, (_,i)=>({action:'Change '+i,at:new Date()}));
    const audit = await call('GET', `/audit?cycleId=${activeCycle._id}&page=2`);
    assert.equal(audit.total, 60); assert.equal(audit.limit, 50); assert.equal(audit.items.length, 10);
    who = {id: eid, type: 'TeamMember'};
    const privateList = await call('GET', `/participants?cycleId=${activeCycle._id}&view=peer`);
    assert.equal(privateList.total, 0); assert.equal(privateList.summary.included, 0);
    who = {id: wid, type: 'User'};
    // A late scored response invalidates an earlier saved result.
    const storedCycle = stores.get(Models.PerformanceCycle)!.get(String(activeCycle._id));
    storedCycle.config.goalWeight = 60; storedCycle.config.competencyWeight = 30; storedCycle.config.peerWeight = 10;
    const record = stores.get(Models.PerformanceParticipant)!.get(ids[29]);
    record.appraisal.calculation = {rating:4, score:75};
    record.appraisal.publications = [];
    let rp = await call('GET', '/participants/' + ids[29]);
    await call('POST', `/participants/${rp._id}/actions/peer-submit`, {revision: rp.__v, peerId: rp.peers[0]._id, rating:5, comments:'Additional evidence'});
    rp = await call('GET', '/participants/' + ids[29]);
    assert.equal(rp.appraisal.calculation, null);
    await t.test('workflow tabs have distinct server-scoped work queues and hide cancelled cycles', async () => {
      const url = `/participants?cycleId=${activeCycle._id}&view=`;
      assert.equal((await call('GET', url + 'goals')).total, 0);
      assert.equal((await call('GET', url + 'assessments')).total, 30);
      assert.equal((await call('GET', url + 'appraisals')).total, 0);
      const firstRecord = stores.get(Models.PerformanceParticipant)!.get(ids[0]);
      firstRecord.manager.status = 'SUBMITTED';
      assert.equal((await call('GET', url + 'appraisals')).total, 1);
      assert.equal((await call('GET', url + 'feedback')).total, 0);
      firstRecord.feedback = [{text:'Useful feedback',visibility:'EMPLOYEE_SHARED',authorId:wid,authorType:'User'}];
      firstRecord.development = [{objective:'Learn testing',status:'PLANNED'}];
      assert.equal((await call('GET', url + 'feedback')).total, 1);
      assert.equal((await call('GET', url + 'development')).total, 1);
      storedCycle.status = 'CANCELLED';
      for (const view of ['goals','assessments','appraisals','peer','calibration','feedback','development']) {
        assert.equal((await call('GET', url + view)).total, 0, view + ' must hide cancelled cycles');
      }
      firstRecord.appraisal.publications = [{version:1,rating:4,summary:'Saved historical result'}];
      assert.equal((await call('GET', url + 'history')).total, 1);
      storedCycle.status = 'COMPLETED';
      assert.equal((await call('GET', url + 'development')).total, 1, 'development may continue after completion');
    });
  });
  await t.test('explicit roster supports 2,000 employees, exclusions, pagination and disjoint overlapping cycles', async () => {
    who = {id:wid,type:'User'};
    const departmentA = new mongoose.Types.ObjectId(), departmentB = new mongoose.Types.ObjectId();
    const workforce = Array.from({length:2000},(_,i)=>({_id:new mongoose.Types.ObjectId(),invitedBy:wid,
      name:'Large workforce '+i, email:'bulk'+i+'@example.test',employeeCode:'BULK-'+i,
      isEmployee:true,isDeleted:false,status:'active',joiningDate:new Date('2020-01-01'),
      reportingManager:mid,reportingManagerModel:'TeamMember',
      department:{_id:i<1000?departmentA:departmentB,name:i<1000?'Operations':'Engineering'}}));
    employees.push(...workforce);
    const create = (name:string) => call('POST','/cycles',{...c,name,config:c.config,start:future(-1),goalDeadline:future(1),selfDeadline:future(2),peerDeadline:future(2),managerDeadline:future(3),ackDeadline:future(4),end:future(5)},201);
    let bulkCycle = await create('Large company review');
    const preview = await call('POST', `/cycles/${bulkCycle._id}/preview`,{revision:bulkCycle.__v,q:'Large workforce',page:2});
    assert.equal(preview.eligible,2000);assert.equal(preview.items.length,50);assert.equal(preview.pages,40);
    assert.equal(preview.selectableIds.length,2000);assert.equal(preview.page,2);
    const department = await call('POST', `/cycles/${bulkCycle._id}/preview`,{revision:bulkCycle.__v,departmentId:String(departmentA)});
    assert.equal(department.eligible,1000);assert.equal(department.departments.length,2);
    const selected = workforce.slice(1).map(e=>String(e._id));
    const selectedOnly = await call('POST', `/cycles/${bulkCycle._id}/preview`,{revision:bulkCycle.__v,selectedOnly:selected.slice(0,2)});
    assert.equal(selectedOnly.eligible,2);
    await call('POST', `/cycles/${bulkCycle._id}/publish`,{revision:bulkCycle.__v,employeeIds:[selected[0],String(new mongoose.Types.ObjectId())]},409);
    const stored = stores.get(Models.PerformanceCycle)!.get(String(bulkCycle._id));
    stored.eligibility.enrollmentLock='another request';
    await call('POST', `/cycles/${bulkCycle._id}/publish`,{revision:bulkCycle.__v,employeeIds:selected},409);
    delete stored.eligibility.enrollmentLock;
    bulkCycle = await call('POST', `/cycles/${bulkCycle._id}/publish`,{revision:bulkCycle.__v,employeeIds:selected});
    assert.equal(bulkCycle.eligibility.selectedCount,1999);
    assert.equal(bulkCycle.eligibility.enrollmentLock,undefined);
    const roster=[...stores.get(Models.PerformanceParticipant)!.values()].filter(p=>String(p.cycleId)===String(bulkCycle._id));
    assert.equal(roster.length,1999);assert.ok(!roster.some(p=>String(p.employeeId)===String(workforce[0]._id)));
    let separate = await create('Separate employee group');
    separate = await call('POST', `/cycles/${separate._id}/publish`,{revision:separate.__v,employeeIds:[String(workforce[0]._id)]});
    assert.equal(separate.status,'GOAL_SETTING');
    const duplicate = await create('Duplicate employee review');
    assert.equal((await call('POST', `/cycles/${duplicate._id}/publish`,{revision:duplicate.__v,employeeIds:[selected[0]]})).status,'GOAL_SETTING');
    const blockedCycle = await create('Manager validation draft');
    // Missing or invalid managers are visible but never bulk selectable.
    workforce[0].reportingManagerModel = undefined as any;
    const blocked = await call('POST', `/cycles/${blockedCycle._id}/preview`,{revision:blockedCycle.__v,q:workforce[0].employeeCode});
    assert.ok(blocked.items.some((e:any)=>e.managerMissing));
    assert.ok(!blocked.selectableIds.includes(String(workforce[0]._id)));
  });

  await t.test('date-only cycles require explicit reviewers and enroll using that reviewer even without reporting lines', async () => {
    who = {id:wid,type:'User'};
    const config = {approverId:String(wid),approverType:'User',reviewerId:String(mid),reviewerType:'TeamMember',policyConfirmed:true};
    const dates = {start:'2026-11-11',goalDeadline:'2030-11-11',selfDeadline:'2030-11-11',peerDeadline:'2030-11-11',managerDeadline:'2030-11-11',ackDeadline:'2030-11-11',end:'2030-11-11'};
    const invalid = await call('POST','/cycles',{name:'Missing reviewer',dateOnly:true,timezone:'Asia/Kolkata',...dates,config:{...config,reviewerId:undefined}},400);
    assert.match(invalid.message,/reviewer/i);
    await call('POST','/cycles',{name:'Invalid day',dateOnly:true,timezone:'Asia/Kolkata',...dates,start:'2026-02-30',config},400);
    const draft = await call('POST','/cycles',{name:'Explicit reviewer',dateOnly:true,timezone:'Asia/Kolkata',...dates,config},201);
    const oldManager = employees[0].reportingManager;
    try {
      assert.equal(draft.start,'2026-11-10T18:30:00.000Z');
      assert.equal(draft.goalDeadline,'2030-11-11T18:29:59.999Z');
      assert.equal(draft.config.reviewerName,'Manager');
      employees[0].reportingManager = undefined;
      const preview = await call('POST',`/cycles/${draft._id}/preview`,{revision:draft.__v,q:'EMP-1'});
      assert.ok(preview.selectableIds.includes(String(eid)));
      const enrolled = await call('POST',`/cycles/${draft._id}/publish`,{revision:draft.__v,employeeIds:[String(eid)]});
      const row = [...pstore.values()].find(p=>String(p.cycleId)===draft._id);
      assert.equal(String(row.managerId),String(mid));assert.equal(row.managerName,'Manager');
      await call('POST',`/cycles/${draft._id}/phase`,{revision:enrolled.__v,status:'IN_PROGRESS'});
    } finally {
      employees[0].reportingManager = oldManager;
      for (const [key,row] of pstore) if(String(row.cycleId)===draft._id)pstore.delete(key);
      cstore.delete(draft._id);
    }
  });
  function progressReady() {
    const row=pstore.get(pid), cycle=cstore.get(cid);
    row.appraisal={publications:[],status:'DRAFT'};row.manager.status='OPEN';row.status='ACTIVE';
    Object.assign(row.goals[0],{agreement:'APPROVED',status:'IN_PROGRESS',current:0,verified:false,progress:[]});
    cycle.status='IN_PROGRESS';cycle.start=new Date(future(-1));cycle.goalDeadline=new Date(future(1));
  }
  await t.test('optional goal evidence accepts text, binds uploaded files, and rejects cross-goal files and unsafe links',()=>isolated(async()=>{
    progressReady();who={id:eid,type:'TeamMember'};p=await call('GET','/participants/'+pid);
    const gid=p.goals[0]._id;
    await act('progress',{goalId:gid,current:10,note:'Delivered a text-only update'});
    assert.equal(p.goals[0].progress.at(-1).note,'Delivered a text-only update');
    assert.deepEqual(p.goals[0].progress.at(-1).fileIds,[]);
    const file=await Models.PerformanceFile.create({workspaceId:wid,participantId:pid,goalId:gid,ownerId:eid,ownerType:'TeamMember',name:'proof.png',mime:'image/png',size:8,key:'test',status:'CONFIRMED',visibility:'EMPLOYEE_SHARED'});
    try {
      await act('progress',{goalId:gid,current:20,note:'Release screenshot and work link',fileIds:[String(file._id)],links:['https://example.test/release']});
      assert.equal(p.goals[0].progress.at(-1).files[0].name,'proof.png');
      assert.deepEqual(p.goals[0].progress.at(-1).links,['https://example.test/release']);
      await act('progress',{goalId:gid,current:25,note:'Invalid link',links:['javascript:alert(1)']},400);
      const stored=stores.get(Models.PerformanceFile)!.get(String(file._id));stored.goalId=new mongoose.Types.ObjectId();
      await act('progress',{goalId:gid,current:25,note:'Wrong goal',fileIds:[String(file._id)]},409);
      stored.goalId=gid;stored.ownerId=mid;
      await act('progress',{goalId:gid,current:25,note:'Wrong uploader',fileIds:[String(file._id)]},409);
    } finally {stores.get(Models.PerformanceFile)!.delete(String(file._id));}
  }));
  await t.test('goal upload confirmation preserves the progress revision and media access remains workspace-scoped',()=>isolated(async()=>{
    progressReady();who={id:eid,type:'TeamMember'};p=await call('GET','/participants/'+pid);const revision=p.__v,gid=p.goals[0]._id;
    const s3=require('../src/services/s3Service');
    const stubs=[mock.method(s3,'s3Configured',()=>true),mock.method(s3,'getPresignedUploadUrl',async()=> 'https://storage.test/upload'),
      mock.method(s3,'headObject',async()=>({sizeBytes:8,contentType:'image/png',etag:'test'})),
      mock.method(s3,'readObjectHeader',async()=>Buffer.from('89504e470d0a1a0a','hex')),
      mock.method(s3,'sealContractObject',async()=> 'sealed'),mock.method(s3,'deleteObject',async()=>{}),
      mock.method(s3,'getPresignedDownloadUrl',async()=> 'https://storage.test/private')];
    let fileId='';
    try {
      const intent=await call('POST',`/participants/${pid}/files`,{goalId:gid,name:'proof.png',mime:'image/png',size:8},201);fileId=intent.fileId;
      await call('POST',`/files/${fileId}/confirm`,{});
      p=await call('GET','/participants/'+pid);assert.equal(p.__v,revision,'An optional upload must not stale the open progress form');
      await act('progress',{goalId:gid,current:30,note:'Uploaded evidence',fileIds:[fileId]});
      assert.equal((await call('GET',`/files/${fileId}/preview`)).url,'https://storage.test/private');
      const fileList=await call('GET',`/participants/${pid}/files`);assert.equal(fileList.items.find((f:any)=>String(f._id)===fileId).linked,true);
      await call('POST',`/files/${fileId}/remove`,{},409);
      const kept=await call('POST',`/files/${fileId}/discard`,{});assert.equal(kept.retained,true);
      assert.equal(stores.get(Models.PerformanceFile)!.get(fileId).status,'CONFIRMED');
      const spare=await call('POST',`/participants/${pid}/files`,{goalId:gid,name:'discard.png',mime:'image/png',size:8},201);
      await call('POST',`/files/${spare.fileId}/discard`,{});
      assert.equal(stores.get(Models.PerformanceFile)!.get(spare.fileId).status,'DELETED');
      stores.get(Models.PerformanceFile)!.delete(spare.fileId);

      const file=stores.get(Models.PerformanceFile)!.get(fileId);file.workspaceId=new mongoose.Types.ObjectId();
      await call('GET',`/files/${fileId}/download`,undefined,404);
    } finally {stubs.forEach(s=>s.mock.restore());if(fileId)stores.get(Models.PerformanceFile)!.delete(fileId);}
  }));
  await t.test('reviewer changes are restricted to Admin or configured final approver and archive prior decisions',()=>isolated(async()=>{
    progressReady();
    who={id:mid,type:'TeamMember',hr:true};p=await call('GET','/participants/'+pid);
    await act('reassign',{managerId:String(wid),managerType:'User',reason:'Settings permission alone is insufficient'},403);
    const cycle=cstore.get(cid);cycle.config.approverId=mid;cycle.config.approverType='TeamMember';
    const row=pstore.get(pid);row.manager.status='SUBMITTED';row.manager.summary='Old reviewer submission';row.goals[0].verified=true;
    row.appraisal={status:'APPROVED',publications:[],calculation:{rating:4},calibration:{rating:4},approval:{actorId:wid}};
    who={id:mid,type:'TeamMember'};p=await call('GET','/participants/'+pid);
    assert.equal(p.workflowPermissions.canReassign,true);
    await act('reassign',{managerId:String(wid),managerType:'User',reason:'Reviewer is unavailable'});
    assert.equal(p.managerName,'Owner');assert.equal(p.goals[0].verified,false);
    assert.equal(pstore.get(pid).manager.status,'OPEN');
    assert.equal(pstore.get(pid).manager.versions.at(-1).summary,'Old reviewer submission');
    assert.equal(p.appraisal.calculation,null);assert.equal(p.appraisal.approval,null);
    assert.ok(p.history.some((h:any)=>h.action==='Reviewer reassigned'&&h.reason.includes('Reviewer is unavailable')));
    // The selected final approver can still find this record after assigning it away.
    const rows=await call('GET','/participants?cycleId='+cid);assert.ok(rows.items.some((r:any)=>r._id===pid));
  }));

  await t.test('configured member approver can approve their cycle without a global HR update grant',()=>isolated(async()=>{
    progressReady();const row=pstore.get(pid),cycle=cstore.get(cid);
    row.manager.status='SUBMITTED';row.appraisal={status:'HR_REVIEW',publications:[],calculation:{rating:4},calibration:{rating:4}};
    cycle.status='FINALIZATION';cycle.config.approverId=mid;cycle.config.approverType='TeamMember';
    who={id:mid,type:'TeamMember'};p=await call('GET','/participants/'+pid);
    await act('approve');assert.equal(p.appraisal.status,'APPROVED');
  }));
  await t.test('an Admin role may reassign but ordinary HR permissions do not grant that ability',()=>isolated(async()=>{
    progressReady();const oldRole=(employees[1] as any).role;
    try {
      (employees[1] as any).role={accessLevel:'Admin'};
      who={id:mid,type:'TeamMember'};p=await call('GET','/participants/'+pid);
      assert.equal(p.workflowPermissions.canReassign,true);
      await act('reassign',{managerId:String(wid),managerType:'User',reason:'Admin correction'});
      assert.equal(String(p.managerId),String(wid));
    } finally {(employees[1] as any).role=oldRole;}
  }));

  await t.test('separate cycle roles route work and appeals to their assignees; combined roles complete the same lifecycle',async()=>{
    const hid=new mongoose.Types.ObjectId(),fid=new mongoose.Types.ObjectId();
    employees.push(...[{_id:hid,name:'Assigned HR'},{_id:fid,name:'Final approver'}].map(v=>({...v,email:'role@example.test',invitedBy:wid,isEmployee:false,isDeleted:false,status:'active',permissions:[{module:'performance',permission:{read:true}}]})));
    const events=stores.get(Models.PerformanceEvent)!;
    for (const layout of ['separate','combined-member','combined-owner']) {
      const m=layout==='combined-owner'?wid:mid,h=layout==='separate'?hid:m,f=layout==='separate'?fid:m;
      const type=(id:any)=>String(id)===String(wid)?'User':'TeamMember';
      const asActor=(id:any)=>{who={id,type:type(id),readOnly:true};};
      who={id:wid,type:'User'};
      const day=(n:number)=>new Date(Date.now()+n*86400000).toISOString().slice(0,10);
      const cfg={assignmentVersion:2,managerId:String(m),managerType:type(m),hrId:String(h),hrType:type(h),approverId:String(f),approverType:type(f),goalWeight:100,competencyWeight:0,peerWeight:0,competencies:[],policyConfirmed:true};
      let cycle=await call('POST','/cycles',{name:'Role flow '+layout,dateOnly:true,timezone:'UTC',start:day(-1),goalDeadline:day(2),selfDeadline:day(3),peerDeadline:day(3),managerDeadline:day(4),ackDeadline:day(5),end:day(6),config:cfg},201);
      assert.equal(cycle.config.hrId,String(h));assert.equal(cycle.config.managerId,String(m));assert.equal(cycle.config.approverId,String(f));
      cycle=await call('POST',`/cycles/${cycle._id}/publish`,{revision:cycle.__v,employeeIds:[String(eid)]});
      const row=[...pstore.values()].find(p=>String(p.cycleId)===String(cycle._id)),id=String(row._id);
      const get=()=>call('GET','/participants/'+id);
      const action=async(action:string,body:any={},expected=200)=>{const latest=await get();return call('POST',`/participants/${id}/actions/${action}`,{revision:latest.__v,...body},expected);};
      const release=async(action:string,body:any={},expected=200)=>{const latest=await get();return call('POST',`/participants/${id}/released/${action}`,{revision:latest.__v,...body},expected);};
      const phase=async(status:string)=>{asActor(h);const fresh=await call('GET','/cycles/'+cycle._id);cycle=await call('POST',`/cycles/${cycle._id}/phase`,{revision:fresh.__v,status});};
      const addressed=(kind:string)=>[...events.values()].filter(e=>e.key.startsWith(id+':'+kind+':'));
      who={id:eid,type:'TeamMember'};
      await action('goal',{title:'Deliver release',description:'Release with test evidence',metric:'HIGHER',baseline:0,target:10,weight:100,due:day(2)});
      await action('submit-goals');assert.equal(String(addressed('goals-submitted')[0].recipientId),String(m));
      asActor(m);await action('approve-goals');
      let current=await get();const gid=current.goals[0]._id;
      who={id:eid,type:'TeamMember'};await action('progress',{goalId:gid,current:10,note:'Delivered the release'});
      assert.equal(String(addressed('evidence-review-request')[0].recipientId),String(m));
      asActor(m);await action('verify-goal',{goalId:gid});
      await phase('IN_PROGRESS');await phase('SELF_ASSESSMENT');
      assert.equal(String(addressed('self-review-request')[0].recipientId),String(eid));
      who={id:eid,type:'TeamMember'};const answers={achievements:'Release delivered',development:'Improve automated testing'};
      await action('assessment-submit',{kind:'self',answers,summary:'Employee review'});
      await phase('MANAGER_REVIEW');assert.equal(String(addressed('manager-review-request')[0].recipientId),String(m));
      asActor(m);await action('assessment-submit',{kind:'manager',answers,summary:'Manager review',goalRatings:{[gid]:5},competencyRatings:{}});
      assert.equal(String(addressed('hr-review-request')[0].recipientId),String(h));
      if(layout==='separate') {
        await action('calculate',{},403);
        await call('POST',`/participants/${id}/email`,{revision:(await get()).__v},403);
        asActor(f);await action('calculate',{},403);
        who={id:wid,type:'User'};await action('calculate',{},403);
      }
      asActor(h);await action('calculate');
      await call('POST',`/participants/${id}/email`,{revision:(await get()).__v},409);
      await phase('CALIBRATION');
      assert.equal(addressed('hr-review-request').length,1,'Manager submission and stage opening must not duplicate the same HR request');
      asActor(h);await action('calibrate',{rating:4,reason:'HR consistency check'});await phase('FINALIZATION');
      assert.equal(String(addressed('final-approval-request')[0].recipientId),String(f));
      asActor(f);await action('approve');assert.equal(String(addressed('publish-request')[0].recipientId),String(h));
      if(layout==='separate') {
        await action('reassign',{role:'hr',hrId:String(f),hrType:type(f),reason:'HR replacement during final approval'});
        let reassigned=await get();assert.equal(reassigned.cycle.status,'FINALIZATION');assert.equal(reassigned.appraisal.hrRecheckRequired,true);assert.equal(reassigned.appraisal.approval,null);
        await action('calibrate',{rating:4,reason:'Replacement HR consistency check'});await action('approve');
        await action('reassign',{role:'hr',hrId:String(h),hrType:type(h),reason:'Return HR responsibility after coverage'});
        asActor(h);await action('calibrate',{rating:4,reason:'HR recheck without reopening the entire cycle'});
        asActor(f);await action('approve');
      }

      if(layout==='separate')await action('publish',{summary:'Wrong publisher'},403);
      asActor(h);await action('publish',{summary:'Final published appraisal'});
      const publication=JSON.stringify(pstore.get(id).appraisal.publications);
      who={id:eid,type:'TeamMember'};await release('appeal',{reason:'Please review the rating and evidence'});
      assert.equal(String(addressed('appeal-submitted')[0].recipientId),String(h));
      assert.equal(addressed('appeal-submitted').length,1);
      let resolutionHR=h;
      if(layout==='separate') {
        asActor(m);await release('resolve-appeal',{appealId:pstore.get(id).appraisal.appeals[0].id,reason:'Not HR'},403);
        asActor(f);await release('resolve-appeal',{appealId:pstore.get(id).appraisal.appeals[0].id,reason:'Final approver is not HR'},403);
        who={id:wid,type:'User'};await release('resolve-appeal',{appealId:pstore.get(id).appraisal.appeals[0].id,reason:'Admin is not assigned HR'},403);
        asActor(f);await action('reassign',{role:'hr',hrId:String(f),hrType:type(f),reason:'HR is on leave; transfer the appeal'});
        assert.equal(JSON.stringify(pstore.get(id).appraisal.publications),publication);
        assert.equal(String(pstore.get(id).appraisal.appeals[0].assignedHrId),String(f));
        who={id:h,type:type(h),hr:true};await release('resolve-appeal',{appealId:pstore.get(id).appraisal.appeals[0].id,reason:'Former HR'},403);
        resolutionHR=f;assert.equal(addressed('appeal-submitted').length,2,'An explicit HR reassignment creates one request for its new recipient');
      }
      asActor(resolutionHR);
      const queue=await call('GET','/participants?view=appeals');assert.ok(queue.items.some((p:any)=>p._id===id));
      await release('resolve-appeal',{appealId:pstore.get(id).appraisal.appeals[0].id,reason:'Reviewed the concern and recorded a response'});
      const resolved=pstore.get(id).appraisal.appeals[0];assert.equal(resolved.status,'RESOLVED');assert.equal(resolved.resolutionMode,'ASSIGNED_HR');assert.equal(String(resolved.resolvedBy),String(resolutionHR));
      assert.equal(JSON.stringify(pstore.get(id).appraisal.publications),publication);
      assert.equal(String(addressed('appeal-resolved')[0].recipientId),String(eid));
      who={id:eid,type:'TeamMember'};const own=await get();assert.equal(own.appraisal.appeals[0].resolution,'Reviewed the concern and recorded a response');
    }
    who={id:wid,type:'User'};
  });

});
