import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanVisitAddress, slots, transition, checkoutFields, location, overdueCategory, changedValues, reservationEnd, validateVisitBody, validateSchedule, fieldDate } from '../src/utils/fieldSalesRules';
import { FieldVisit } from '../src/models/FieldSales';
test('schedule reservations include travel buffer and reject invalid durations',()=>{
 const start=new Date('2026-12-01T10:00:00Z'),end=new Date('2026-12-01T11:00:00Z');
 assert.equal(slots(start,end,15).length,75);
 assert.throws(()=>slots(end,start));assert.throws(()=>slots(new Date(+start+1),end));
 assert.throws(()=>slots(start,new Date(+start+86460000)));
});
test('only allowed status transitions succeed; terminal records cannot restart',()=>{
 transition('Confirmed','Checked In');transition('In Meeting','Checked Out');transition('Checked Out','Completed');
 assert.throws(()=>transition('Planned','Completed'));assert.throws(()=>transition('Completed','Checked In'));assert.throws(()=>transition('Cancelled','Confirmed'));assert.throws(()=>transition('No Show','On Route'));
});
test('checkout validates outcome and follow-up and uses server-measured duration',()=>{
 const start=new Date('2026-12-01T10:00:00Z'),now=new Date('2026-12-01T10:45:00Z');
 const r=checkoutFields({outcome:'Follow-up Required',nextAction:'Send quote',nextFollowupAt:'2026-12-02T10:00:00Z'},start,now);
 assert.equal(r.durationSeconds,2700);
 assert.throws(()=>checkoutFields({outcome:'Follow-up Required'},start,now));
 assert.throws(()=>checkoutFields({outcome:'Interested',nextFollowupAt:'2026-11-01'},start,now));
 assert.throws(()=>checkoutFields({outcome:'unknown'},start,now));
});
test('location respects disabled, optional and required configurations',()=>{
 assert.deepEqual(location({latitude:1,longitude:2},'off'),{state:'disabled'});
 assert.deepEqual(location({state:'denied'},'optional'),{state:'denied'});
 assert.throws(()=>location({state:'denied'},'required'));
 assert.equal(location({state:'captured',latitude:91,longitude:0,accuracy:5},'optional').state,'unavailable');
 assert.throws(()=>location({state:'captured',latitude:1,longitude:0,accuracy:1001},'required'));
 assert.equal(location({state:'captured',latitude:28.6,longitude:77.2,accuracy:15},'required').state,'captured');
});
test('database has atomic uniqueness constraints for overlap, active check-in and attribution',()=>{
 const indexes=FieldVisit.schema.indexes();
 for(const field of ['scheduleSlots','activeKey','originatingDealId'])assert.ok(indexes.some(([keys,opts])=>field in keys&&opts.unique));
});

test('poor GPS never blocks optional location but required location remains strict',()=>{
 assert.equal(location({state:'captured',latitude:28,longitude:77,accuracy:2500},'optional').state,'unavailable');
 assert.throws(()=>location({state:'captured',latitude:28,longitude:77,accuracy:2500},'required'),(e:any)=>!!e.errors.location);
});
test('pending lateness, meeting overruns and completion pending are distinct',()=>{
 const now=new Date('2026-12-01T10:30:00Z'),v={scheduledStart:new Date('2026-12-01T10:00:00Z'),scheduledEnd:new Date('2026-12-01T11:00:00Z')};
 assert.equal(overdueCategory({...v,status:'Planned'},now),'pending');assert.equal(overdueCategory({...v,status:'In Meeting'},now),null);
 assert.equal(overdueCategory({...v,status:'Checked Out'},now),'completion');assert.equal(overdueCategory({...v,status:'In Meeting'},new Date('2026-12-01T12:00:00Z')),'meeting');
 for(const status of ['Completed','Cancelled','No Show'])assert.equal(overdueCategory({...v,status},now),null);
});
test('travel buffer survives early checkout and extends after late checkout',()=>{
 const end=new Date('2026-12-01T11:00:00Z');
 assert.equal(reservationEnd(end,30,new Date('2026-12-01T10:30:00Z')).toISOString(),'2026-12-01T11:30:00.000Z');
 assert.equal(reservationEnd(end,30,new Date('2026-12-01T11:20:04Z')).toISOString(),'2026-12-01T11:51:00.000Z');
});
test('audit records old and new values for address, notes, follow-up and assignments',()=>{
 const old={address:'Old address',notes:'Old notes',nextAction:'Call',territoryId:'a'},patch={address:'New address',notes:'New notes',nextAction:'Demo',territoryId:'b'};
 const d=changedValues(old,patch);assert.deepEqual(d.before,old);assert.deepEqual(d.after,patch);
});
test('validation errors identify the field and reject normalized invalid dates',()=>{
 assert.throws(()=>validateVisitBody({recordModel:'Lead'}),(e:any)=>e.errors.recordId==='Select an existing customer record.');
 assert.throws(()=>validateSchedule(new Date('2026-12-01T10:00Z'),new Date('2026-12-01T09:00Z'),new Date('2026-11-01')),(e:any)=>!!e.errors.scheduledEnd);
 assert.throws(()=>fieldDate('2026-02-31T10:00:00Z','scheduledStart','Start'),(e:any)=>!!e.errors.scheduledStart);
 assert.throws(()=>checkoutFields({outcome:'Follow-up Required'},new Date(),new Date()),(e:any)=>!!e.errors.nextAction);
});


test('CRM address formatting excludes blank parts and repairs legacy separators',()=>{
 assert.equal(cleanVisitAddress({street:'',city:' Noida ',state:'',postalCode:'201301'}),'Noida, 201301');
 assert.equal(cleanVisitAddress(', , ,'), '');
 assert.equal(cleanVisitAddress(', , Sector 12, , Noida, '),'Sector 12, Noida');
 assert.equal(cleanVisitAddress(undefined),'');
 assert.equal(cleanVisitAddress('P-Block, Sector 12, Ghaziabad'),'P-Block, Sector 12, Ghaziabad');
});
