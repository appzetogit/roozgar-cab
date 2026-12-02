// Driver subscription mode follows the admin setting (off / subscription_only / both) and a save applies at once,
// against a THROWAWAY Mongo.   SUBMODE_TEST_MONGODB_URI=mongodb://127.0.0.1:27017 node scripts/testSubscriptionMode.mjs
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

const uri = process.env.SUBMODE_TEST_MONGODB_URI;
if (!uri) throw new Error('Set SUBMODE_TEST_MONGODB_URI to a throwaway Mongo');
Object.assign(process.env, { MONGODB_URI: uri, MONGODB_DB_NAME: 'submode_test', JWT_SECRET: 'test-secret', NODE_ENV: 'test' });

const { resolveDriverSubscriptionSettings, isSubscriptionEnabled } = await import('../src/modules/taxi/driver/services/driverSubscriptionService.js');
const { buildSubscriptionDriverFilter } = await import('../src/modules/taxi/services/matchingService.js');
const { updateGeneralSettings } = await import('../src/modules/taxi/admin/services/adminService.js');

await mongoose.connect(uri, { dbName: 'submode_test' });
await mongoose.connection.dropDatabase();

let s = await resolveDriverSubscriptionSettings();
assert.equal(s.mode, 'off', 'nothing saved: commission only');
assert.equal(isSubscriptionEnabled(s), false);
assert.deepEqual(await buildSubscriptionDriverFilter(), {}, 'no pass asked of anyone');

await updateGeneralSettings('driver-subscription', { settings: { subscription_mode: 'subscription_only', on_expiry: 'block', waive_wallet_minimum: '0' } });
s = await resolveDriverSubscriptionSettings(); // no waiting for the 30 s cache
assert.equal(s.mode, 'subscription_only');
assert.equal(s.onExpiry, 'block');
assert.equal(s.waiveWalletMinimum, false);
assert.ok(Object.keys(await buildSubscriptionDriverFilter()).length > 0, 'a pass is required');

await updateGeneralSettings('driver-subscription', { settings: { subscription_mode: 'both', on_expiry: 'commission' } });
s = await resolveDriverSubscriptionSettings();
assert.equal(s.mode, 'both');
assert.deepEqual(await buildSubscriptionDriverFilter(), {}, 'both + commission on expiry: nobody is blocked');

await updateGeneralSettings('driver-subscription', { settings: { subscription_mode: 'nonsense' } });
assert.equal((await resolveDriverSubscriptionSettings()).mode, 'off', 'an unknown value is treated as off');

await updateGeneralSettings('driver-subscription', { settings: { subscription_mode: 'off' } });
assert.equal((await resolveDriverSubscriptionSettings()).mode, 'off');

console.log('subscription mode checks passed');
await mongoose.connection.dropDatabase();
await mongoose.disconnect();
process.exit(0);
