// Daily, weekly and monthly driver passes: plan lengths, what the driver is offered, buying, joining bonus, against a THROWAWAY Mongo.
//   PASS_TEST_MONGODB_URI=mongodb://127.0.0.1:27017 node scripts/testDriverPassPlans.mjs
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

const uri = process.env.PASS_TEST_MONGODB_URI;
if (!uri) throw new Error('Set PASS_TEST_MONGODB_URI to a throwaway Mongo');
Object.assign(process.env, { MONGODB_URI: uri, MONGODB_DB_NAME: 'pass_plans_test', JWT_SECRET: 'test-secret', NODE_ENV: 'test' });

const subs = await import('../src/modules/taxi/driver/services/driverSubscriptionService.js');
const admin = await import('../src/modules/taxi/admin/services/adminService.js');
const { grantDriverJoiningBonus } = await import('../src/modules/taxi/driver/services/walletService.js');
const { installStandaloneTransactionShim } = await import('../src/config/database.js');
const { Driver } = await import('../src/modules/taxi/driver/models/Driver.js');
const { DriverSubscription } = await import('../src/modules/taxi/driver/models/DriverSubscription.js');
const { Vehicle } = await import('../src/modules/taxi/admin/models/Vehicle.js');

await mongoose.connect(uri, { dbName: 'pass_plans_test' });
await mongoose.connection.dropDatabase();
await installStandaloneTransactionShim();

const vehicle = async (name, category) => (await Vehicle.collection.insertOne({ name, category, active: true, status: 1 })).insertedId;
const car = await vehicle('Sedan', 'car');
const bike = await vehicle('Bike', 'bike');
let n = 0;
const mk = (extra = {}) => Driver.create({
  name: 'D', phone: `940000000${n++}`, password: 'x-test-pass', approve: true, status: 'approved', vehicleType: 'car', vehicleTypeId: car, vehicleTypeIds: [car],
  vehicleNumber: `MP09AB${n}`, vehicleColor: 'white', wallet: { balance: 1000 }, ...extra,
});
const plan = (name, amount, duration, vehicle_classes) => admin.createSubscriptionPlan({ name, amount, duration, vehicle_classes });

// the admin can make a plan of any length, and a bad length is refused
for (const bad of [0, -3, 'abc', 400, 1.5e9]) {
  await assert.rejects(() => plan('Bad', 10, bad, ['car']), (error) => error.statusCode === 400, `length ${bad} refused`);
}
await plan('Car Day', 49, 1, ['car']);
await plan('Car Week', 299, 7, ['car']);
await plan('Car Month', 999, 30, ['car']);
await plan('Bike Day', 29, 1, ['bike']);
await plan('Bike Week', 149, '7', ['bike']);
await admin.updateGeneralSettings('driver-subscription', { settings: { subscription_mode: 'both' } });

// a car driver is offered all three lengths, shortest first, each with its own end time
const driver = await mk();
const status = await subs.getDriverSubscriptionStatus(driver._id);
assert.equal(status.enabled, true);
assert.deepEqual(status.plans.map((p) => [p.name, p.durationDays, p.period]), [['Car Day', 1, 'daily'], ['Car Week', 7, 'weekly'], ['Car Month', 30, 'monthly']]);
const dayMs = 24 * 3600e3;
assert.equal(new Date(status.plans[0].validUntil).getTime(), new Date(status.currentCycle.expiresAt).getTime(), 'daily ends with the current cycle');
assert.equal(new Date(status.plans[1].validUntil).getTime() - new Date(status.plans[0].validUntil).getTime(), 6 * dayMs, 'weekly ends 6 cycles after daily');
assert.equal(new Date(status.plans[2].validUntil).getTime() - new Date(status.plans[0].validUntil).getTime(), 29 * dayMs);

// a driver with a bike and a car: the dearest per length (car's), bike-only lengths are not lost
const both = await mk({ vehicleTypeId: bike, vehicleTypeIds: [bike, car] });
assert.deepEqual((await subs.getDriverSubscriptionStatus(both._id)).plans.map((p) => p.name), ['Car Day', 'Car Week', 'Car Month']);
const bikeOnly = await mk({ vehicleType: 'bike', vehicleTypeId: bike, vehicleTypeIds: [bike] });
assert.deepEqual((await subs.getDriverSubscriptionStatus(bikeOnly._id)).plans.map((p) => p.name), ['Bike Day', 'Bike Week']);

// buying the weekly plan from the wallet: paid, ends 7 cycles out, wallet debited, a second purchase refused
const weekId = String(status.plans[1].id);
const bought = await subs.purchaseDriverSubscription({ driverId: driver._id, planId: weekId, paymentMethod: 'wallet' });
assert.equal(bought.amount, 299);
const row = await DriverSubscription.findOne({ driverId: driver._id }).lean();
assert.equal(row.expiresAt.getTime(), new Date(status.plans[1].validUntil).getTime());
assert.equal(row.planName, 'Car Week');
assert.equal((await Driver.findById(driver._id).lean()).wallet.balance, 701);
await assert.rejects(() => subs.purchaseDriverSubscription({ driverId: driver._id, planId: String(status.plans[0].id) }), (error) => error.statusCode === 409);
assert.equal((await subs.getDriverSubscriptionStatus(driver._id)).status, 'active');

// a plan that is not on offer for this vehicle cannot be bought
const other = await mk();
const bikeWeek = (await subs.getDriverSubscriptionStatus(bikeOnly._id)).plans[1].id;
await assert.rejects(() => subs.purchaseDriverSubscription({ driverId: other._id, planId: bikeWeek }), (error) => error.statusCode === 400);

// the joining bonus buys whole days of the DAILY plan, never a weekly or monthly one
const fresh = await mk();
const result = await subs.purchaseDriverSubscriptionFromJoiningBonus({ driverId: fresh._id, bonusAmount: 150 });
assert.equal(result.days, 3, '150 / 49 = 3 daily passes');
assert.equal(result.amount, 147);
assert.equal((await DriverSubscription.findOne({ driverId: fresh._id }).lean()).planName, 'Car Day');

console.log('driver pass plans checks passed');
await mongoose.connection.dropDatabase();
await mongoose.disconnect();
process.exit(0);
