/**
 * Per-module rules for the generic file upload service (src/controllers/files.ts).
 * Add a new module here to make it usable — no other config needed to start
 * accepting uploads for it; wiring a specific feature (e.g. showing an
 * attachment on the Client Directory UI) is a separate, later step.
 */

export type FileModule =
  | "avatar"
  | "companyLogo"
  | "blogCoverImage"
  | "supportTicketAttachment"
  | "clientDocument"
  | "contractDocument"
  | "brandAsset"
  | "formSubmissionFile"
  | "identityDocument"
  | "taskAttachment"
  | "projectDocument"
  | "commentAttachment"
  | "expenseDocument"
  | "wfhAttachment"
  | "fieldVisit"
  | "generic";

const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];

const DOCUMENT_TYPES = [
  ...IMAGE_TYPES,
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "text/csv",
  "application/json",
  "text/plain",
];

// Short screen recordings and phone videos for comments. Only formats every current
// browser plays natively, so the thread can show them inline with a normal <video> tag.
const VIDEO_TYPES = [
  "video/mp4",
  "video/webm",
  "video/quicktime",
];

// Archives are allowed on project/task attachments — a design handoff is
// routinely a zip. Executables and scripts are deliberately absent: the
// bucket serves files back into customers' browsers, so .svg (an image by
// every UI convention that can carry <script>), .html and .js are stored
// XSS waiting to happen, and .exe/.bat would make this a malware channel
// between one customer's staff and another's.
const ARCHIVE_TYPES = [
  "application/zip",
  "application/x-zip-compressed",
  "application/x-7z-compressed",
  "application/vnd.rar",
  "application/x-rar-compressed",
];

const MB = 1024 * 1024;

export const FILE_MODULE_RULES: Record <
  FileModule,
  { allowedMimeTypes: string[]; maxSizeBytes: number }
> = {
  avatar: { allowedMimeTypes: IMAGE_TYPES, maxSizeBytes: 5 * MB },
  companyLogo: { allowedMimeTypes: IMAGE_TYPES, maxSizeBytes: 5 * MB },
  blogCoverImage: { allowedMimeTypes: IMAGE_TYPES, maxSizeBytes: 5 * MB },
  supportTicketAttachment: {
    allowedMimeTypes: DOCUMENT_TYPES,
    maxSizeBytes: 20 * MB,
  },
  brandAsset: { allowedMimeTypes: ['image/png','image/jpeg','image/webp','image/svg+xml','application/pdf','font/ttf','font/otf','font/woff','font/woff2','application/zip','application/x-zip-compressed'], maxSizeBytes: 50 * MB },
  contractDocument: { allowedMimeTypes: ['application/pdf','application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document'], maxSizeBytes: 20 * MB },
  clientDocument: { allowedMimeTypes: DOCUMENT_TYPES, maxSizeBytes: 20 * MB },
  formSubmissionFile: {
    allowedMimeTypes: DOCUMENT_TYPES,
    maxSizeBytes: 20 * MB,
  },
  identityDocument: {
    allowedMimeTypes: [
      "application/pdf",
      ...IMAGE_TYPES.filter((t) => t !== "image/gif"),
    ],
    maxSizeBytes: 10 * MB,
  },
  taskAttachment: {
    allowedMimeTypes: [...DOCUMENT_TYPES, ...ARCHIVE_TYPES],
    maxSizeBytes: 25 * MB,
  },
  projectDocument: {
    allowedMimeTypes: [...DOCUMENT_TYPES, ...ARCHIVE_TYPES],
    maxSizeBytes: 50 * MB,
  },
  commentAttachment: {
    allowedMimeTypes: [...DOCUMENT_TYPES, ...VIDEO_TYPES],
    maxSizeBytes: 50 * MB,
  },
  expenseDocument: { allowedMimeTypes: DOCUMENT_TYPES, maxSizeBytes: 20 * MB },
  wfhAttachment: { allowedMimeTypes: DOCUMENT_TYPES, maxSizeBytes: 10 * MB },
  fieldVisit: { allowedMimeTypes: ["application/pdf", "image/jpeg", "image/png", "image/webp"], maxSizeBytes: 10 * MB },
  generic: { allowedMimeTypes: DOCUMENT_TYPES, maxSizeBytes: 20 * MB },
};

export const FILE_MODULE_KEYS = Object.keys(FILE_MODULE_RULES) as FileModule[];

export function isFileModule(value: string): value is FileModule {
  return FILE_MODULE_KEYS.includes(value as FileModule);
}

export function validateFileUpload(
  module: FileModule,
  mimeType: string,
  sizeBytes: number,
): string | null {
  const rules = FILE_MODULE_RULES[module];
  if (!rules) return `Unknown file module: ${module}`;
  if (!rules.allowedMimeTypes.includes(mimeType)) {
    return `File type ${mimeType} is not allowed for ${module}`;
  }
  if (sizeBytes > rules.maxSizeBytes) {
    return `File exceeds the ${Math.floor(rules.maxSizeBytes / MB)}MB limit for ${module}`;
  }
  return null;
}
