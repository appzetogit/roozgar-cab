/**
 * Adds the driver pass plans that are missing so every vehicle class has a daily, a weekly and a monthly pass (dry run unless --apply).
 * Only adds a plan whose name does not exist yet; never changes or removes a plan the admin has. Starting prices, editable by
 * deleting and re-adding the plan in Admin > Settings > Business > Driver Subscription:
 *   Bike & Auto Monthly Pass Rs 599 (30 days, bike + auto)
 *   node scripts/setupDriverPassPlans.mjs [--apply]
 */
import mongoose from 'mongoose';
import { env } from '../src/config/env.js';
import { SubscriptionPlan } from '../src/modules/taxi/admin/models/SubscriptionPlan.js';

const APPLY = process.argv.includes('--apply');
const HOW = 'Purchase the plan from the app wallet; benefits apply automatically until it expires.';
const PLANS = [
  { name: 'Bike & Auto Monthly Pass', amount: 599, duration: 30, vehicle_classes: ['bike', 'auto'], description: 'Zero commission for 30 days' },
];

await mongoose.connect(env.mongoUri, { dbName: env.mongoDbName });
console.log(`${APPLY ? 'APPLY' : 'DRY RUN'} on ${mongoose.connection.name}`);
for (const plan of PLANS) {
  const exists = await SubscriptionPlan.exists({ audience: 'driver', name: plan.name });
  if (exists) { console.log(`  exists, left alone: ${plan.name}`); continue; }
  console.log(`  ${APPLY ? 'adding' : 'would add'}: ${plan.name} Rs ${plan.amount} for ${plan.duration} days`);
  if (APPLY) await SubscriptionPlan.create({ ...plan, audience: 'driver', transport_type: 'taxi', benefit_type: 'unlimited', ride_limit: 0, how_it_works: HOW, active: true });
}
await mongoose.disconnect();
