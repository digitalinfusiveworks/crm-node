/**
 * Seeds the Service Catalog with 4 categories and several services under
 * each, for a target workspace (a User = workspace owner).
 *
 * Usage:
 *   npx ts-node src/scripts/seedCatalog.ts --email=owner@example.com
 *   npx ts-node src/scripts/seedCatalog.ts            // uses the first User found
 *
 * Idempotent: re-running this script does NOT create duplicates. A category
 * is matched by (workspaceId, name); a service is matched by (workspaceId,
 * categoryId, name). If found, it's left as-is — this script only creates,
 * it never overwrites data you've since edited by hand.
 */

import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { connectDB } from '../src/config/db';
import User from '../src/models/User';
import ServiceCategory from '../src/models/ServiceCategory';
import CatalogService, { DiscountType } from '../src/models/CatalogService';

dotenv.config();

interface SeedService {
  name: string;
  sku?: string;
  description?: string;
  unit: string;
  costPrice?: number;
  basePrice: number;
  taxRatePercent?: number;
  discountType?: DiscountType;
  discountValue?: number;
  duration?: string;
}

interface SeedCategory {
  name: string;
  description?: string;
  services: SeedService[];
}

const SEED_DATA: SeedCategory[] = [
  {
    name: 'SEO & Content',
    description: 'Search optimization, content strategy, and organic growth services.',
    services: [
      { name: 'SEO Audit', sku: 'SEO-AUDIT', unit: 'Project', basePrice: 25000, taxRatePercent: 18, description: 'Full technical + on-page SEO audit with a prioritized action report.', duration: '1-2 weeks' },
      { name: 'Monthly SEO Retainer', sku: 'SEO-RET', unit: 'Month', basePrice: 18000, taxRatePercent: 18, description: 'Ongoing keyword tracking, on-page fixes, and monthly reporting.' },
      { name: 'Blog Content Package (4 posts)', sku: 'CONTENT-4', unit: 'Package', basePrice: 12000, taxRatePercent: 18, description: 'Four SEO-optimized blog posts, 1000-1500 words each.' },
      { name: 'Keyword Research', sku: 'SEO-KW', unit: 'Project', basePrice: 6000, taxRatePercent: 18, description: 'Competitor and opportunity keyword research with a prioritized list.' },
    ],
  },
  {
    name: 'Web Development',
    description: 'Website and web application design, build, and maintenance.',
    services: [
      { name: 'Landing Page Build', sku: 'WEB-LP', unit: 'Project', basePrice: 20000, taxRatePercent: 18, description: 'Single responsive landing page, design + build.', duration: '1 week' },
      { name: 'Full Website (up to 8 pages)', sku: 'WEB-SITE8', unit: 'Project', basePrice: 85000, taxRatePercent: 18, description: 'Multi-page responsive site with CMS.', duration: '3-4 weeks' },
      { name: 'Website Maintenance', sku: 'WEB-MAINT', unit: 'Month', basePrice: 8000, taxRatePercent: 18, description: 'Updates, backups, uptime monitoring, minor fixes.' },
      { name: 'Custom Web App Development', sku: 'WEB-APP', unit: 'Hour', basePrice: 1500, taxRatePercent: 18, description: 'Full-stack development billed hourly for custom application work.' },
    ],
  },
  {
    name: 'Social Media Marketing',
    description: 'Social content, community management, and paid social campaigns.',
    services: [
      { name: 'Social Media Management', sku: 'SMM-MGMT', unit: 'Month', basePrice: 15000, taxRatePercent: 18, description: 'Content calendar, posting, and community management across 2 platforms.' },
      { name: 'Instagram Reel Production', sku: 'SMM-REEL', unit: 'Item', basePrice: 3500, taxRatePercent: 18, description: 'Script, shoot, and edit one short-form video.' },
      { name: 'Paid Social Campaign Setup', sku: 'SMM-ADS', unit: 'Project', basePrice: 10000, taxRatePercent: 18, description: 'Campaign structure, audience targeting, and creative brief for a paid social launch.' },
    ],
  },
  {
    name: 'Consulting & Strategy',
    description: 'Advisory engagements, audits, and one-off strategic sessions.',
    services: [
      { name: 'Growth Strategy Session', sku: 'CONSULT-STRAT', unit: 'Session', basePrice: 7500, taxRatePercent: 18, description: '2-hour working session covering current funnel and growth levers.' },
      { name: 'Quarterly Marketing Audit', sku: 'CONSULT-QAUDIT', unit: 'Project', basePrice: 30000, taxRatePercent: 18, description: 'Cross-channel performance review with a prioritized roadmap.' },
      { name: 'Ongoing Advisory Retainer', sku: 'CONSULT-RET', unit: 'Month', basePrice: 20000, taxRatePercent: 18, description: 'Monthly strategic check-ins and on-call advisory access.', discountType: 'percentage', discountValue: 5 },
    ],
  },
];

async function resolveWorkspaceOwner(email?: string) {
  const user = email
    ? await User.findOne({ email: email.toLowerCase().trim() })
    : await User.findOne().sort({ createdAt: 1 });

  if (!user) {
    throw new Error(
      email
        ? `No user found with email "${email}"`
        : 'No users found in the database at all — create a workspace owner account first'
    );
  }
  return user;
}

async function seedCatalog(email?: string) {
  await connectDB();

  const owner = await resolveWorkspaceOwner(email);
  const workspaceId = owner._id;
  console.log(`Seeding catalog for workspace: ${owner.email} (${workspaceId})`);

  let categoriesCreated = 0;
  let categoriesSkipped = 0;
  let servicesCreated = 0;
  let servicesSkipped = 0;

  for (const cat of SEED_DATA) {
    let category = await ServiceCategory.findOne({ workspaceId, name: cat.name });

    if (category) {
      categoriesSkipped++;
      console.log(`  Category "${cat.name}" already exists — reusing it`);
    } else {
      category = await ServiceCategory.create({
        workspaceId,
        name: cat.name,
        description: cat.description,
        status: 'Active',
        createdBy: owner._id,
        createdByModel: 'User',
      });
      categoriesCreated++;
      console.log(`  Created category "${cat.name}"`);
    }

    for (const svc of cat.services) {
      const exists = await CatalogService.findOne({ workspaceId, categoryId: category._id, name: svc.name });
      if (exists) {
        servicesSkipped++;
        console.log(`    - "${svc.name}" already exists — skipped`);
        continue;
      }

      await CatalogService.create({
        workspaceId,
        categoryId: category._id,
        name: svc.name,
        sku: svc.sku,
        description: svc.description,
        unit: svc.unit,
        costPrice: svc.costPrice,
        basePrice: svc.basePrice,
        taxRatePercent: svc.taxRatePercent ?? 0,
        discountType: svc.discountType ?? 'percentage',
        discountValue: svc.discountValue ?? 0,
        duration: svc.duration,
        status: 'Active',
        priceHistory: [{ basePrice: svc.basePrice, changedAt: new Date(), changedBy: owner._id, changedByModel: 'User' }],
        createdBy: owner._id,
        createdByModel: 'User',
      });
      servicesCreated++;
      console.log(`    + Created service "${svc.name}" (${svc.unit}, ₹${svc.basePrice})`);
    }
  }

  console.log('\nDone.');
  console.log(`Categories: ${categoriesCreated} created, ${categoriesSkipped} already existed`);
  console.log(`Services:   ${servicesCreated} created, ${servicesSkipped} already existed`);

  await mongoose.disconnect();
  process.exit(0);
}

// ── CLI entry ──
const emailArg = process.argv.find((a) => a.startsWith('--email='))?.split('=')[1];

seedCatalog(emailArg).catch((err) => {
  console.error('Seeding failed:', err.message);
  process.exit(1);
});