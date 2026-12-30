/**
 * Deal → Client conversion — the small DB-touching pieces shared by
 * controllers/deals.ts (prefill / "already converted?") and
 * controllers/clients.ts (the actual create). Lives in its own module so the
 * two controllers don't import each other.
 */
import Client from '../models/Client';

function fmtDateTime(d: Date): string {
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getDate())} ${months[d.getMonth()]} ${d.getFullYear()}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * The live (non-deleted) client this deal was converted into, or null.
 * Checks Deal.clientId first, then falls back to Client.sourceDealId — deals
 * won before the explicit Convert button existed had a client auto-created
 * and linked only from the client side.
 */
export async function findClientForDeal(workspaceId: any, deal: { _id: any; clientId?: any }) {
  if (deal.clientId) {
    const byId = await Client.findOne({ _id: deal.clientId, workspaceId, isDeleted: { $ne: true } }).lean();
    if (byId) return byId;
  }
  return Client.findOne({ workspaceId, sourceDealId: deal._id, isDeleted: { $ne: true } }).lean();
}

/** Stamps the deal with its client and a timeline entry. `deal` is a Mongoose document. */
export async function markDealConverted(
  deal: any,
  client: { _id: any; companyName: string },
  actorName: string,
  how: 'created' | 'linked',
) {
  const now = new Date();
  deal.clientId = client._id;
  deal.activity.unshift({
    at:    now,
    text:  how === 'created'
      ? `Converted to client "${client.companyName}" on ${fmtDateTime(now)}`
      : `Linked to existing client "${client.companyName}" on ${fmtDateTime(now)}`,
    actor: actorName,
    type:  'converted',
  });
  await deal.save();
}

/** Links a Won deal to a client that already exists (same company name) instead of creating a second one. */
export async function linkDealToExistingClient(clientId: any, deal: any, actorName: string) {
  const client = await Client.findOne({ _id: clientId, isDeleted: { $ne: true } });
  if (!client) return null;
  const now = new Date();
  if (!client.sourceDealId) client.sourceDealId = deal._id;
  if (!client.sourceLeadId && deal.fromLeadId) client.sourceLeadId = deal.fromLeadId;
  client.lastActivityAt = now;
  client.activity.unshift({
    at:    now,
    text:  `Deal "${deal.dealName || deal.company}" linked to this client on ${fmtDateTime(now)}`,
    actor: actorName,
    type:  'deal_won',
  } as any);
  await client.save();
  await markDealConverted(deal, client, actorName, 'linked');
  return client;
}
