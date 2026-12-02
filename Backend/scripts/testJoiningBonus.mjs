// Driver joining bonus is admin controlled (Wallet settings), against a THROWAWAY Mongo.
//   JB_TEST_MONGODB_URI=mongodb://127.0.0.1:27017 node scripts/testJoiningBonus.mjs
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

const uri = process.env.JB_TEST_MONGODB_URI;
if (!uri) throw new Error('Set JB_TEST_MONGODB_URI to a throwaway Mongo');
Object.assign(process.env, { MONGODB_URI: uri, MONGODB_DB_NAME: 'joining_bonus_test', JWT_SECRET: 'test-secret', NODE_ENV: 'test' });

const { grantDriverJoiningBonus } = await import('../src/modules/taxi/driver/services/walletService.js');
const { installStandaloneTransactionShim } = await import('../src/config/database.js');
const { invalidateCachedValue } = await import('../src/utils/cache.js');
const { Driver } = await import('../src/modules/taxi/driver/models/Driver.js');
const { Vehicle } = await import('../src/modules/taxi/admin/models/Vehicle.js');
const { AdminAppSetting } = await import('../src/modules/taxi/admin/models/AdminAppSetting.js');

await mongoose.connect(uri, { dbName: 'joining_bonus_test' });
await mongoose.connection.dropDatabase();
await installStandaloneTransactionShim();

const car = (await Vehicle.collection.insertOne({ name: 'Sedan', category: 'car', active: true, status: 1 })).insertedId;
let n = 0;
const mk = () => Driver.create({ name: 'D', phone: `930000000${n++}`, password: 'x-test-pass', approve: true, status: 'approved', vehicleType: 'car', vehicleTypeId: car, vehicleTypeIds: [car], vehicleNumber: `MP09AB${n}`, vehicleColor: 'white', wallet: { balance: 0 } });
const setWallet = async (wallet_setting) => {
  await AdminAppSetting.collection.updateOne({ scope: 'default' }, { $set: { wallet_setting } }, { upsert: true });
  await invalidateCachedValue('cache:settings:wallet');
};
const balance = async (d) => (await Driver.findById(d._id).lean()).wallet.balance;

// nothing saved by admin yet: the shipped defaults apply (car 150), as before
let d = await mk();
assert.ok(await grantDriverJoiningBonus({ driverId: d._id }));
assert.equal(await balance(d), 150);

// admin turns it off: nothing is paid, and the driver stays eligible for later
await setWallet({ enable_joining_bonus: '0' });
d = await mk();
assert.equal(await grantDriverJoiningBonus({ driverId: d._id }), null);
assert.equal(await balance(d), 0);
assert.equal((await Driver.findById(d._id).lean()).joiningBonusGrantedAt, null);

// admin turns it on with another amount: the same driver is paid that amount, once
await setWallet({ enable_joining_bonus: '1', joining_bonus_car: '300' });
assert.ok(await grantDriverJoiningBonus({ driverId: d._id }));
assert.equal(await grantDriverJoiningBonus({ driverId: d._id }), null);
assert.equal(await balance(d), 300);

// 0 means no bonus
await setWallet({ enable_joining_bonus: '1', joining_bonus_car: '0' });
d = await mk();
assert.equal(await grantDriverJoiningBonus({ driverId: d._id }), null);

console.log('joining bonus checks passed');
await mongoose.connection.dropDatabase();
await mongoose.disconnect();
process.exit(0);
