import mongoose, { Document, Schema } from 'mongoose';

export interface IShift extends Document {
  createdBy:           mongoose.Types.ObjectId;
  name:                string;
  startTime:           string; // "HH:MM" 24h, e.g. "09:00"
  endTime:             string; // "HH:MM" 24h, e.g. "18:00"
  workDays:            number[]; // 0=Sun, 1=Mon … 6=Sat
  gracePeriodMinutes:  number;
  isDefault:           boolean;

  isDeleted:  boolean;
  deletedAt?: Date | null;
}

const ShiftSchema = new Schema<IShift>(
  {
    createdBy:          { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name:               { type: String, required: true, trim: true },
    startTime:          { type: String, required: true, match: /^\d{2}:\d{2}$/ },
    endTime:            { type: String, required: true, match: /^\d{2}:\d{2}$/ },
    workDays:           { type: [Number], default: [1, 2, 3, 4, 5] },
    gracePeriodMinutes: { type: Number, default: 0, min: 0 },
    isDefault:          { type: Boolean, default: false },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date,    default: null  },
  },
  { timestamps: true }
);

// Only one default shift per workspace
ShiftSchema.index({ createdBy: 1, isDefault: 1 });
ShiftSchema.index({ createdBy: 1, isDeleted: 1 });

export default mongoose.model<IShift>('Shift', ShiftSchema);
