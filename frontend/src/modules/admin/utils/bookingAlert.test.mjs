// The admin alert sound: many bookings share one chime, it repeats until the last one closes, and it gives up by itself.
//   node src/modules/admin/utils/bookingAlert.test.mjs
import assert from 'node:assert/strict';
import { mock } from 'node:test';

mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_000_000 });
let notes = 0;
let state = 'running';
const node = () => ({ frequency: {}, gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {}, start() { notes += 1; }, stop() {} });
globalThis.window = { AudioContext: class { currentTime = 0; get state() { return state; } resume() { return Promise.resolve(); } createOscillator = node; createGain = node; } };
const store = {};
globalThis.localStorage = { getItem: (key) => store[key] ?? null, setItem: (key, value) => { store[key] = value; } };
Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });

const { playBookingAlert, setBookingSoundOn, startRinging, stopRinging, RING_FOR_MS } = await import('./bookingAlert.js');
const chimes = () => { const count = notes / 6; notes = 0; return count; };
const wait = (ms) => mock.timers.tick(ms);

for (let i = 0; i < 10; i += 1) startRinging(`b${i}`);
playBookingAlert();
assert.equal(chimes(), 1, 'ten bookings and a request at once: one chime, not eleven on top of each other');
wait(4000);
assert.equal(chimes(), 1, 'it repeats while they wait');
for (let i = 0; i < 9; i += 1) stopRinging(`b${i}`);
wait(4000);
assert.equal(chimes(), 1, 'one booking is still open');
stopRinging('b9');
wait(20000);
assert.equal(chimes(), 0, 'the last one was accepted: silence');

startRinging('late');
wait(RING_FOR_MS + 20000);
assert.ok(chimes() <= RING_FOR_MS / 4000 + 1, 'gives up after a minute');
wait(20000);
assert.equal(chimes(), 0);

state = 'suspended';
for (let i = 0; i < 5; i += 1) startRinging(`s${i}`);
wait(8000);
assert.equal(chimes(), 0, 'blocked by the browser: nothing is queued');
state = 'running';
wait(4000);
assert.equal(chimes(), 1, 'after the first click the ring goes on with one chime');
setBookingSoundOn(false);
wait(8000);
assert.equal(chimes(), 0, 'muted');
stopRinging();
console.log('booking alert sound: all checks passed');
