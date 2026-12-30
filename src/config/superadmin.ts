import SuperAdmin from '../models/SuperAdmin';

// Seeds a single default super admin from env vars on first run, if the
// SuperAdmin collection is empty. There's no public signup for this role —
// platform staff accounts are provisioned this way or added directly in the DB.
export async function seedSuperAdmin(): Promise<void> {
  const count = await SuperAdmin.countDocuments();
  if (count > 0) return;

  const email = process.env.SUPERADMIN_EMAIL;
  const password = process.env.SUPERADMIN_PASSWORD;
  const name = process.env.SUPERADMIN_NAME || 'Super Admin';

  if (!email || !password) {
    console.warn('[superadmin] SUPERADMIN_EMAIL / SUPERADMIN_PASSWORD not set — skipping default super admin seed');
    return;
  }

  await SuperAdmin.create({ name, email, password });
  console.log(`Seeded default super admin (${email})`);
}
