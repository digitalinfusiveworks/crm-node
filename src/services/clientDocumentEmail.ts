import { Request } from 'express';
import crypto from 'crypto';
import User from '../models/User';
import FileAsset from '../models/FileAsset';
import { ClientDocument as D, ClientDocumentVersion as V, ClientDocumentFileLink as L, ClientDocumentEvent as E } from '../models/ClientDocument';
import { assertAccess, getDocument, workspace } from './clientDocumentAccess';
import { editable, fail, text, visibleStatus } from './clientDocumentRules';
import { getBrevoEmailProvider, getEmailProvider } from './emailProvider';
import { isLiveEmailProvider, sesIsOn } from './emailProviderNames';
import { simpleEmailHtml } from './emailLayout';
import { getPresignedDownloadUrl } from './s3Service';

const emailPattern = /^[^\s@<>\r\n]+@[^\s@<>\r\n]+\.[^\s@<>\r\n]+$/;
export function emailAddress(value: unknown, field: string) {
  const address = text(value, field, 320, true).toLowerCase();
  if (!emailPattern.test(address)) fail(400, 'VALIDATION_ERROR', `Enter a valid ${field} email address.`);
  return address;
}
/** SES (with its Brevo backup) once it is switched on, Brevo until then. */
export const documentProvider = () => sesIsOn() ? getEmailProvider() : getBrevoEmailProvider();

export async function documentEmailSettings(w: unknown) {
  const owner: any = await User.findById(w).select('name email').lean();
  const development = process.env.NODE_ENV === 'development';
  return {
    simulated: development,
    enabled: development || (process.env.NODE_ENV === 'production' && (sesIsOn() || (!!process.env.BREVO_SMTP_LOGIN && !!process.env.BREVO_SMTP_KEY)) && emailPattern.test(process.env.EMAIL_FROM_ADDRESS || '')),
    fromAddress: process.env.EMAIL_FROM_ADDRESS || '',
    fromName: process.env.EMAIL_FROM_NAME || process.env.PRODUCT_NAME || 'Cubigent',
    replyTo: process.env.CLIENT_DOCUMENT_REPLY_TO || owner?.email || '',
  };
}
export function documentEmailTemplate(input: { clientName: string; title: string; number: string; version: number; replyTo: string; company: string }) {
  const subject = `Please review and sign: ${input.title} — ${input.number} (v${input.version})`.replace(/[\r\n]+/g, ' ');
  const body = `Dear ${input.clientName},\n\nPlease find attached ${input.title} (${input.number}, version ${input.version}) for your review and signature.\n\nPlease review and sign the document, then reply with the signed copy attached. Your reply will go to ${input.replyTo}. You may also email the signed copy directly to that address, mentioning ${input.number} in the subject.\n\nIf you have any questions or require changes, please contact us at ${input.replyTo}.\n\nRegards,\n${input.company}\n\nThis email was sent automatically. The sender address may not be monitored; please use the reply address shown above.`;
  return { subject, text: body, html: simpleEmailHtml({ brandName: input.company, external: true, title: subject, text: body, signOff: '', reason: 'You received this email because a document was sent to you for review and signature.' }) };
}

// SMTP is outside any transaction/retried callback. The atomic version claim
// blocks duplicate sends across processes. Unknown delivery never auto-retries.
export async function sendDocumentEmail(req: Request) {
  await assertAccess(req, 'update');
  const { d, client } = await getDocument(req, req.params.id);
  if (d.sourceMode !== 'upload') fail(409, 'QUOTATION_WORKFLOW', 'Use the quotation workflow to send this proposal.');
  const v: any = await V.findOne({ _id: d.currentVersionId, workspaceId: workspace(req), documentId: d._id });
  if (!v) fail(404, 'NOT_FOUND', 'Document version not found.');
  const recipient = emailAddress(req.body.recipient, 'client');
  const replyTo = emailAddress(req.body.replyTo, 'receiving');
  if (/^(no[._-]?reply|do[._-]?not[._-]?reply)([+._-]|@)/i.test(replyTo)) fail(400, 'VALIDATION_ERROR', 'Use a monitored receiving email address, not a noreply address.');
  const operationKey = text(req.get('Idempotency-Key'), 'Idempotency-Key', 160, true);
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify([recipient, replyTo])).digest('hex');
  const simulated = process.env.NODE_ENV === 'development';
  if (v.emailDispatch?.state === 'SIMULATED' && !simulated) fail(409, 'SIMULATED_VERSION', 'This version was only simulated in development. Create a new draft version before sending a real email.');
  if (['SENT', 'SIMULATED'].includes(v.emailDispatch?.state) && v.emailDispatch.operationKey === operationKey && v.emailDispatch.fingerprint === fingerprint) return;
  if (v.emailDispatch?.state === 'SENDING' || v.emailDispatch?.state === 'UNCERTAIN') fail(409, 'DELIVERY_UNCERTAIN', 'Sending is in progress or its outcome is uncertain. Check the email provider before any manual follow-up. Automatic resend is blocked.');
  if (v.sentAt || v.executionStatus !== 'Draft') fail(409, 'ALREADY_SENT', 'This document version has already been sent or signed. It cannot be sent again.');
  if (req.body.expectedDocumentRevision !== d.revision || req.body.expectedVersionRevision !== v.revision || String(req.body.versionId) !== String(v._id)) fail(409, 'REVISION_CONFLICT', 'This document changed. Reload it before sending.');
  editable(v);
  if (visibleStatus(v) === 'Expired' || (v.expiresAt && new Date(v.expiresAt) <= new Date())) fail(409, 'EXPIRED', 'Create a new version before sending an expired document.');
  const settings = await documentEmailSettings(d.workspaceId);
  if (!settings.enabled) fail(503, 'EMAIL_NOT_CONFIGURED', 'Email delivery is not configured. Ask your administrator to set it up.');
  const provider = settings.simulated ? null : documentProvider();
  if (!settings.simulated && !isLiveEmailProvider(provider?.name)) fail(503, 'EMAIL_NOT_CONFIGURED', 'Email delivery must be set up before sending client documents.');
  if (!v.originalFileId) fail(400, 'FILE_REQUIRED', 'Upload and attach the original document before sending.');
  const link = await L.findOne({documentId:d._id,versionId:v._id,fileId:v.originalFileId,workspaceId:d.workspaceId,role:'original',claimedAt:{$ne:null},unlinkedAt:null});
  const file: any = link && await FileAsset.findOne({_id:v.originalFileId,workspaceId:d.workspaceId,module:'contractDocument',status:'confirmed'});
  if (!file) fail(400, 'FILE_REQUIRED', 'Upload and attach the original document before sending.');
  // Application limit includes room for MIME/base64 overhead.
  if (file.sizeBytes > 15 * 1024 * 1024) fail(413, 'EMAIL_ATTACHMENT_TOO_LARGE', 'Email attachments must be 15 MiB or smaller. Upload a smaller document.');
  const url = settings.simulated ? '' : await getPresignedDownloadUrl({key:file.key,downloadFileName:file.originalName,expiresInSeconds:600});
  const mail = documentEmailTemplate({clientName:client.companyName,title:d.title,number:d.documentNumber,version:v.versionNumber,replyTo,company:settings.fromName});
  const claim = crypto.randomUUID();
  const claimed = await V.findOneAndUpdate({_id:v._id,workspaceId:d.workspaceId,revision:v.revision,executionStatus:'Draft',lockedAt:null,'emailDispatch.state':{$nin:['SENDING','UNCERTAIN','SENT','SIMULATED']}},{$set:{lockedAt:new Date(),emailDispatch:{state:'SENDING',claim,operationKey,fingerprint,recipient,replyTo,subject:mail.subject,startedAt:new Date()}},$inc:{revision:1}},{returnDocument:'after'});
  if (!claimed) fail(409, 'REVISION_CONFLICT', 'This version changed or is already being sent. Reload the document.');
  let accepted = false;
  try {
    const result: { messageId: string; provider?: string } = settings.simulated ? {messageId:`simulated-${claim}`} : await provider!.send({workspaceId:String(d.workspaceId),to:recipient,replyTo,...mail,attachments:[{filename:file.originalName,path:url,contentType:file.mimeType}]});
    accepted = !settings.simulated;
    const now = new Date();
    const updated = await V.updateOne({_id:v._id,'emailDispatch.claim':claim},{$set:{executionStatus:'Sent',sentAt:now,recordedSentAt:now,sentBy:(req as any).userId,titleSnapshot:d.title,categorySnapshot:d.category,clientSnapshot:{companyName:client.companyName,contactEmail:client.contactEmail},recipientSnapshot:{email:recipient,method:settings.simulated?'Development bypass':result.provider==='ses'?'Amazon SES':'Brevo SMTP',simulated:settings.simulated,replyTo,messageId:result.messageId,note:settings.simulated?'SIMULATED: no email was sent. Development workflow test only.':'Accepted by email provider; inbox delivery and signature are not confirmed.'},'emailDispatch.state':settings.simulated?'SIMULATED':'SENT','emailDispatch.messageId':result.messageId,'emailDispatch.acceptedAt':now},$inc:{revision:1}});
    if (updated.modifiedCount !== 1) throw Error('Unable to save email acceptance.');
    await D.updateOne({_id:d._id,workspaceId:d.workspaceId,currentVersionId:v._id},{$inc:{revision:1}});
    await E.create({workspaceId:d.workspaceId,documentId:d._id,versionId:v._id,action:settings.simulated?'email-simulated':'email-sent',actorId:(req as any).userId,actorModel:(req as any).accountType==='member'?'TeamMember':'User',detail:{recipient,replyTo,messageId:result.messageId,provider:settings.simulated?'development-bypass':result.provider??provider!.name,simulated:settings.simulated}});
  } catch(error: any) {
    if (settings.simulated) {
      try { await V.updateOne({_id:v._id,'emailDispatch.claim':claim,'emailDispatch.state':'SENDING'},{$set:{'emailDispatch.state':'FAILED',lockedAt:null},$inc:{revision:1}}); } catch { /* Reload after connectivity recovers. */ }
      fail(503, 'SIMULATION_FAILED', 'Development simulation could not be fully recorded. No email was sent. Reload and check the record before retrying.');
    }
    // An explicit SMTP rejection proves non-acceptance. A timeout, connection
    // loss or post-send DB failure does not, so keep the version locked.
    const rejected = !accepted && Number(error.responseCode) >= 400 && Number(error.responseCode) < 600;
    try { await V.updateOne({_id:v._id,'emailDispatch.claim':claim,'emailDispatch.state':'SENDING'},{$set:{'emailDispatch.state':rejected?'FAILED':'UNCERTAIN','emailDispatch.failedAt':new Date(),...(rejected?{lockedAt:null}:{})},$inc:{revision:1}}); } catch { /* Existing durable claim still blocks resend. */ }
    if (accepted) fail(503,'EMAIL_RECORD_INCOMPLETE','The email was accepted, but recording did not finish. Reload the document. Do not send again; ask your administrator to check the email log.');
    fail(503,rejected?'EMAIL_REJECTED':'DELIVERY_UNCERTAIN',rejected?'The email provider rejected the message. Check the recipient and mail settings, reload, then retry.':'Sending could not be confirmed. Check the email provider before any manual follow-up. Automatic resend is blocked.');
  }
}
