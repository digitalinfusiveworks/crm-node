import cron from 'node-cron';
import PopupCampaign from '../models/PopupCampaign';

/**
 * Popup campaign scheduler — every 10 minutes.
 *
 * Keeps campaign status in step with its dates so the list view tells the
 * truth: an `active` campaign whose endAt has passed becomes `completed`.
 * (Popups themselves never depend on this tick: the public config endpoint
 * checks status AND the start/end window on every request — see
 * isCampaignLive() — so a campaign stops serving popups the minute it ends.)
 */
export async function runPopupCampaignSweep(now = new Date()): Promise<number> {
  const result = await PopupCampaign.updateMany(
    { isDeleted: { $ne: true }, status: 'active', endAt: { $ne: null, $lt: now } },
    { $set: { status: 'completed' } },
  );
  return result.modifiedCount;
}

export function startPopupCampaignJob(): void {
  cron.schedule('*/10 * * * *', async () => {
    try {
      const n = await runPopupCampaignSweep();
      if (n) console.log(`[popupCampaigns] Completed ${n} campaign(s) past their end date.`);
    } catch (err) {
      console.error('[popupCampaigns] Job failed:', err);
    }
  });
}
