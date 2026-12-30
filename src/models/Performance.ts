import mongoose, { Schema } from 'mongoose';
const O = Schema.Types.ObjectId;
const event = new Schema({
  at: {
    type: Date,
    default: Date.now
  },
  actorId: O,
  actorType: String,
  action: String,
  reason: String,
  revision: Number
}, {
  _id: false
});
const base = {
  workspaceId: {
    type: O,
    required: true,
    index: true
  },
  createdBy: O,
  history: {
    type: [event],
    default: []
  }
};
function model(name: string, fields: any, indexes: any[] = []) {
  const schema = new Schema({
    ...base,
    ...fields
  }, {
    timestamps: true,
    optimisticConcurrency: true
  });
  for (const [key, opts] of indexes) schema.index(key, opts);
  return mongoose.model<any>(name, schema);
}
const question = new Schema({
  key: {
    type: String,
    required: true
  },
  label: {
    type: String,
    required: true
  },
  required: {
    type: Boolean,
    default: true
  },
  rated: {
    type: Boolean,
    default: false
  }
}, {
  _id: false
});
const config = new Schema({
  goalWeight: {
    type: Number,
    default: 60
  },
  competencyWeight: {
    type: Number,
    default: 40
  },
  peerWeight: {
    type: Number,
    default: 0
  },
  requiredSelf: {
    type: Boolean,
    default: true
  },
  requiredCalibration: {
    type: Boolean,
    default: true
  },
  peerMinimum: {
    type: Number,
    default: 3
  },
  questions: {
    type: [question],
    default: [{
      key: 'achievements',
      label: 'Achievements',
      required: true,
      rated: false
    }, {
      key: 'development',
      label: 'Development priorities',
      required: true,
      rated: false
    }]
  },
  competencies: {
    type: [String],
    default: ['Ownership', 'Communication', 'Execution']
  },
  assignmentVersion: Number,
  managerId: O,
  managerType: {type: String, enum: ['User', 'TeamMember']},
  managerName: String,
  hrId: O,
  hrType: {type: String, enum: ['User', 'TeamMember']},
  hrName: String,
  reviewerId: O,
  reviewerType: {type: String, enum: ['User', 'TeamMember']},
  reviewerName: String,
  approverName: String,
  approverId: {
    type: O,
    required: true
  },
  approverType: {
    type: String,
    enum: ['User', 'TeamMember'],
    required: true
  },
  formTemplateRef: String,
  competencyTemplateRef: String,
  policyConfirmed: {
    type: Boolean,
    default: false
  },
  version: {
    type: Number,
    default: 1
  }
}, {
  _id: false
});
export const PerformanceTemplate = model('PerformanceTemplate', {
  name: {
    type: String,
    required: true
  },
  kind: {
    type: String,
    enum: ['FORM', 'COMPETENCY', 'RATING'],
    required: true
  },
  version: {
    type: Number,
    default: 1
  },
  status: {
    type: String,
    enum: ['DRAFT', 'PUBLISHED', 'ARCHIVED'],
    default: 'DRAFT'
  },
  questions: [question],
  competencies: [String],
  description: String
}, [[{
  workspaceId: 1,
  kind: 1,
  name: 1,
  version: 1
}, {
  unique: true
}]]);
export const PerformanceCycle = model('PerformanceCycle', {
  pendingStageNotification: Schema.Types.Mixed,
  dateOnly: {type: Boolean, default: false},
  name: {
    type: String,
    required: true
  },
  description: String,
  type: {
    type: String,
    default: 'ANNUAL'
  },
  timezone: {
    type: String,
    default: 'Asia/Kolkata'
  },
  start: {
    type: Date,
    required: true
  },
  end: {
    type: Date,
    required: true
  },
  goalDeadline: {
    type: Date,
    required: true
  },
  selfDeadline: {
    type: Date,
    required: true
  },
  managerDeadline: {
    type: Date,
    required: true
  },
  peerDeadline: {
    type: Date,
    required: true
  },
  ackDeadline: {
    type: Date,
    required: true
  },
  status: {
    type: String,
    enum: ['DRAFT', 'GOAL_SETTING', 'IN_PROGRESS', 'SELF_ASSESSMENT', 'MANAGER_REVIEW', 'CALIBRATION', 'FINALIZATION', 'COMPLETED', 'CANCELLED'],
    default: 'DRAFT'
  },
  eligibility: {
    type: Schema.Types.Mixed,
    default: {}
  },
  config: {
    type: config,
    required: true
  },
  rosterFrozenAt: Date,
  revisionReason: String
}, [[{
  workspaceId: 1,
  status: 1,
  start: -1
}, {}]]);
const goal = new Schema({
  deliveryStage: {type:String,enum:['NOT_STARTED','IN_PROGRESS','PARTIALLY_COMPLETED','READY_FOR_REVIEW','REWORK_IN_PROGRESS']},
  workStatus: {type:String,enum:['ON_TRACK','AT_RISK','BLOCKED','ON_HOLD','WAITING_FOR_INPUT','WAITING_FOR_DEPENDENCY']},
  title: {
    type: String,
    required: true
  },
  description: String,
  metric: {
    type: String,
    enum: ['HIGHER', 'LOWER', 'BINARY', 'MILESTONE', 'MANUAL'],
    default: 'HIGHER'
  },
  baseline: {
    type: Number,
    default: 0
  },
  target: {
    type: Number,
    default: 100
  },
  unit: String,
  current: {
    type: Number,
    default: 0
  },
  weight: {
    type: Number,
    required: true
  },
  due: Date,
  agreement: {
    type: String,
    enum: ['DRAFT', 'SUBMITTED', 'CHANGES_REQUIRED', 'APPROVED'],
    default: 'DRAFT'
  },
  status: {
    type: String,
    enum: ['NOT_STARTED', 'IN_PROGRESS', 'AT_RISK', 'COMPLETED', 'CANCELLED'],
    default: 'NOT_STARTED'
  },
  verified: {
    type: Boolean,
    default: false
  },
  approvedAt: Date,
  approvedByName: String,
  approvedById: O,
  verifiedAt: Date,
  verifiedByName: String,
  verifiedById: O,
  verifiedByRole: String,
  activity: [Schema.Types.Mixed],
  milestones: [{
    title: String,
    weight: Number,
    done: Boolean
  }],
  manualRating: Number,
  version: {
    type: Number,
    default: 1
  },
  versions: [Schema.Types.Mixed],
  progress: [{
    fileIds: [O],
    files: [{fileId: O, name: String, mime: String, size: Number}],
    links: [String],
    at: Date,
    value: Number,
    note: String,
    actorId: O,
    actorType: String,
    actorName: String,
    actorRole: String,
    previous: Number,
    delta: Number,
    mode: String,
    status: String, deliveryStage: String, workStatus: String
  }],
  comments: String
});
const assessment = new Schema({
  status: {
    type: String,
    enum: ['OPEN', 'DRAFT', 'SUBMITTED', 'LOCKED'],
    default: 'OPEN'
  },
  answers: {
    type: Schema.Types.Mixed,
    default: {}
  },
  ratingPolicyVersion: Number,
  goalRatingReasons: { type: Schema.Types.Mixed, default: {} },
  ratingChanges: [Schema.Types.Mixed],
  goalRatings: {
    type: Schema.Types.Mixed,
    default: {}
  },
  competencyRatings: {
    type: Schema.Types.Mixed,
    default: {}
  },
  summary: String,
  submittedAt: Date,
  actorId: O,
  actorType: String,
  versions: [Schema.Types.Mixed]
}, {
  _id: false
});
const peer = new Schema({
  reviewerId: {
    type: O,
    required: true
  },
  reviewerType: {
    type: String,
    enum: ['User', 'TeamMember'],
    required: true
  },
  source: {
    type: String,
    default: 'PEER'
  },
  status: {
    type: String,
    enum: ['PENDING', 'DRAFT', 'SUBMITTED', 'DECLINED'],
    default: 'PENDING'
  },
  rating: Number,
  comments: String,
  submittedAt: Date
});
const feedback = new Schema({
  authorId: O,
  authorType: String,
  type: String,
  visibility: {
    type: String,
    enum: ['AUTHOR_PRIVATE', 'EMPLOYEE_SHARED', 'REVIEW_TEAM', 'HR_RESTRICTED'],
    required: true
  },
  text: String,
  at: {
    type: Date,
    default: Date.now
  }
});
const checkin = new Schema({
  date: Date,
  agenda: String,
  sharedSummary: String,
  privateNotes: String,
  authorId: O,
  authorType: String,
  status: {
    type: String,
    enum: ['SCHEDULED', 'COMPLETED', 'CANCELLED'],
    default: 'SCHEDULED'
  },
  actions: [{
    title: String,
    ownerId: O,
    due: Date,
    status: {
      type: String,
      enum: ['PLANNED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'],
      default: 'PLANNED'
    }
  }]
});
const development = new Schema({
  objective: String,
  competency: String,
  ownerId: O,
  mentor: String,
  due: Date,
  status: {
    type: String,
    enum: ['PLANNED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'],
    default: 'PLANNED'
  },
  evidence: String
});
export const PerformanceParticipant = model('PerformanceParticipant', {
  roleAssignmentVersion: Number,
  hrId: O,
  hrType: {type: String, enum: ['User', 'TeamMember']},
  hrName: String,
  pendingNotifications: {type: [Schema.Types.Mixed], default: []},
  cycleId: {
    type: O,
    required: true
  },
  employeeId: {
    type: O,
    required: true
  },
  employeeName: String,
  employeeEmail: String,
  employeeCode: String,
  managerName: String,
  managerId: O,
  managerType: {
    type: String,
    enum: ['User', 'TeamMember']
  },
  departmentId: O,
  departmentName: String,
  locationId: O,
  locationName: String,
  status: {
    type: String,
    enum: ['ACTIVE', 'EXCLUDED'],
    default: 'ACTIVE'
  },
  excludedReason: String,
  goals: {
    type: [goal],
    default: []
  },
  goalSetRevision: {
    type: Number,
    default: 0
  },
  self: {
    type: assessment,
    default: () => ({})
  },
  manager: {
    type: assessment,
    default: () => ({})
  },
  peers: {
    type: [peer],
    default: []
  },
  feedback: {
    type: [feedback],
    default: []
  },
  checkins: {
    type: [checkin],
    default: []
  },
  development: {
    type: [development],
    default: []
  },
  appraisal: {
    type: Schema.Types.Mixed,
    default: () => ({
      status: 'MANAGER_REVIEW',
      publications: [],
      appeals: []
    })
  },
  exceptions: {
    type: [Schema.Types.Mixed],
    default: []
  }
}, [[{
  workspaceId: 1,
  cycleId: 1,
  employeeId: 1
}, {
  unique: true
}], [{
  workspaceId: 1,
  managerId: 1,
  cycleId: 1
}, {}], [{
  workspaceId: 1,
  employeeId: 1,
  updatedAt: -1
}, {}]]);
export const PerformanceRecommendation = model('PerformanceRecommendation', {
  participantId: {
    type: O,
    required: true
  },
  type: {
    type: String,
    enum: ['PROMOTION', 'COMPENSATION'],
    required: true
  },
  appraisalApprovalAt: {
    type: Date,
    required: true
  },
  proposal: {
    type: String,
    required: true
  },
  amount: Number,
  currency: String,
  effectiveDate: Date,
  status: {
    type: String,
    enum: ['DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED', 'EXPORTED'],
    default: 'DRAFT'
  },
  approvedBy: O,
  exportedAt: Date
}, [[{
  workspaceId: 1,
  participantId: 1
}, {}]]);
export const PerformanceFile = model('PerformanceFile', {
  goalId: O,
  participantId: {
    type: O,
    required: true
  },
  ownerId: O,
  ownerType: String,
  name: String,
  mime: String,
  size: Number,
  key: {
    type: String,
    select: false
  },
  visibility: {
    type: String,
    enum: ['EMPLOYEE_SHARED', 'REVIEW_TEAM'],
    required: true
  },
  status: {
    type: String,
    enum: ['PENDING', 'CONFIRMED', 'DELETED'],
    default: 'PENDING'
  }
}, [[{
  workspaceId: 1,
  participantId: 1,
  status: 1
}, {}]]);
export const PerformanceEvent = model('PerformanceEvent', {
  key: {
    type: String,
    required: true
  },
  recipientId: O,
  title: String,
  message: String,
  link: String,
  status: {
    type: String,
    enum: ['PENDING', 'DONE', 'FAILED'],
    default: 'PENDING'
  },
  attempts: {
    type: Number,
    default: 0
  },
  lastError: String
}, [[{
  workspaceId: 1,
  key: 1
}, {
  unique: true
}], [{
  status: 1,
  createdAt: 1
}, {}]]);
