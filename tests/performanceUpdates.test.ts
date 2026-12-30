import {goalProgressState,DELIVERY_STAGES,WORK_STATUSES} from '../src/utils/performanceProgress';
import test from 'node:test';
import assert from 'node:assert/strict';
import { performanceDate } from '../src/utils/performanceDates';
import { evidenceLinks, evidenceSignature, evidenceLimit } from '../src/utils/performanceEvidence';

test('calendar starts and inclusive deadlines use the cycle timezone, including leap days and DST', () => {
  assert.equal(performanceDate('2026-11-11', 'Asia/Kolkata', 'start').toISOString(), '2026-11-10T18:30:00.000Z');
  assert.equal(performanceDate('2026-11-11', 'Asia/Kolkata').toISOString(), '2026-11-11T18:29:59.999Z');
  assert.equal(+performanceDate('2026-03-08', 'America/New_York') - +performanceDate('2026-03-08', 'America/New_York', 'start') + 1, 23 * 3600000);
  assert.equal(+performanceDate('2026-11-01', 'America/New_York') - +performanceDate('2026-11-01', 'America/New_York', 'start') + 1, 25 * 3600000);
  assert.equal(performanceDate('2028-02-29', 'UTC', 'start').toISOString(), '2028-02-29T00:00:00.000Z');
  for (const bad of ['2026-02-29', '2026-02-30', '2026-11-11T12:00', '11/11/2026', null]) assert.throws(() => performanceDate(bad, 'UTC'));
  assert.throws(() => performanceDate('2026-11-11', 'Not/AZone'));
});
test('optional evidence accepts text-only updates and normalizes links while refusing active URL schemes', () => {
  assert.deepEqual(evidenceLinks(undefined), []);
  assert.deepEqual(evidenceLinks(['https://example.com', ' https://example.com/ ']), ['https://example.com/']);
  for (const bad of [['javascript:alert(1)'], ['data:text/html,test'], ['file:///tmp/a'], ['https://user:pass@example.com'], [false], Array(6).fill('https://example.com')]) assert.throws(() => evidenceLinks(bad));
});
test('media evidence checks the file signature and uses a bounded media limit', () => {
  assert.ok(evidenceSignature('png', Buffer.from('89504e470d0a1a0a', 'hex')));
  assert.ok(evidenceSignature('webp', Buffer.from('RIFFxxxxWEBP')));
  assert.ok(evidenceSignature('mp4', Buffer.from('\0\0\0\x18ftypmp42')));
  assert.ok(evidenceSignature('wav', Buffer.from('RIFFxxxxWAVE')));
  assert.ok(evidenceSignature('webm', Buffer.from('1a45dfa3', 'hex')));
  assert.ok(evidenceSignature('mp3', Buffer.from('ID3')));
  for (const ext of ['png', 'jpeg', 'webp', 'mp4', 'webm', 'mp3', 'wav']) assert.equal(evidenceSignature(ext, Buffer.from('<html>wrong type</html>')), false);
  assert.equal(evidenceLimit('video/mp4'), 25 * 1024 * 1024);
  assert.equal(evidenceLimit('image/png'), 10 * 1024 * 1024);
});

test('delivery completion and work health stay independent for each supported goal metric',()=>{
  for(const stage of DELIVERY_STAGES)for(const health of WORK_STATUSES){const g:any={metric:'BINARY',current:0,baseline:0,target:1,status:'IN_PROGRESS'};goalProgressState(g,{deliveryStage:stage,workStatus:health});assert.equal(g.current,stage==='READY_FOR_REVIEW'?1:0);assert.equal(g.workStatus,health);assert.equal(g.deliveryStage,stage);}
  const numeric:any={metric:'HIGHER',current:20,baseline:0,target:100,status:'NOT_STARTED'};goalProgressState(numeric,{});assert.equal(numeric.status,'IN_PROGRESS');
  assert.throws(()=>goalProgressState(numeric,{deliveryStage:'READY_FOR_REVIEW'}),/Reach the target/);
  assert.throws(()=>goalProgressState(numeric,{workStatus:'invalid'}),/valid work status/);
  assert.throws(()=>goalProgressState(numeric,{deliveryStage:'NOT_STARTED'}),/Recorded progress/);
  numeric.current=100;goalProgressState(numeric,{deliveryStage:'REWORK_IN_PROGRESS',workStatus:'BLOCKED'});assert.equal(numeric.deliveryStage,'REWORK_IN_PROGRESS');assert.equal(numeric.status,'IN_PROGRESS');
});
