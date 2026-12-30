import mongoose, { Document, Schema } from 'mongoose';

/**
 * A workspace-wide holiday on one calendar date. It is NOT a working day:
 *   - leave days falling on it are not deducted from anyone's balance,
 *   - nobody is marked absent (or auto-deducted Earned Leave) for it,
 *   - payroll does not count it as a working day (so no loss-of-pay).
 * Weekly offs (Sat/Sun…) live on the Shift, not here.
 */
export interface IHoliday extends Document {
  workspaceId: mongoose.Types.ObjectId; // the workspace owner (User) this belongs to
  date:        Date;                    // IST start-of-day instant (same convention as Attendance.date)
  dateKey:     string;                  // "YYYY-MM-DD" in IST — the unit the unique index and lookups use
  name:        string;
  type:        'gazetted' | 'flexi'; // gazetted = office closed; flexi = open, people may take it as flexi leave
  description: string;

  createdBy?:      mongoose.Types.ObjectId;
  createdByModel?: 'User' | 'TeamMember';

  isDeleted:  boolean;
  deletedAt?: Date | null;
}

const HolidaySchema = new Schema<IHoliday>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    date:        { type: Date,   required: true },
    dateKey:     { type: String, required: true },
    name:        { type: String, required: true, trim: true, maxlength: 100 },
    type:        { type: String, enum: ['gazetted', 'flexi'], default: 'gazetted' },
    description: { type: String, default: '', trim: true, maxlength: 300 },

    createdBy:      { type: Schema.Types.ObjectId },
    createdByModel: { type: String, enum: ['User', 'TeamMember'] },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date,    default: null  },
  },
  { timestamps: true }
);

// One holiday per date per workspace; partial so a deleted holiday's date can be re-used.
HolidaySchema.index({ workspaceId: 1, dateKey: 1 }, { unique: true, partialFilterExpression: { isDeleted: false } });
HolidaySchema.index({ workspaceId: 1, date: 1 });

export default mongoose.model<IHoliday>('Holiday', HolidaySchema);
