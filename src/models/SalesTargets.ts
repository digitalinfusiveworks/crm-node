import { Schema, model } from 'mongoose';
const id = Schema.Types.ObjectId;
const historySchema = new Schema({
  actorId: { type: id, required: true }, action: String, at: { type: Date, default: Date.now },
  version: Number, before: Schema.Types.Mixed, after: Schema.Types.Mixed,
}, { _id: false });
const allocationSchema = new Schema({
  ownerId: { type: id, required: true }, ownerModel: { type: String, enum: ['User', 'TeamMember'], required: true },
  ownerName: String, value: { type: Number, required: true, min: 0.01 },
});
const targetSchema = new Schema({
  workspaceId: { type: id, required: true, index: true },
  name: { type: String, required: true, maxlength: 150 }, description: { type: String, maxlength: 2000, default: '' },
  ownerType: { type: String, enum: ['Organization', 'Department', 'Team', 'Individual'], required: true },
  ownerId: { type: id, required: true }, ownerModel: { type: String, enum: ['User', 'TeamMember', 'EmployeeTeam', 'Department'], required: true }, ownerName: String,
  // Freeze assignment membership so later team changes do not silently rewrite target attribution.
  participants: [{ ownerId: { type: id, required: true }, ownerModel: { type: String, enum: ['User', 'TeamMember'], required: true }, name: String, _id: false }],
  period: { type: String, enum: ['Daily', 'Weekly', 'Monthly', 'Quarterly', 'Yearly', 'Custom'], required: true },
  startDate: { type: Date, required: true }, endDate: { type: Date, required: true }, timezone: { type: String, default: 'Asia/Kolkata' },
  metric: { type: String, enum: ['revenue', 'deals_won', 'pipeline_value', 'qualified_opportunities', 'win_rate', 'incoming_conversion_rate'], required: true },
  minimumDeals: { type: Number, min: 1, default: 1 },
  targetValue: { type: Number, required: true, min: 0.01 }, currency: { type: String, required: true },
  status: { type: String, enum: ['Active', 'Paused', 'Completed'], default: 'Active' },
  allocations: { type: [allocationSchema], default: [] },
  finalMetrics: {
    _id: false,
    capturedAt: Date,
    target: Schema.Types.Mixed,
    allocations: Schema.Types.Mixed,
    memberContributions: Schema.Types.Mixed,
  },
  version: { type: Number, default: 1 }, history: { type: [historySchema], default: [] },
  createdBy: { type: id, required: true }, isDeleted: { type: Boolean, default: false },
}, { timestamps: true });
targetSchema.index({ workspaceId: 1, isDeleted: 1, startDate: 1, endDate: 1 });
targetSchema.index({ workspaceId: 1, 'participants.ownerId': 1 });
targetSchema.index({ isDeleted: 1, 'finalMetrics.capturedAt': 1, endDate: 1 });
export const SalesTarget = model('SalesTarget', targetSchema);
