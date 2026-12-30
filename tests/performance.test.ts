import test from 'node:test';
import assert from 'node:assert/strict';
import { attainment, attainmentRating, weights, calculate, validateConfig } from '../src/services/performanceScoring';
import { visibleParticipant } from '../src/utils/performancePolicy';
import { PerformanceCycle, PerformanceParticipant } from '../src/models/Performance';
import mongoose from 'mongoose';
const employeeId = new mongoose.Types.ObjectId(),
  managerId = new mongoose.Types.ObjectId(),
  owner = new mongoose.Types.ObjectId();
const config = {
  goalWeight: 60,
  competencyWeight: 40,
  peerWeight: 0,
  requiredSelf: true,
  peerMinimum: 3,
  competencies: ['Ownership'],
  version: 1
};
function example() {
  return new PerformanceParticipant({
    workspaceId: owner,
    cycleId: new mongoose.Types.ObjectId(),
    employeeId,
    managerId,
    managerType: 'TeamMember',
    employeeName: 'Employee',
    goals: [{
      _id: new mongoose.Types.ObjectId(),
      title: 'Goal',
      metric: 'HIGHER',
      baseline: 0,
      target: 100,
      current: 100,
      weight: 100,
      agreement: 'APPROVED',
      verified: true
    }],
    self: {
      status: 'SUBMITTED',
      answers: {
        achievements: 'PUBLIC SUBMISSION'
      }
    },
    manager: {
      status: 'SUBMITTED',
      summary: 'PRIVATE MANAGER',
      answers: {
        achievements: 'MANAGER ANSWER'
      }
    }
  });
}
test('attainment handles direction, zero targets, milestones, qualitative goals and stretch', () => {
  assert.equal(attainment({
    metric: 'HIGHER',
    baseline: 0,
    target: 100,
    current: 65
  }), 65);
  assert.equal(attainment({
    metric: 'LOWER',
    baseline: 10,
    target: 2,
    current: 6
  }), 50);
  assert.equal(attainment({
    metric: 'LOWER',
    baseline: 10,
    target: 0,
    current: 0
  }), 100);
  assert.equal(attainment({
    metric: 'HIGHER',
    baseline: 0,
    target: 100,
    current: 200
  }), 150);
  assert.equal(attainment({
    metric: 'MILESTONE',
    milestones: [{
      weight: 30,
      done: true
    }, {
      weight: 70,
      done: false
    }]
  }), 30);
  assert.equal(attainment({
    metric: 'MANUAL',
    manualRating: 4
  }), 75);
  assert.equal(attainmentRating(100), 5);
  assert.equal(attainmentRating(120), 5);
  assert.throws(() => attainment({
    metric: 'HIGHER',
    baseline: 0,
    target: 0,
    current: 1
  }));
});
test('weights and required reviews block invalid scoring instead of silently redistributing', () => {
  assert.doesNotThrow(() => weights([40, 25, 20, 15]));
  assert.throws(() => weights([40, 25, 20, 20]));
  assert.throws(() => validateConfig({
    ...config,
    peerWeight: 10
  }));
  const p = example();
  p.manager.goalRatings = {
    [String(p.goals[0]._id)]: 4
  };
  p.manager.competencyRatings = {
    Ownership: 5
  };
  const result = calculate(p, config);
  assert.equal(result.components.goals, 75);
  assert.equal(result.components.competencies, 100);
  assert.equal(result.score, 85);
  assert.equal(result.rating, 4.4);
  p.self.status = 'OPEN';
  assert.throws(() => calculate(p, config), /Self assessment/);
  p.exceptions.push({
    type: 'SELF_WAIVER'
  });
  assert.doesNotThrow(() => calculate(p, config));
  p.goals[0].status = 'CANCELLED';
  assert.throws(() => calculate(p, config), /weights/);
});
test('peer scoring requires enough distinct assigned submissions and does not include drafts', () => {
  const p = example();
  p.manager.goalRatings = {
    [String(p.goals[0]._id)]: 3
  };
  p.manager.competencyRatings = {
    Ownership: 3
  };
  const c = {
    ...config,
    goalWeight: 60,
    competencyWeight: 30,
    peerWeight: 10
  };
  p.peers.push({
    reviewerId: new mongoose.Types.ObjectId(),
    reviewerType: 'TeamMember',
    status: 'SUBMITTED',
    rating: 5
  });
  assert.throws(() => calculate(p, c), /three|3/);
  p.peers.push({
    reviewerId: new mongoose.Types.ObjectId(),
    reviewerType: 'TeamMember',
    status: 'SUBMITTED',
    rating: 4
  }, {
    reviewerId: new mongoose.Types.ObjectId(),
    reviewerType: 'TeamMember',
    status: 'SUBMITTED',
    rating: 3
  });
  assert.equal(calculate(p, c).peerCount, 3);
});
test('employee projection excludes drafts, private notes, calibration, raw peer responses and HR reasons', () => {
  const p = example();
  p.manager.status = 'DRAFT';
  p.appraisal = {
    status: 'CALIBRATION',
    calibration: {
      rating: 2,
      reason: 'PRIVATE CALIBRATION'
    },
    publications: [],
    appeals: []
  };
  p.feedback.push({
    authorId: managerId,
    authorType: 'TeamMember',
    visibility: 'AUTHOR_PRIVATE',
    text: 'PRIVATE NOTE'
  }, {
    authorId: managerId,
    authorType: 'TeamMember',
    visibility: 'EMPLOYEE_SHARED',
    text: 'SHARED'
  });
  p.checkins.push({
    authorId: managerId,
    authorType: 'TeamMember',
    privateNotes: 'PRIVATE CHECKIN',
    sharedSummary: 'SHARED CHECKIN'
  });
  p.peers.push({
    reviewerId: new mongoose.Types.ObjectId(),
    reviewerType: 'TeamMember',
    status: 'SUBMITTED',
    rating: 1,
    comments: 'PRIVATE PEER'
  });
  const output = visibleParticipant(p, {
    id: String(employeeId),
    type: 'TeamMember'
  }, {
    hr: false,
    peerMinimum: 3
  });
  const json = JSON.stringify(output);
  for (const word of ['PRIVATE MANAGER', 'PRIVATE NOTE', 'PRIVATE CHECKIN', 'PRIVATE CALIBRATION', 'PRIVATE PEER']) assert.ok(!json.includes(word), word);
  assert.ok(json.includes('SHARED'));
  assert.equal(output.appraisal.status, 'NOT_RELEASED');
  assert.equal(output.peerSummary.average, undefined);
});
test('assigned peer receives only minimal task context; unrelated actor is denied', () => {
  const p = example(),
    reviewer = new mongoose.Types.ObjectId();
  p.peers.push({
    reviewerId: reviewer,
    reviewerType: 'TeamMember',
    status: 'PENDING'
  });
  const view = visibleParticipant(p, {
    id: String(reviewer),
    type: 'TeamMember'
  }, {
    hr: false
  });
  assert.equal(view.peerOnly, true);
  assert.equal(view.goals, undefined);
  assert.equal(view.manager, undefined);
  assert.equal(view.employeeEmail, undefined);
  assert.throws(() => visibleParticipant(p, {
    id: String(new mongoose.Types.ObjectId()),
    type: 'TeamMember'
  }, {
    hr: false
  }), /Record not found/);
});
test('published result stays visible while unpublished recalibration remains restricted', () => {
  const p = example();
  p.appraisal = {
    status: 'CALIBRATION',
    calibration: {
      rating: 1,
      reason: 'RESTRICTED'
    },
    publications: [{
      version: 1,
      rating: 4,
      summary: 'RELEASED SUMMARY'
    }]
  };
  const output = visibleParticipant(p, {
    id: String(employeeId),
    type: 'TeamMember'
  }, {
    hr: false
  });
  assert.equal(output.appraisal.publications[0].rating, 4);
  assert.equal(output.appraisal.calibration, undefined);
});
test('mongoose schemas validate actor type and cycle status without touching employee collections', async () => {
  const c = new PerformanceCycle({
    workspaceId: owner,
    name: 'Cycle',
    start: new Date(),
    end: new Date(),
    goalDeadline: new Date(),
    selfDeadline: new Date(),
    managerDeadline: new Date(),
    peerDeadline: new Date(),
    ackDeadline: new Date(),
    config: {
      ...config,
      approverId: owner,
      approverType: 'Invalid'
    }
  });
  await assert.rejects(c.validate());
});
test('HR access does not reveal the actor own unreleased appraisal', () => {
  const p = example();
  p.appraisal = {
    status: 'CALIBRATION',
    calibration: {
      rating: 2,
      reason: 'PRIVATE'
    },
    publications: []
  };
  const v = visibleParticipant(p, {
    id: String(employeeId),
    type: 'TeamMember'
  }, {
    hr: true,
    peerMinimum: 3
  });
  assert.equal(v.appraisal.calibration, undefined);
  assert.equal(v.manager.summary, undefined);
});

test('scoring independently rejects unverified goal evidence', () => {
  const p = example();
  p.manager.goalRatings = {[String(p.goals[0]._id)]: 4};
  p.manager.competencyRatings = {Ownership: 4};
  p.goals[0].verified = false;
  assert.throws(() => calculate(p, config), /Verify the evidence/);
});
test('employee projection distinguishes receipt pending, completed and an open appeal', () => {
  const p = example();
  const view = () => visibleParticipant(p, {id:String(employeeId),type:'TeamMember'}, {hr:true});
  p.appraisal = {status:'ACKNOWLEDGEMENT_PENDING',publications:[{version:1,rating:4,summary:'Shared'}],appeals:[]};
  assert.equal(view().appraisal.status, 'ACKNOWLEDGEMENT_PENDING');
  p.appraisal.publications[0].acknowledgedAt = new Date();
  assert.equal(view().appraisal.status, 'COMPLETED');
  p.appraisal.appeals = [{id:'a',status:'OPEN',internalNotes:'private'}];
  assert.equal(view().appraisal.status, 'APPEAL_OPEN');
  assert.equal(view().appraisal.appeals[0].internalNotes, undefined);
});
