/**
 * Demo data for walking through the Marketing module (backlog 145). It is CLEARLY labelled, contains no real personal data, and
 * never invents consent:
 *   - every record is marked: titles start "[DEMO]" / "DEMO — ", contacts carry the tag `demo-data` and source `demo`,
 *     conversations and comments come from ids starting `demo_`, and the account is "Demo sandbox account" (it posts nothing);
 *   - contacts use only @example.com addresses (reserved by RFC 2606) and NO phone numbers, so nothing here can be messaged;
 *   - no consent record is created for anyone;
 *   - removeDemo() deletes exactly those records and nothing else.
 */
import mongoose from 'mongoose';
import MarketingComment from '../../models/MarketingComment';
import MarketingCampaign from '../../models/MarketingCampaign';
import MarketingConnection from '../../models/MarketingConnection';
import MarketingContact from '../../models/MarketingContact';
import MarketingConversation from '../../models/MarketingConversation';
import MarketingMessage from '../../models/MarketingMessage';
import MarketingPost from '../../models/MarketingPost';
import MarketingPublishingJob from '../../models/MarketingPublishingJob';
import MarketingSegment from '../../models/MarketingSegment';
import { AuditCtx } from './auditService';
import { saveCampaign } from './campaignService';
import { upsertDiscovered } from './connectionService';
import { ingestComment, ingestMessage } from './inboxService';
import { upsertContact, saveSegment } from './audienceService';
import { approvePost, createPost, requestApproval, schedulePost } from './publishingService';

export const DEMO_TAG = 'demo-data';
const ACCOUNT_NAME = 'Demo sandbox account';
const POST_PREFIX = '[DEMO] ';
const NAME_PREFIX = 'DEMO — ';

export async function seedDemo(ctx: AuditCtx): Promise<{ contacts: number; posts: number; conversations: number; comments: number }> {
  const ws = ctx.workspaceId;
  await removeDemo(ws); // re-running replaces the demo data instead of duplicating it
  const [conn] = await upsertDiscovered(ctx, 'sandbox', [{ provider: 'sandbox', providerAccountId: `demo_${ws}`, displayName: ACCOUNT_NAME, username: 'demo_account', accountType: 'channel', accessToken: 'demo-sandbox-token', scopes: [], metadata: { note: 'Demo data. Nothing is published externally.' } } as any], null, [true]);
  const ids: string[] = [];
  for (let i = 1; i <= 6; i++) {
    const { contact } = await upsertContact(ctx, { name: `Demo Contact ${i}`, email: `demo.contact${i}@example.com`, source: 'demo', tags: [DEMO_TAG, i % 2 ? 'newsletter' : 'customer'] });
    ids.push(String(contact._id));
  }
  await saveSegment(ctx, null, { name: `${NAME_PREFIX}Chosen contacts`, type: 'static', contactIds: ids.slice(0, 3) });
  await saveSegment(ctx, null, { name: `${NAME_PREFIX}Tagged demo-data`, type: 'dynamic', filter: { match: 'all', rules: [{ field: 'tags', op: 'has', value: DEMO_TAG }] } });
  await saveCampaign(ctx, null, { name: `${NAME_PREFIX}Spring launch`, objective: 'awareness', description: 'Sample campaign created by the demo seeder.', tags: [DEMO_TAG] });
  const target = (caption: string) => [{ connectionId: String(conn._id), caption }];
  await createPost(ctx, { title: `${POST_PREFIX}Draft announcement`, contentType: 'text', targets: target('Sample draft post. Edit it, validate it, or delete it.') });
  const sched = await createPost(ctx, { title: `${POST_PREFIX}Scheduled offer`, contentType: 'text', targets: target('Sample scheduled post — goes only to the demo sandbox account.') });
  try { await requestApproval(ctx, String(sched._id)); await approvePost(ctx, String(sched._id), { canSelfApprove: true }); } catch { /* approval not required in this workspace */ }
  await schedulePost(ctx, String(sched._id), { scheduledAt: new Date(Date.now() + 3 * 86_400_000).toISOString() });
  for (const [i, text] of [[1, 'Hi! Could you tell me about pricing?'], [2, 'Do you deliver outside the city?']] as const) {
    await ingestMessage(conn, { providerUserId: `demo_user_${i}`, providerMessageId: `demo_msg_${ws}_${i}`, text, at: new Date(Date.now() - i * 3_600_000), name: `Demo Customer ${i}` });
  }
  await ingestComment(conn, { providerCommentId: `demo_cmt_${ws}_1`, providerPostId: 'demo_post', authorId: 'demo_user_3', authorName: 'Demo Customer 3', text: 'Love this! Is it available in blue?', at: new Date() });
  return { contacts: ids.length, posts: 2, conversations: 2, comments: 1 };
}

export async function removeDemo(workspaceId: string): Promise<Record<string, number>> {
  const w = new mongoose.Types.ObjectId(workspaceId);
  const posts = await MarketingPost.find({ workspaceId: w, title: { $regex: '^\\[DEMO\\] ' } }).select('_id');
  const convos = await MarketingConversation.find({ workspaceId: w, 'participant.providerUserId': { $regex: '^demo_' } }).select('_id');
  const out: Record<string, number> = {};
  out.jobs = (await MarketingPublishingJob.deleteMany({ workspaceId: w, postId: { $in: posts.map((p) => p._id) } })).deletedCount ?? 0;
  out.posts = (await MarketingPost.deleteMany({ _id: { $in: posts.map((p) => p._id) } })).deletedCount ?? 0;
  out.messages = (await MarketingMessage.deleteMany({ workspaceId: w, conversationId: { $in: convos.map((c) => c._id) } })).deletedCount ?? 0;
  out.conversations = (await MarketingConversation.deleteMany({ _id: { $in: convos.map((c) => c._id) } })).deletedCount ?? 0;
  out.comments = (await MarketingComment.deleteMany({ workspaceId: w, 'author.id': { $regex: '^demo_' } })).deletedCount ?? 0;
  out.segments = (await MarketingSegment.deleteMany({ workspaceId: w, name: { $regex: `^${NAME_PREFIX}` } })).deletedCount ?? 0;
  out.campaigns = (await MarketingCampaign.deleteMany({ workspaceId: w, name: { $regex: `^${NAME_PREFIX}` } })).deletedCount ?? 0;
  out.contacts = (await MarketingContact.deleteMany({ workspaceId: w, source: 'demo', tags: DEMO_TAG })).deletedCount ?? 0;
  out.accounts = (await MarketingConnection.deleteMany({ workspaceId: w, sandbox: true, displayName: ACCOUNT_NAME })).deletedCount ?? 0;
  return out;
}
