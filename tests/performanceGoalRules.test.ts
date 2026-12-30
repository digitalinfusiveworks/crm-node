import test from 'node:test';
import assert from 'node:assert/strict';
import {finite,normalizedWeights,attainmentRating,suggestedGoalRating,goalText,calculate} from '../src/services/performanceScoring';
test('numeric fields accept finite numbers/numeric strings but reject coercible non-numbers',()=>{
 for(const v of [true,false,[],[1],{},null,undefined,'','  ','0x10','Infinity',Infinity,NaN])assert.throws(()=>finite(v,'Target'),/Target/);
 for(const v of [0,1,'1',' 90.5 ','1e2'])assert.equal(finite(v,'Target'),Number(v));
});
test('goal weights normalize above 99 through 100 and reject under-allocation/overflow',()=>{
 for(const input of [[49.5,50],[33.333,33.333,33.334],[100],[0.01,99.98]]){
  const actual=normalizedWeights(input);assert.equal(actual.reduce((n,v)=>n+Math.round(v*100),0),10000);assert.ok(actual.every(v=>v>0&&v<=100));
 }
 for(const input of [[99],[98.99],[50,51],[100,1],[0,100],[]])assert.throws(()=>normalizedWeights(input));
});
test('goal descriptions have field-specific required, type and length messages',()=>{
 assert.throws(()=>goalText(' ','Expected result and evidence',5000,true),/Enter expected result and evidence/);
 assert.throws(()=>goalText(1,'Goal title',200,true),/Goal title must be text/);
 assert.throws(()=>goalText('x'.repeat(201),'Goal title',200,true),/200 characters/);
});
test('full completion maps to five and verified quality rating is reused',()=>{
 assert.equal(attainmentRating(0),1);assert.equal(attainmentRating(50),3);assert.equal(attainmentRating(90),4.6);assert.equal(attainmentRating(100),5);assert.equal(attainmentRating(150),5);
 assert.equal(suggestedGoalRating({metric:'BINARY',current:1}),5);
 assert.equal(suggestedGoalRating({metric:'MANUAL',manualRating:4}),4);
 assert.equal(suggestedGoalRating({metric:'MILESTONE',milestones:[{weight:49.5,done:true},{weight:50,done:true}]}),5);
});
test('new scoring policy reuses ratings, requires override reasons and preserves legacy scores',()=>{
 const p:any={goals:[{_id:'g',weight:99.99,metric:'MANUAL',manualRating:4,agreement:'APPROVED',verified:true}],manager:{status:'SUBMITTED',ratingPolicyVersion:2,goalRatings:{g:4},goalRatingReasons:{}},self:{status:'SUBMITTED'},exceptions:[],peers:[]};
 const c={goalWeight:100,competencyWeight:0,peerWeight:0,requiredSelf:true,peerMinimum:3,competencies:[],version:1};
 assert.equal(calculate(p,c).rating,4);p.manager.goalRatings.g=2;assert.throws(()=>calculate(p,c),/Explain/);
 p.manager.goalRatingReasons.g='The final review found documented quality issues';assert.equal(calculate(p,c).rating,2);
 delete p.manager.ratingPolicyVersion;p.manager.goalRatingReasons={};assert.equal(calculate(p,c).rating,2);
});
