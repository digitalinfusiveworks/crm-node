/**
 * Demo data seeder for the Marketing module. Adds clearly labelled sample content to ONE existing workspace so every screen can be
 * clicked through. Nothing it creates can be posted or messaged externally (a sandbox account, no phone numbers, no consent).
 *
 *   npx ts-node scripts/seedMarketingDemo.ts --email=you@yourcompany.com          # add demo data
 *   npx ts-node scripts/seedMarketingDemo.ts --email=you@yourcompany.com --reset   # remove exactly the demo data, then stop
 *
 * Needs MONGO_URI (and TOKEN_ENCRYPTION_KEY, since even a sandbox account's token is stored encrypted).
 * Refuses to run when NODE_ENV=production unless --allow-production is passed.
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import User from '../src/models/User';
import { seedDemo, removeDemo } from '../src/services/marketing/demoSeed';

dotenv.config();
const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split('=')[1];
const flag = (n: string) => process.argv.includes(`--${n}`);

(async () => {
  const email = arg('email');
  if (!email) { console.error('Usage: --email=<an existing workspace owner> [--reset] [--allow-production]'); process.exit(1); }
  if (process.env.NODE_ENV === 'production' && !flag('allow-production')) { console.error('Refusing to add demo data in production. Pass --allow-production if you really mean it.'); process.exit(1); }
  if (!process.env.MONGO_URI) { console.error('MONGO_URI is not set.'); process.exit(1); }
  await mongoose.connect(process.env.MONGO_URI);
  const owner = await User.findOne({ email: email.toLowerCase() }).select('_id email');
  if (!owner) { console.error(`No workspace owner found with the email ${email}.`); await mongoose.disconnect(); process.exit(1); }
  const ws = String(owner._id);
  if (flag('reset')) { console.log('Removed demo data:', await removeDemo(ws)); }
  else { console.log('Seeded demo data:', await seedDemo({ workspaceId: ws, actor: { id: ws, model: 'User', isOwner: true }, requestId: 'seed-marketing-demo' })); }
  await mongoose.disconnect();
})().catch(async (e) => { console.error('Failed:', e?.message || e); await mongoose.disconnect().catch(() => null); process.exit(1); });
