// One Amazon SES tenant per workspace. SES measures bounces and complaints per
// tenant and pauses only the one with the problem.
//
// Off unless SES_TENANTS=true, because the server's AWS role needs extra
// permissions first (ses:CreateTenant, ses:GetTenant, ses:CreateTenantResourceAssociation).
import { CreateTenantCommand, CreateTenantResourceAssociationCommand, GetTenantCommand, SESv2Client } from '@aws-sdk/client-sesv2';
import EmailTenant from '../models/EmailTenant';

export const tenantsOn = (): boolean => process.env.SES_TENANTS === 'true';
export const tenantName = (workspaceId: string): string => `ws-${workspaceId}`;

const region = (): string => process.env.SES_REGION || process.env.AWS_REGION || 'ap-south-1';
let client: SESv2Client | null = null;
const ses = (): SESv2Client => (client ??= new SESv2Client({ region: region(), requestHandler: { connectionTimeout: 5_000, requestTimeout: 10_000, throwOnRequestTimeout: true } }));

/** The sending domain and configuration sets every tenant shares. The account number comes from our own SNS topic. */
function resourceArns(): string[] {
  const account = (process.env.SES_SNS_TOPIC_ARN || '').split(':')[4];
  const domain = (process.env.EMAIL_FROM_ADDRESS || '').split('@')[1];
  const set = process.env.SES_CONFIGURATION_SET;
  if (!account || !domain || !set) throw new Error('SES tenants need SES_SNS_TOPIC_ARN, EMAIL_FROM_ADDRESS and SES_CONFIGURATION_SET');
  const base = `arn:aws:ses:${region()}:${account}`;
  const checked = process.env.SES_VALIDATION_CONFIGURATION_SET;
  return [`${base}:identity/${domain}`, `${base}:configuration-set/${set}`,
    ...(checked && checked !== set ? [`${base}:configuration-set/${checked}`] : [])];
}

const ready = new Map<string, string>();            // workspace -> resources, already checked in this process
const paused = new Set<string>();                   // workspaces this process last saw paused
const making = new Map<string, Promise<string>>();  // two emails at once must not create it twice

const unlessExists = (p: Promise<unknown>): Promise<unknown> => p.catch((e) => { if (e?.name !== 'AlreadyExistsException') throw e; });

/** The workspace's tenant name, creating it in SES the first time it sends. */
export function ensureTenant(workspaceId: string): Promise<string> {
  const name = tenantName(workspaceId);
  const running = making.get(workspaceId);
  if (running) return running;
  const job = (async () => {
    const arns = resourceArns(); const resources = arns.join(' ');
    if (ready.get(workspaceId) === resources) return name;
    const saved = await EmailTenant.findOne({ workspaceId }).lean();
    if (saved?.pausedAt) paused.add(workspaceId);
    if (saved?.resources !== resources) {
      await unlessExists(ses().send(new CreateTenantCommand({ TenantName: name })));
      for (const ResourceArn of arns) await unlessExists(ses().send(new CreateTenantResourceAssociationCommand({ TenantName: name, ResourceArn })));
      await EmailTenant.updateOne({ workspaceId }, { $set: { name, resources } }, { upsert: true });
    }
    ready.set(workspaceId, resources);
    return name;
  })().finally(() => making.delete(workspaceId));
  making.set(workspaceId, job);
  return job;
}

/** SES no longer knows this tenant or its links: set it up again next time. */
export async function forgetTenant(workspaceId: string): Promise<void> {
  ready.delete(workspaceId);
  await EmailTenant.updateOne({ workspaceId }, { $set: { resources: '' } });
}

/** SES refused an email. Is it because this workspace is paused? If so, remember it and tell people once. */
export async function checkPaused(workspaceId: string): Promise<boolean> {
  let status: string | undefined;
  try {
    status = (await ses().send(new GetTenantCommand({ TenantName: tenantName(workspaceId) }))).Tenant?.SendingStatus;
  } catch (e) {
    console.error('[sesTenants] could not read the tenant status', workspaceId, e);
    return knownPaused(workspaceId);
  }
  if (status !== 'DISABLED') return false;
  paused.add(workspaceId);
  const before = await EmailTenant.findOneAndUpdate({ workspaceId, pausedAt: null }, { $set: { pausedAt: new Date() } });
  if (before) await tellAboutPause(workspaceId).catch((e) => console.error('[sesTenants] pause notice failed', e));
  return true;
}

export async function knownPaused(workspaceId: string): Promise<boolean> {
  return !!(await EmailTenant.exists({ workspaceId, pausedAt: { $ne: null } }));
}

/** An email went out, so SES has lifted the pause. */
export async function noteSent(workspaceId: string): Promise<void> {
  if (!paused.delete(workspaceId)) return;
  await EmailTenant.updateOne({ workspaceId }, { $set: { pausedAt: null } });
}

async function tellAboutPause(workspaceId: string): Promise<void> {
  // Lazy: these import the email pipeline, which imports this file.
  const { createActivityNotification } = await import('./notificationService');
  const { sendBillingAlert } = await import('./payments/billingAlerts');
  await createActivityNotification({
    workspaceId, baseRecipientIds: [workspaceId], module: 'emailCredits' as any, entityId: workspaceId, event: 'sending-paused', emailCopy: false,
    title: 'Your email sending is paused',
    message: 'Too many of your emails bounced or were marked as spam, so sending is paused for your workspace. Emails wait for up to 24 hours. Remove old or wrong addresses from your lists and contact support.',
    link: '/dashboard/settings?tab=Notifications',
  } as any);
  await sendBillingAlert(`Email sending paused for workspace ${workspaceId}`, `Amazon SES paused the tenant ${tenantName(workspaceId)} because of its bounces or complaints. Its emails are held for up to 24 hours. Review it in the AWS console: SES > Tenants.`);
}
