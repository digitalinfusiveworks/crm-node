import mongoose, { Document, Schema, Types } from 'mongoose';

/**
 * One row per server-side anomaly: every HTTP response with status >= 500,
 * plus uncaught process errors and failed cron jobs.
 * Rows expire automatically (ERROR_LOG_TTL_DAYS, default 90).
 */
export interface IErrorLog extends Document {
  source: 'http' | 'process' | 'job';
  level: 'error' | 'fatal';
  statusCode?: number;
  method?: string;
  path?: string;            // req.originalUrl without the query string
  route?: string;           // matched pattern, e.g. /api/leads/:id
  message: string;
  errorName?: string;
  stack?: string;
  responseBody?: any;       // what the client was sent (redacted)
  requestId?: string;       // also returned to the client as X-Request-Id
  userId?: string;
  workspaceId?: string;
  accountType?: string;
  ip?: string;
  userAgent?: string;
  query?: any;
  body?: any;               // redacted + truncated
  durationMs?: number;
  jobName?: string;
  fingerprint: string;      // groups identical failures
  env?: string;
  resolved: boolean;
  resolvedBy?: Types.ObjectId;
  resolvedAt?: Date;
  createdAt: Date;
}

const ttlDays = Math.max(1, Number(process.env.ERROR_LOG_TTL_DAYS ?? 90));

const ErrorLogSchema = new Schema<IErrorLog>(
  {
    source:       { type: String, enum: ['http', 'process', 'job'], default: 'http', index: true },
    level:        { type: String, enum: ['error', 'fatal'], default: 'error' },
    statusCode:   { type: Number, index: true },
    method:       String,
    path:         { type: String, index: true },
    route:        String,
    message:      { type: String, required: true },
    errorName:    String,
    stack:        String,
    responseBody: Schema.Types.Mixed,
    requestId:    { type: String, index: true },
    userId:       String,
    workspaceId:  { type: String, index: true },
    accountType:  String,
    ip:           String,
    userAgent:    String,
    query:        Schema.Types.Mixed,
    body:         Schema.Types.Mixed,
    durationMs:   Number,
    jobName:      String,
    fingerprint:  { type: String, required: true, index: true },
    env:          String,
    resolved:     { type: Boolean, default: false },
    resolvedBy:   { type: Schema.Types.ObjectId, ref: 'User' },
    resolvedAt:   Date,
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

ErrorLogSchema.index({ createdAt: -1 });
ErrorLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: ttlDays * 86400 });
ErrorLogSchema.index({ resolved: 1, createdAt: -1 });

export default mongoose.model<IErrorLog>('ErrorLog', ErrorLogSchema);
