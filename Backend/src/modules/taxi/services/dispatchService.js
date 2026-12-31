import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { runRedisCommand } from '../../../infrastructure/redis/redisClient.js';
import { Ride } from '../user/models/Ride.js';
import { User } from '../user/models/User.js';
import { UserWallet } from '../user/models/UserWallet.js';
import { Driver } from '../driver/models/Driver.js';
import { Vehicle } from '../admin/models/Vehicle.js';
import { SetPrice } from '../admin/models/SetPrice.js';
import { WalletTransaction } from '../driver/models/WalletTransaction.js';
import { applyDriverWalletAdjustment } from '../driver/services/walletService.js';
import { matchDrivers } from './matchingService.js';
import {
  RIDE_LIVE_STATUS,
  RIDE_STATUS,
} from '../constants/index.js';
import { Delivery } from '../user/models/Delivery.js';
import { getRideRoom, resolveSetPriceForRide, serializeDriverCounterOffer, serializeTollCharges } from './rideService.js';
import { amountDueAfterAdvance, appliedAdvanceAmount } from './rideAdvanceService.js';
import { describeRideKind } from '../admin/services/adminRideDetailService.js';
import { SOCKET_EVENTS } from '../socket/events.js';
import { resolveTransportDispatchConfig, SCHEDULED_DISPATCH_LEAD_MS } from './transportSettingsService.js';
import { serializeRideRental } from './rentalPackageService.js';
import { outstationOfferFields } from './outstationDays.js';
import { sendPushNotificationToEntities } from './pushNotificationService.js';

const activeDispatches = new Map();
let ioInstance = null;
const scheduledDispatchTimers = new Map();
const dispatchLeaseRefreshTimers = new Map();
const lateDriverNotificationTimestamps = new Map();
const lateDriverNotificationInflight = new Map();
let dispatchRecoveryTimer = null;

const DISPATCH_INSTANCE_ID = `${process.pid}:${crypto.randomUUID()}`;
const DISPATCH_LEASE_TTL_MS = 90_000;
const DISPATCH_LEASE_REFRESH_MS = 30_000;
const DISPATCH_RECOVERY_INTERVAL_MS = 30_000;
const LATE_DRIVER_NOTIFICATION_COOLDOWN_MS = 10_000;

/// How long before a scheduled ride's pickup time the search for a driver
/// begins. A scheduled trip should already have a captain assigned by the time
/// the rider is due to leave, so dispatch fires this many minutes early rather
/// than exactly at pickup. Override with SCHEDULED_DISPATCH_LEAD_MINUTES.
/// (Defined in transportSettingsService so the ride response can show dispatchStartsAt too.)
const SCHEDULED_NEAR_END_MS = 5 * 60 * 1000;
const OUTSTATION_REDISPATCH_2H_MS = 2 * 60 * 60 * 1000;
const OUTSTATION_REDISPATCH_30M_MS = 30 * 60 * 1000;

const isOutstationScheduledRide = (ride = {}) =>
  String(ride?.serviceType || '').trim().toLowerCase() === 'intercity' &&
  Boolean(ride?.scheduledAt);

/// A scheduled ride is searched until its pickup time, but at least as long as a normal ride and at most the scheduled
/// window (setting maximum_time_for_find_drivers_for_scheduled_ride). Measured from when the search began.
export const scheduledSearchDeadlineMs = (scheduledAt, startedAtMs, dispatchConfig) => {
  const pickupMs = new Date(scheduledAt).getTime();
  const earliest = startedAtMs + dispatchConfig.maxSearchSeconds * 1000;
  const latest = startedAtMs + dispatchConfig.maxScheduledSearchSeconds * 1000;
  return Math.min(latest, Math.max(Number.isFinite(pickupMs) ? pickupMs : 0, earliest));
};

const roundMoney = (value) => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;

/// Straight-line metres between two GeoJSON `[lng, lat]` pairs.
///
/// Good enough for the "x km away" line on an offer card — the driver is being
/// told roughly how far the pickup is, not given a route.
const distanceBetweenCoordsMeters = (from, to) => {
  if (!Array.isArray(from) || !Array.isArray(to) || from.length < 2 || to.length < 2) {
    return null;
  }

  const [fromLng, fromLat] = from.map(Number);
  const [toLng, toLat] = to.map(Number);
  if ([fromLng, fromLat, toLng, toLat].some((value) => !Number.isFinite(value))) {
    return null;
  }

  const EARTH_RADIUS_M = 6371000;
  const toRadians = (deg) => (deg * Math.PI) / 180;
  const dLat = toRadians(toLat - fromLat);
  const dLng = toRadians(toLng - fromLng);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRadians(fromLat)) * Math.cos(toRadians(toLat)) * Math.sin(dLng / 2) ** 2;

  return EARTH_RADIUS_M * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

/// Empty rather than "0.0" when unknown, so the card can hide the line instead
/// of claiming the pickup is zero kilometres away.
const formatOfferKm = (meters) => {
  const value = Number(meters);
  if (!Number.isFinite(value) || value < 0) return '';
  return (value / 1000).toFixed(1);
};

const formatOfferFare = (fare) => {
  const value = Number(fare);
  if (!Number.isFinite(value)) return '';
  return String(Math.round(value));
};
// Package of an hourly rental for the offer card: hours and km (strings, trimmed: 4 not 4.0).
export const rentalOfferFields = (ride) => {
  if (ride.serviceType !== 'hourly_rental' || !ride.rental?.packagePriceId) return {};
  const trim = (value) => String(Math.round(Number(value || 0) * 10) / 10);
  return { packageHours: trim(Number(ride.rental.includedMinutes || 0) / 60), packageKm: trim(ride.rental.includedKm) };
};
const getDispatchLeaseKey = (rideId) => `dispatch:lease:${String(rideId)}`;

const renewDispatchLease = async (rideId) => {
  const result = await runRedisCommand(
    async (client) => client.eval(
      `
        if redis.call('get', KEYS[1]) == ARGV[1] then
          return redis.call('pexpire', KEYS[1], ARGV[2])
        end
        return 0
      `,
      {
        keys: [getDispatchLeaseKey(rideId)],
        arguments: [DISPATCH_INSTANCE_ID, String(DISPATCH_LEASE_TTL_MS)],
      },
    ),
    { label: `dispatch lease renew ${rideId}` },
  );

  return !result.ok || Number(result.value || 0) === 1;
};

const releaseDispatchLease = async (rideId) => {
  await runRedisCommand(
    async (client) => client.eval(
      `
        if redis.call('get', KEYS[1]) == ARGV[1] then
          return redis.call('del', KEYS[1])
        end
        return 0
      `,
      {
        keys: [getDispatchLeaseKey(rideId)],
        arguments: [DISPATCH_INSTANCE_ID],
      },
    ),
    { label: `dispatch lease release ${rideId}` },
  ).catch(() => null);
};

const stopDispatchLeaseRefresh = (rideId) => {
  const key = String(rideId);
  const timer = dispatchLeaseRefreshTimers.get(key);
  if (!timer) {
    return;
  }

  clearInterval(timer);
  dispatchLeaseRefreshTimers.delete(key);
};

const startDispatchLeaseRefresh = (rideId) => {
  const key = String(rideId);
  if (dispatchLeaseRefreshTimers.has(key)) {
    return;
  }

  const timer = setInterval(() => {
    renewDispatchLease(key)
      .then((stillOwned) => {
        if (!stillOwned) {
          stopDispatchFlow(key, { releaseLease: false });
        }
      })
      .catch(() => {});
  }, DISPATCH_LEASE_REFRESH_MS);

  timer.unref?.();
  dispatchLeaseRefreshTimers.set(key, timer);
};

const ensureDispatchLease = async (rideId) => {
  const result = await runRedisCommand(
    async (client) => {
      const key = getDispatchLeaseKey(rideId);
      const acquired = await client.set(key, DISPATCH_INSTANCE_ID, {
        NX: true,
        PX: DISPATCH_LEASE_TTL_MS,
      });

      if (acquired === 'OK') {
        return { owned: true };
      }

      const currentOwner = await client.get(key);
      if (currentOwner === DISPATCH_INSTANCE_ID) {
        await client.pExpire(key, DISPATCH_LEASE_TTL_MS);
        return { owned: true };
      }

      return {
        owned: false,
        currentOwner: currentOwner || '',
      };
    },
    { label: `dispatch lease acquire ${rideId}` },
  );

  if (!result.ok) {
    return true;
  }

  if (!result.value?.owned) {
    stopDispatchLeaseRefresh(rideId);
    return false;
  }

  startDispatchLeaseRefresh(rideId);
  return true;
};

const ensureUserWallet = async (userId, session = null) => {
  if (!userId) {
    return;
  }

  await UserWallet.updateOne(
    { userId },
    { $setOnInsert: { userId, balance: 0, refundWallet: 0, transactions: [] } },
    { upsert: true, session },
  );
};

const normalizeRideTransportType = (ride) => {
  const serviceType = String(ride?.serviceType || '').trim().toLowerCase();
  const transportType = String(ride?.transport_type || '').trim().toLowerCase();

  if (serviceType === 'parcel') {
    return transportType === 'both' ? 'delivery' : (transportType || 'delivery');
  }

  if (serviceType === 'intercity') {
    return 'intercity';
  }

  if (transportType === 'all' || transportType === 'both' || !transportType) {
    return 'taxi';
  }

  return transportType;
};

const computeCancellationFeeAmount = ({ ride, feeType, feeValue }) => {
  const baseAmount = Math.max(roundMoney(ride?.fare || 0), roundMoney(ride?.baseFare || 0), 0);
  const normalizedValue = Math.max(roundMoney(feeValue || 0), 0);
  const normalizedType = String(feeType || 'percentage').trim().toLowerCase();

  if (normalizedValue <= 0) {
    return 0;
  }

  if (normalizedType === 'fixed') {
    return normalizedValue;
  }

  return Math.min(roundMoney((baseAmount * normalizedValue) / 100), baseAmount);
};

// Outstation and hourly rentals are priced from a package row, and so is their cancellation fee: that row's per-vehicle
// `cancellation_fee` (a flat rupee amount; 0 = no fee). Without this the lookup below found no city tariff for 'intercity'
// (outstation cancellations charged nothing) and a rental was charged a percentage of the city taxi tariff.
const resolvePackageCancellationPricing = async (ride, session) => {
  const serviceType = String(ride?.serviceType || '');
  const packageId = serviceType === 'hourly_rental' ? ride?.rental?.packagePriceId : ride?.intercity?.packageId;
  if (!['intercity', 'hourly_rental'].includes(serviceType) || !packageId || !mongoose.Types.ObjectId.isValid(String(packageId))) {
    return null;
  }
  const row = await SetPrice.findById(packageId).select('package_vehicle_prices').session(session || null).lean();
  const vehicleRow = (row?.package_vehicle_prices || []).find((entry) => String(entry.vehicle_type) === String(ride.vehicleTypeId));
  if (!vehicleRow) return null;
  const fee = Math.max(0, Number(vehicleRow.cancellation_fee) || 0);
  return {
    user_cancellation_fee: fee,
    user_cancellation_fee_type: 'fixed',
    driver_cancellation_fee: fee,
    driver_cancellation_fee_type: 'fixed',
    cancellation_fee_goes_to: 'driver',
  };
};

const resolveCancellationPricing = async (ride, session) => {
  const packagePricing = await resolvePackageCancellationPricing(ride, session);
  if (packagePricing) return packagePricing;

  // The tariff row the ride was booked on (its zone's), not a fresh lookup by service location that can land on
  // another zone's or a package row with different cancellation fees.
  const bookedRowId = ride?.pricingSnapshot?.setPriceId;
  if (bookedRowId) {
    const bookedRow = await SetPrice.findById(bookedRowId).session(session || null).lean();
    if (bookedRow) return bookedRow;
  }

  if (!ride?.vehicleTypeId) {
    return null;
  }

  return resolveSetPriceForRide({
    excludePackages: String(ride.serviceType || 'ride') === 'ride',
    serviceLocationId: ride.service_location_id || null,
    transportType: normalizeRideTransportType(ride),
    vehicleTypeId: ride.vehicleTypeId,
  });
};

const matchDispatchDrivers = async ({
  ride,
  radius,
  dispatchVehicleTypeIds,
}) => {
  const sharedOptions = {
    maxDistance: radius,
    vehicleTypeId: ride.vehicleTypeId,
    vehicleTypeIds: dispatchVehicleTypeIds,
    // Hourly rentals go only to drivers who take them.
    serviceType: ride.serviceType || '',
  };

  let result = await matchDrivers(ride.pickupLocation.coordinates, {
    ...sharedOptions,
    serviceLocationId: ride.service_location_id || null,
  });

  if (!result.drivers.length && ride.service_location_id) {
    result = await matchDrivers(ride.pickupLocation.coordinates, {
      ...sharedOptions,
      serviceLocationId: null,
    });
  }

  return result;
};

const applyUserWalletAdjustment = async ({
  userId,
  amount,
  kind,
  title,
  referenceKey,
  walletField = 'balance',
  provider = 'ride_cancellation',
  session = null,
  requireSufficientFunds = false,
}) => {
  const normalizedAmount = roundMoney(amount);
  const normalizedKind = kind === 'debit' ? 'debit' : 'credit';
  const normalizedField = walletField === 'refundWallet' ? 'refundWallet' : 'balance';
  const normalizedReferenceKey = String(referenceKey || '').trim();

  if (!userId || normalizedAmount <= 0 || !normalizedReferenceKey) {
    return { status: 'skipped', amount: 0 };
  }

  await ensureUserWallet(userId, session);

  const existing = await UserWallet.findOne({
    userId,
    'transactions.referenceKey': normalizedReferenceKey,
  })
    .select('_id')
    .session(session)
    .lean();

  if (existing) {
    return { status: 'existing', amount: normalizedAmount };
  }

  const tx = {
    kind: normalizedKind,
    amount: normalizedAmount,
    title: String(title || '').trim(),
    provider,
    referenceKey: normalizedReferenceKey,
  };

  const updateFilter = { userId };
  if (normalizedKind === 'debit' && requireSufficientFunds) {
    updateFilter[normalizedField] = { $gte: normalizedAmount };
  }

  const updateResult = await UserWallet.updateOne(
    updateFilter,
    {
      $inc: { [normalizedField]: normalizedKind === 'credit' ? normalizedAmount : -normalizedAmount },
      $push: { transactions: { $each: [tx], $slice: -50 } },
    },
    { session },
  );

  if (!updateResult?.modifiedCount) {
    return { status: requireSufficientFunds ? 'insufficient_funds' : 'not_modified', amount: normalizedAmount };
  }

  return { status: 'applied', amount: normalizedAmount };
};

const applyDriverWalletAdjustmentByReference = async ({
  driverId,
  amount,
  rideId = null,
  description,
  referenceKey,
  metadata = {},
  session = null,
}) => {
  const normalizedAmount = roundMoney(amount);
  const normalizedReferenceKey = String(referenceKey || '').trim();

  if (!driverId || !normalizedAmount || !normalizedReferenceKey) {
    return { status: 'skipped', amount: normalizedAmount, walletResult: null };
  }

  const existing = await WalletTransaction.findOne({
    driverId,
    'metadata.referenceKey': normalizedReferenceKey,
  })
    .select('_id')
    .session(session)
    .lean();

  if (existing) {
    return { status: 'existing', amount: normalizedAmount, walletResult: null };
  }

  const walletResult = await applyDriverWalletAdjustment({
    driverId,
    amount: normalizedAmount,
    type: 'adjustment',
    rideId,
    description,
    metadata: {
      ...metadata,
      referenceKey: normalizedReferenceKey,
    },
    session,
  });

  return { status: 'applied', amount: normalizedAmount, walletResult };
};

const settleUserCancellationFee = async (ride, session) => {
  // A rider who cancels while still searching, before any driver accepted, has cost nobody anything: no fee.
  if (!ride?.driverId) {
    return { feeAmount: 0, userDebitStatus: 'none', driverCreditStatus: 'none', driverWalletResult: null };
  }
  const pricing = await resolveCancellationPricing(ride, session);
  const feeAmount = computeCancellationFeeAmount({
    ride,
    feeType: pricing?.user_cancellation_fee_type,
    feeValue: pricing?.user_cancellation_fee,
  });

  if (feeAmount <= 0) {
    return { feeAmount: 0, userDebitStatus: 'none', driverCreditStatus: 'none', driverWalletResult: null };
  }

  const feeReferenceBase = `ride-cancel:user:${String(ride._id)}`;
  const userDebit = await applyUserWalletAdjustment({
    userId: ride.userId,
    amount: feeAmount,
    kind: 'debit',
    title: `Ride cancellation fee for booking ${String(ride._id).slice(-6)}`,
    referenceKey: `${feeReferenceBase}:user-debit`,
    session,
    requireSufficientFunds: true,
  });

  let driverCredit = { status: 'skipped', walletResult: null };
  const shouldCreditDriver =
    ['applied', 'existing'].includes(userDebit.status) &&
    String(pricing?.cancellation_fee_goes_to || 'admin').trim().toLowerCase() === 'driver' &&
    ride.driverId;

  if (shouldCreditDriver) {
    driverCredit = await applyDriverWalletAdjustmentByReference({
      driverId: ride.driverId,
      amount: feeAmount,
      rideId: ride._id,
      description: `Cancellation fee received for booking ${String(ride._id).slice(-6)}`,
      referenceKey: `${feeReferenceBase}:driver-credit`,
      metadata: {
        source: 'ride_cancellation_fee',
        cancelledBy: 'user',
        counterpartyRole: 'user',
        counterpartyId: String(ride.userId),
      },
      session,
    });
  }

  return {
    feeAmount,
    userDebitStatus: userDebit.status,
    driverCreditStatus: driverCredit.status,
    driverWalletResult: driverCredit.walletResult || null,
  };
};

const settleDriverCancellationFee = async (ride, session) => {
  const pricing = await resolveCancellationPricing(ride, session);
  const feeAmount = computeCancellationFeeAmount({
    ride,
    feeType: pricing?.driver_cancellation_fee_type,
    feeValue: pricing?.driver_cancellation_fee,
  });

  if (feeAmount <= 0 || !ride?.driverId) {
    return { feeAmount: 0, driverDebitStatus: 'none', userCreditStatus: 'none', driverWalletResult: null };
  }

  const feeReferenceBase = `ride-cancel:driver:${String(ride._id)}`;
  const driverDebit = await applyDriverWalletAdjustmentByReference({
    driverId: ride.driverId,
    amount: -feeAmount,
    rideId: ride._id,
    description: `Scheduled ride cancellation fee for booking ${String(ride._id).slice(-6)}`,
    referenceKey: `${feeReferenceBase}:driver-debit`,
    metadata: {
      source: 'ride_cancellation_fee',
      cancelledBy: 'driver',
      counterpartyRole: 'user',
      counterpartyId: String(ride.userId),
    },
    session,
  });

  let userCredit = { status: 'skipped' };
  if (['applied', 'existing'].includes(driverDebit.status) && ride.userId) {
    userCredit = await applyUserWalletAdjustment({
      userId: ride.userId,
      amount: feeAmount,
      kind: 'credit',
      title: `Driver cancellation compensation for booking ${String(ride._id).slice(-6)}`,
      referenceKey: `${feeReferenceBase}:user-credit`,
      walletField: 'refundWallet',
      provider: 'ride_cancellation_refund',
      session,
    });
  }

  return {
    feeAmount,
    driverDebitStatus: driverDebit.status,
    userCreditStatus: userCredit.status,
    driverWalletResult: driverDebit.walletResult || null,
  };
};

export const getUserRoom = (userId) => `user:${userId}`;
export const getDriverRoom = (driverId) => `driver:${driverId}`;
export const getAdminRoom = () => 'admin:broadcast';

export const setSocketServer = (io) => {
  ioInstance = io;
};

export const getSocketServer = () => ioInstance;

export const joinRideRoom = (socket, rideId) => {
  socket.join(getRideRoom(rideId));
};

export const addSocketSubscriptions = (socket, { role, entityId }) => {
  if (role === 'admin') {
    socket.join(getAdminRoom());
    return;
  }

  if (role === 'user') {
    socket.join(getUserRoom(entityId));
    return;
  }

  if (role === 'driver') {
    socket.join(getDriverRoom(entityId));
  }
};

const getDispatchVehicleTypeIds = (ride) => {
  const ids = [
    ...(Array.isArray(ride.dispatchVehicleTypeIds) ? ride.dispatchVehicleTypeIds : []),
    ride.vehicleTypeId,
  ];

  return [...new Set(ids.map((id) => String(id || '').trim()).filter(Boolean))];
};

const normalizeDispatchDriverIds = (value) => [...new Set(
  (Array.isArray(value) ? value : [value])
    .map((id) => String(id || '').trim())
    .filter(Boolean),
)];

const getPersistedDispatchTracking = (ride = {}) => ({
  notifiedDriverIds: normalizeDispatchDriverIds(ride?.dispatchTracking?.notifiedDriverIds),
  rejectedDriverIds: normalizeDispatchDriverIds(ride?.dispatchTracking?.rejectedDriverIds),
});

const hydrateDispatchStateFromRide = (ride) => {
  if (!ride?._id) {
    return getDispatchState('');
  }

  const persistedTracking = getPersistedDispatchTracking(ride);
  const currentState = getDispatchState(ride._id);
  const nextNotifiedDriverIds = normalizeDispatchDriverIds([
    ...persistedTracking.notifiedDriverIds,
    ...currentState.notifiedDriverIds,
  ]);
  const nextRejectedDriverIds = normalizeDispatchDriverIds([
    ...persistedTracking.rejectedDriverIds,
    ...currentState.rejectedDriverIds,
  ]);

  if (
    nextNotifiedDriverIds.length !== currentState.notifiedDriverIds.length ||
    nextRejectedDriverIds.length !== currentState.rejectedDriverIds.length
  ) {
    return saveDispatchState(ride._id, {
      notifiedDriverIds: nextNotifiedDriverIds,
      rejectedDriverIds: nextRejectedDriverIds,
    });
  }

  return currentState;
};

const persistDispatchTrackingProgress = async ({
  rideId,
  notifiedDriverIds = [],
  rejectedDriverIds = [],
  reset = false,
} = {}) => {
  if (!rideId) {
    return;
  }

  const safeNotifiedDriverIds = normalizeDispatchDriverIds(notifiedDriverIds);
  const safeRejectedDriverIds = normalizeDispatchDriverIds(rejectedDriverIds);
  const update = reset
    ? {
        $set: {
          'dispatchTracking.notifiedDriverIds': [],
          'dispatchTracking.rejectedDriverIds': [],
          'dispatchTracking.lastDispatchAttemptAt': null,
          'dispatchTracking.searchStartedAt': null,
          'dispatchTracking.nearEndNotifiedAt': null,
        },
      }
    : {
        $set: {
          'dispatchTracking.lastDispatchAttemptAt': new Date(),
        },
      };

  if (!reset && safeNotifiedDriverIds.length) {
    update.$addToSet = {
      ...(update.$addToSet || {}),
      'dispatchTracking.notifiedDriverIds': { $each: safeNotifiedDriverIds },
    };
  }

  if (!reset && safeRejectedDriverIds.length) {
    update.$addToSet = {
      ...(update.$addToSet || {}),
      'dispatchTracking.rejectedDriverIds': { $each: safeRejectedDriverIds },
    };
  }

  await Ride.updateOne({ _id: rideId }, update);
};

const emitToSocket = (socketId, event, payload) => {
  if (ioInstance && socketId) {
    ioInstance.to(socketId).emit(event, payload);
  }
};

const emitToRoom = (room, event, payload) => {
  if (ioInstance) {
    ioInstance.to(room).emit(event, payload);
  }
};

export const notifyUserAccountDeleted = (userId) => {
  if (!userId) return;
  emitToRoom(getUserRoom(userId), 'account:deleted', {
    reason: 'delete_request_approved',
  });
};

export const emitToUser = (userId, event, payload) => {
  if (userId) {
    emitToRoom(getUserRoom(userId), event, payload);
  }
};

export const emitToDriver = (driverId, event, payload) => {
  if (driverId) {
    emitToRoom(getDriverRoom(driverId), event, payload);
  }
};

export const emitToAdmins = (event, payload) => {
  emitToRoom(getAdminRoom(), event, payload);
};

// Someone took the booking or it was cancelled: the admin panel stops ringing for it.
export const closeBookingAlert = (rideId) => emitToAdmins('booking_closed', { rideId: String(rideId) });

// Something other than a booking waits for the admin (withdrawal, ticket, registration...). Every admin gets this whatever
// their permissions, so it carries only what kind it is and the page to open, never names or amounts.
export const announceAdminRequest = (label, path) => emitToAdmins('new_request', { label, path });

// A new booking (city, airport, outstation, rental, parcel, website; share rides and pooling send their own) reached the system: the admin panel plays
// its alert sound and shows the booking. Best effort and never awaited by the booking: it must not fail or slow it.
export const announceNewBooking = async (ride) => {
  try {
    const found = await Ride.findById(ride?._id)
      .populate('userId', 'name phone')
      .populate('vehicleTypeId', 'name icon_types')
      .lean();
    if (!found) return;
    const kind = describeRideKind(found);
    const isParcel = String(found.serviceType || '') === 'parcel';
    emitToAdmins('new_booking', {
      // The panel's older handler reads `type`: 'parcel' for a delivery, the kind key for every other booking.
      type: isParcel ? 'parcel' : kind.key,
      kind: kind.key,
      kindLabel: kind.label,
      serviceType: found.serviceType || 'ride',
      rideId: String(found._id),
      open: found.status === RIDE_STATUS.SEARCHING, // false: a driver was faster than this message, so nothing to ring for
      requestId: `${isParcel ? 'DEL' : 'REQ'}_${String(found._id).slice(-12).toUpperCase()}`,
      fare: Number(found.fare || 0),
      pickupAddress: found.pickupAddress || '',
      dropAddress: found.dropAddress || '',
      vehicleName: found.vehicleTypeId?.name || found.vehicleIconType || '',
      userName: found.userId?.name || '',
      userPhone: found.userId?.phone || '',
      paymentMethod: found.paymentMethod || '',
      scheduledAt: found.scheduledAt || null,
      days: Number(found.intercity?.days) > 1 ? Number(found.intercity.days) : 1,
      createdAt: found.createdAt || new Date().toISOString(),
    });
  } catch (error) {
    console.error('New booking not announced to admins', error?.message || error);
  }
};

const clearDispatchTimer = (rideId) => {
  const state = activeDispatches.get(String(rideId));

  if (state?.timer) {
    clearTimeout(state.timer);
  }
};

const clearScheduledDispatchTimer = (rideId) => {
  const key = String(rideId);
  const timer = scheduledDispatchTimers.get(key);
  if (timer) {
    clearTimeout(timer);
    scheduledDispatchTimers.delete(key);
  }
};

export const stopDispatchFlow = (rideId, { releaseLease = true } = {}) => {
  clearDispatchTimer(rideId);
  clearScheduledDispatchTimer(rideId);
  stopDispatchLeaseRefresh(rideId);
  activeDispatches.delete(String(rideId));

  if (releaseLease) {
    releaseDispatchLease(rideId).catch(() => null);
  }
};

export const restartRideDispatchWithLatestFare = async (rideId) => {
  if (!rideId) {
    return;
  }

  const state = getDispatchState(rideId);
  closeDriverRequestWindow(rideId, [
    ...state.driverIds,
    ...state.notifiedDriverIds,
    ...state.rejectedDriverIds,
  ]);
  stopDispatchFlow(rideId, { releaseLease: false });
  await persistDispatchTrackingProgress({ rideId, reset: true }).catch(() => null);

  const ride = await Ride.findById(rideId).populate('userId', 'name phone countryCode profileImage');
  if (!ride || ride.status !== RIDE_STATUS.SEARCHING || ride.liveStatus !== RIDE_LIVE_STATUS.SEARCHING) {
    return;
  }

  await startDispatchFlow(ride);
};

const getDispatchState = (rideId) => {
  const rideKey = String(rideId);
  const state = activeDispatches.get(rideKey) || {};

  return {
    radiusIndex: Number.isInteger(state.radiusIndex) ? state.radiusIndex : 0,
    timer: state.timer || null,
    driverIds: Array.isArray(state.driverIds) ? state.driverIds : [],
    notifiedDriverIds: Array.isArray(state.notifiedDriverIds) ? state.notifiedDriverIds : [],
    rejectedDriverIds: Array.isArray(state.rejectedDriverIds) ? state.rejectedDriverIds : [],
  };
};

const saveDispatchState = (rideId, nextState = {}) => {
  const rideKey = String(rideId);
  const currentState = getDispatchState(rideKey);

  activeDispatches.set(rideKey, {
    ...currentState,
    ...nextState,
  });

  return activeDispatches.get(rideKey);
};

const hasLocalDispatchFlow = (rideId) => {
  const key = String(rideId);
  return activeDispatches.has(key) ||
    scheduledDispatchTimers.has(key) ||
    dispatchLeaseRefreshTimers.has(key);
};

const closeDriverRequestWindow = (rideId, driverIds = []) => {
  const safeDriverIds = [...new Set((Array.isArray(driverIds) ? driverIds : []).map((id) => String(id || '')).filter(Boolean))];

  for (const driverId of safeDriverIds) {
    emitToDriver(driverId, 'rideRequestClosed', {
      rideId: String(rideId),
      reason: 'search-window-expired',
    });
  }

  // The socket only reaches a driver whose app is awake; the push is what takes
  // the native card down on a phone sitting in a pocket.
  sendRideOfferClosedPush(safeDriverIds, rideId);
};

/// The real, admin-configured vehicle-type name (e.g. "Zi Mini Truck",
/// "Zi Scooty Parcel") — shown on the driver's offer so they know which of
/// their registered vehicle types this particular request is for. Distinct
/// from `serviceType` ('ride'/'parcel'), which only says whether it's a
/// passenger trip or a delivery, not which vehicle class within it.
const resolveVehicleLabel = async (vehicleTypeId) => {
  if (!vehicleTypeId) return '';
  try {
    const vehicle = await Vehicle.findById(vehicleTypeId).select('name').lean();
    return vehicle?.name || '';
  } catch {
    return '';
  }
};

const emitRideRequestToDrivers = async ({
  ride,
  targetDrivers = [],
  zone = null,
  effectiveRadius = 0,
  dispatchVehicleTypeIds = [],
  dispatchConfig,
  attemptIndex = 0,
}) => {
  if (!ride || !targetDrivers.length) {
    return;
  }

  const requestExpiresAt = new Date(Date.now() + dispatchConfig.retryDelayMs).toISOString();
  // Resolved once per dispatch wave, not per driver — every driver in this
  // wave is being offered the same ride, so the label is identical for all
  // of them.
  const vehicleLabel = await resolveVehicleLabel(ride.vehicleTypeId);

  for (const driver of targetDrivers) {
    emitToDriver(driver._id, 'rideRequest', {
      rideId: String(ride._id),
      type: ride.serviceType || 'ride',
      serviceType: ride.serviceType || 'ride',
      userId: String(ride.userId),
      user: {
        id: ride.userId?._id ? String(ride.userId._id) : String(ride.userId || ''),
        name: ride.userId?.name || 'Customer',
        phone: ride.userId?.phone || '',
        countryCode: ride.userId?.countryCode || '',
      },
      pickupLocation: ride.pickupLocation,
      pickupAddress: ride.pickupAddress || '',
      dropLocation: ride.dropLocation,
      dropAddress: ride.dropAddress || '',
      scheduledAt: ride.scheduledAt || null,
      estimatedDistanceMeters: ride.estimatedDistanceMeters || 0,
      estimatedDurationMinutes: ride.estimatedDurationMinutes || 0,
      vehicleTypeId: ride.vehicleTypeId ? String(ride.vehicleTypeId) : null,
      vehicleTypeIds: dispatchVehicleTypeIds,
      vehicleLabel,
      vehicleIconType: ride.vehicleIconType,
      vehicleIconUrl: ride.vehicleIconUrl || '',
      fare: ride.fare,
      baseFare: Number(ride.baseFare || ride.fare || 0),
      surgeMultiplier: Number(ride.surge?.multiplier || 1),
      tollCharges: serializeTollCharges(ride.tollCharges),
      bookingMode: ride.bookingMode || 'normal',
      pricingNegotiationMode: ride.pricingNegotiationMode || 'none',
      biddingStatus: ride.biddingStatus || 'none',
      bidding: ride.pricingNegotiationMode === 'driver_bid'
        ? {
            enabled: true,
            baseFare: Number(ride.baseFare || ride.fare || 0),
            bidFloorFare: Number(ride.bidFloorFare ?? ride.baseFare ?? ride.fare ?? 0),
            userMaxBidFare: Number(ride.userMaxBidFare || ride.fare || 0),
            bidCeilingMaxFare: Number(ride.bidCeilingMaxFare || ride.userMaxBidFare || ride.fare || 0),
            bidStepAmount: Number(ride.bidStepAmount || 10),
          }
        : {
            enabled: false,
          },
      fareIncreaseWaitMinutes: Number(ride.fareIncreaseWaitMinutes || 0),
      nextFareIncreaseAt: ride.nextFareIncreaseAt || null,
      paymentMethod: ride.paymentMethod,
      parcel: ride.parcel || null,
      intercity: ride.intercity || null,
      rental: serializeRideRental(ride.rental),
      ...rentalOfferFields(ride),
      ...outstationOfferFields(ride),
      // The driver may answer with a higher price (counter-offer) within this range.
      counter: serializeDriverCounterOffer(ride),
      advancePaid: appliedAdvanceAmount(ride),
      amountDue: amountDueAfterAdvance(ride),
      radius: effectiveRadius,
      attempt: attemptIndex + 1,
      maxAttempts: dispatchConfig.maxAttempts,
      acceptRejectDurationSeconds: dispatchConfig.retryWindowSeconds,
      expiresInSeconds: dispatchConfig.retryWindowSeconds,
      requestExpiresAt,
      zoneId: zone?._id ? String(zone._id) : null,
    });
  }

  // Sent per driver, not as one multicast: the card shows how far *this*
  // driver is from the pickup, which differs for each of them.
  for (const driver of targetDrivers) {
    sendPushNotificationToEntities({
      driverIds: [String(driver._id)],
      title: ride.serviceType === 'parcel' ? 'New delivery request' : 'New ride request',
      body: ride.pickupAddress
        ? `Pickup: ${ride.pickupAddress}`
        : 'A new booking is waiting for your response.',
      // Data-only. A `notification` block would be swallowed by the system tray
      // while the driver's app is backgrounded, and the native full-screen card
      // would never post — which is the whole point of this push.
      dataOnly: true,
      data: {
        type: 'ride_request',
        rideId: String(ride._id),
        // A rental is announced as one ('rental'), with its package, so the card does not read a drop.
        serviceType: ride.serviceType === 'hourly_rental' ? 'rental' : (ride.serviceType || 'ride'),
        ...rentalOfferFields(ride),
        ...outstationOfferFields(ride),
        userId: String(ride.userId?._id || ride.userId || ''),
        // Everything below is what the native card renders. It has to be
        // drawable with the app killed and no network, so anything missing here
        // simply cannot be shown.
        fare: formatOfferFare(ride.fare),
        riderName: ride.userId?.name || 'Customer',
        riderImage: ride.userId?.profileImage || '',
        pickupAddress: ride.pickupAddress || '',
        // A rental has no drop (the rider keeps the cab for hours): nothing to read aloud.
        dropAddress: ride.serviceType === 'hourly_rental' ? '' : (ride.dropAddress || ''),
        pickupDistanceKm: formatOfferKm(
          distanceBetweenCoordsMeters(
            driver?.location?.coordinates,
            ride.pickupLocation?.coordinates,
          ),
        ),
        tripDistanceKm: formatOfferKm(ride.estimatedDistanceMeters),
        vehicleIconType: ride.vehicleIconType || '',
        // The real catalog name ("Zi Mini Truck") when the vehicle resolved;
        // falls back to the generic type only if it didn't (e.g. a ride with
        // no vehicleTypeId at all), so the card is never blank.
        vehicleLabel: vehicleLabel || (ride.serviceType === 'parcel' ? 'Parcel' : 'Ride'),
        expiresInSeconds: String(dispatchConfig.retryWindowSeconds),
      },
    }).catch((error) => {
      console.error('Failed to send driver ride-request push notification', error);
    });
  }
};

/// Tells a driver's phone to take the offer card down.
///
/// Without this the native card outlives the offer: a ride cancelled, taken by
/// someone else, or simply expired leaves a full-screen card on a parked
/// driver's phone with a countdown that has already run out. The socket event
/// only reaches an app that is awake, which is exactly the case the card exists
/// to cover.
export const sendRideOfferClosedPush = (driverIds = [], rideId) => {
  const ids = [...new Set((driverIds || []).map((id) => String(id || '')).filter(Boolean))];
  if (!ids.length || !rideId) {
    return;
  }

  sendPushNotificationToEntities({
    driverIds: ids,
    title: 'Ride request closed',
    body: 'This booking is no longer available.',
    dataOnly: true,
    data: {
      type: 'ride_request_closed',
      rideId: String(rideId),
    },
  }).catch((error) => {
    console.error('Failed to send ride-request-closed push notification', error);
  });
};

export const markDriverRejectedFromDispatch = async (rideId, driverId) => {
  if (!rideId || !driverId) {
    return;
  }

  const state = getDispatchState(rideId);
  const rejectedDriverIds = [...new Set([...state.rejectedDriverIds, String(driverId)])];

  saveDispatchState(rideId, { rejectedDriverIds });
  await persistDispatchTrackingProgress({ rideId, rejectedDriverIds: [String(driverId)] });
};

const closeRideAsUnmatched = async (rideId) => {
  const dispatchState = getDispatchState(rideId);
  const ride = await Ride.findOneAndUpdate(
    { _id: rideId, status: RIDE_STATUS.SEARCHING },
    {
      status: RIDE_STATUS.CANCELLED,
      liveStatus: RIDE_LIVE_STATUS.CANCELLED,
      biddingStatus: 'expired',
      cancelledBy: 'system',
      cancelReason: 'No driver accepted the request',
      cancelledAt: new Date(),
    },
    { returnDocument: 'after' },
  );

  if (!ride) {
    return;
  }

  if (ride.deliveryId) {
    await Delivery.findByIdAndUpdate(ride.deliveryId, {
      status: ride.status,
      liveStatus: ride.liveStatus,
    });
  }

  await User.findByIdAndUpdate(ride.userId, { currentRideId: null });
  await persistDispatchTrackingProgress({ rideId, reset: true }).catch(() => null);

  closeBookingAlert(ride._id);
  emitToRoom(getUserRoom(ride.userId), 'rideCancelled', {
    rideId: String(ride._id),
    room: getRideRoom(ride._id),
    reason: 'No drivers accepted the ride request',
    cancelledBy: 'system',
    cancelReason: ride.cancelReason,
    cancelledAt: ride.cancelledAt,
  });

  sendPushNotificationToEntities({
    userIds: [String(ride.userId)],
    title: ride.scheduledAt ? 'Scheduled ride cancelled' : 'No driver found',
    body: ride.scheduledAt
      ? 'We could not find a driver for your scheduled ride, so it was cancelled. Please book again.'
      : 'No driver accepted your ride request. Please try again.',
    data: {
      type: 'ride_cancelled_no_driver',
      rideId: String(ride._id),
      serviceType: ride.serviceType || 'ride',
    },
  }).catch((error) => {
    console.error('Failed to send no-driver cancellation push notification', error);
  });

  emitToRoom(getRideRoom(ride._id), 'rideRequestClosed', {
    rideId: String(ride._id),
    reason: 'unmatched',
  });

  for (const driverId of dispatchState.notifiedDriverIds) {
    emitToDriver(driverId, 'rideRequestClosed', {
      rideId: String(ride._id),
      reason: 'unmatched',
    });
  }

  sendRideOfferClosedPush(dispatchState.notifiedDriverIds, ride._id);

  emitToRoom(getRideRoom(ride._id), SOCKET_EVENTS.RIDE_STATUS_UPDATED, {
    rideId: String(ride._id),
    status: ride.status,
    liveStatus: ride.liveStatus,
  });
};

export const cancelRideByAdmin = async (rideId) => {
  stopDispatchFlow(rideId, { releaseLease: false });

  const ride = await Ride.findById(rideId);

  if (!ride) {
    stopDispatchFlow(rideId);
    return null;
  }

  ride.status = RIDE_STATUS.CANCELLED;
  ride.liveStatus = RIDE_LIVE_STATUS.CANCELLED;
  if (ride.bookingMode === 'bidding') {
    ride.biddingStatus = 'cancelled';
  }
  await ride.save();

  if (ride.deliveryId) {
    await Delivery.findByIdAndUpdate(ride.deliveryId, {
      driverId: ride.driverId || null,
      status: ride.status,
      liveStatus: ride.liveStatus,
    });
  }

  await Promise.all([
    User.findByIdAndUpdate(ride.userId, { currentRideId: null }),
    ride.driverId ? Driver.findByIdAndUpdate(ride.driverId, { isOnRide: false }) : Promise.resolve(),
  ]);
  await persistDispatchTrackingProgress({ rideId, reset: true }).catch(() => null);

  closeBookingAlert(ride._id);
  emitToRoom(getUserRoom(ride.userId), 'rideCancelled', {
    rideId: String(ride._id),
    room: getRideRoom(ride._id),
    reason: 'Ride was deleted by admin',
  });

  if (ride.driverId) {
    emitToRoom(getDriverRoom(ride.driverId), 'rideRequestClosed', {
      rideId: String(ride._id),
      reason: 'deleted-by-admin',
    });
  }

  emitToRoom(getRideRoom(ride._id), 'rideRequestClosed', {
    rideId: String(ride._id),
    reason: 'deleted-by-admin',
  });

  emitToRoom(getRideRoom(ride._id), SOCKET_EVENTS.RIDE_STATUS_UPDATED, {
    rideId: String(ride._id),
    status: ride.status,
    liveStatus: ride.liveStatus,
  });

  stopDispatchFlow(rideId);
  return ride;
};

export const cancelRideByUser = async ({ rideId, userId }) => {
  const dispatchState = getDispatchState(rideId);
  stopDispatchFlow(rideId, { releaseLease: false });

  // Written without a transaction on purpose: this deployment runs a standalone
  // mongod, which rejects them outright ("Transaction numbers are only allowed
  // on a replica set member or mongos"), so the previous version could not
  // cancel a ride at all.
  //
  // The atomicity that matters is that a ride is cancelled exactly once — a
  // second cancel must not settle the fee twice. That is a single-document
  // condition, and a conditional findOneAndUpdate provides it without a
  // transaction: whichever request flips the ride first wins, and every later
  // one finds nothing left to flip.
  const existing = await Ride.findOne({ _id: rideId, userId });

  if (!existing) {
    stopDispatchFlow(rideId);
    return null;
  }

  if (existing.status === RIDE_STATUS.COMPLETED || existing.liveStatus === RIDE_LIVE_STATUS.COMPLETED) {
    stopDispatchFlow(rideId);
    throw new Error('Completed rides cannot be cancelled');
  }

  if (existing.status === RIDE_STATUS.CANCELLED || existing.liveStatus === RIDE_LIVE_STATUS.CANCELLED) {
    stopDispatchFlow(rideId);
    return existing;
  }

  const cancelUpdate = {
    status: RIDE_STATUS.CANCELLED,
    liveStatus: RIDE_LIVE_STATUS.CANCELLED,
    cancelledBy: 'user',
    cancelledAt: new Date(),
  };
  if (existing.bookingMode === 'bidding') {
    cancelUpdate.biddingStatus = 'cancelled';
  }

  let ride = await Ride.findOneAndUpdate(
    {
      _id: rideId,
      userId,
      status: { $nin: [RIDE_STATUS.CANCELLED, RIDE_STATUS.COMPLETED] },
      liveStatus: { $nin: [RIDE_LIVE_STATUS.CANCELLED, RIDE_LIVE_STATUS.COMPLETED] },
    },
    { $set: cancelUpdate },
    { new: true },
  );

  if (!ride) {
    // Cancelled or completed between the read above and this write.
    stopDispatchFlow(rideId);
    return Ride.findOne({ _id: rideId, userId });
  }

  // Settled after the flip rather than before it, so the fee can only follow a
  // cancellation that actually took. The wallet adjustments are keyed by a
  // per-ride reference, so a retry cannot double-charge either way.
  let cancellationSettlement = null;
  try {
    cancellationSettlement = await settleUserCancellationFee(ride);
  } catch (error) {
    // A fee that cannot be settled must not leave the rider stuck in a ride
    // they already cancelled.
    console.error('Could not settle the rider cancellation fee', error);
  }

  await Promise.all([
    ride.deliveryId
      ? Delivery.findByIdAndUpdate(ride.deliveryId, {
        driverId: ride.driverId || null,
        status: ride.status,
        liveStatus: ride.liveStatus,
      })
      : Promise.resolve(),
    User.findByIdAndUpdate(ride.userId, { currentRideId: null }),
    ride.driverId ? Driver.findByIdAndUpdate(ride.driverId, { isOnRide: false }) : Promise.resolve(),
  ]);

  await persistDispatchTrackingProgress({ rideId, reset: true }).catch(() => null);

  closeBookingAlert(ride._id);
  emitToRoom(getUserRoom(ride.userId), 'rideCancelled', {
    rideId: String(ride._id),
    room: getRideRoom(ride._id),
    reason: 'You cancelled the ride',
  });

  if (ride.driverId) {
    emitToRoom(getDriverRoom(ride.driverId), 'rideRequestClosed', {
      rideId: String(ride._id),
      reason: 'user-cancelled',
      message: 'User cancelled the ride.',
    });
  }

  for (const driverId of dispatchState.notifiedDriverIds) {
    emitToDriver(driverId, 'rideRequestClosed', {
      rideId: String(ride._id),
      reason: 'user-cancelled',
      message: 'User cancelled the ride.',
    });
  }

  sendRideOfferClosedPush(dispatchState.notifiedDriverIds, ride._id);

  emitToRoom(getRideRoom(ride._id), 'rideCancelled', {
    rideId: String(ride._id),
    room: getRideRoom(ride._id),
    reason: 'User cancelled the ride',
  });

  emitToRoom(getRideRoom(ride._id), 'rideRequestClosed', {
    rideId: String(ride._id),
    reason: 'user-cancelled',
    message: 'User cancelled the ride.',
  });

  emitToRoom(getRideRoom(ride._id), SOCKET_EVENTS.RIDE_STATUS_UPDATED, {
    rideId: String(ride._id),
    status: ride.status,
    liveStatus: ride.liveStatus,
  });

  if (cancellationSettlement?.driverWalletResult?.transaction) {
    emitToDriver(ride.driverId, 'driver:wallet:updated', {
      wallet: cancellationSettlement.driverWalletResult.wallet,
      transaction: cancellationSettlement.driverWalletResult.transaction,
      notification: {
        id: `ride-cancel-credit-${String(ride._id)}`,
        title: 'Cancellation fee received',
        body: `Rs ${Number(cancellationSettlement.feeAmount || 0).toFixed(2)} credited for rider cancellation.`,
        sentAt: new Date().toISOString(),
      },
    });
  }

  stopDispatchFlow(rideId);
  return ride;
};

export const cancelScheduledRideByDriver = async ({ rideId, driverId }) => {
  const dispatchState = getDispatchState(rideId);
  stopDispatchFlow(rideId, { releaseLease: false });

  // Written without a transaction on purpose: this deployment runs a standalone
  // mongod, which rejects them outright ("Transaction numbers are only allowed
  // on a replica set member or mongos"), so the previous version could not
  // cancel a ride at all.
  //
  // The atomicity that matters is that a ride is cancelled exactly once — a
  // second cancel must not settle the fee twice. That is a single-document
  // condition, and a conditional findOneAndUpdate provides it without a
  // transaction: whichever request flips the ride first wins, and every later
  // one finds nothing left to flip.
  const existing = await Ride.findOne({ _id: rideId, driverId });

  if (!existing) {
    stopDispatchFlow(rideId);
    return null;
  }

  const scheduledAt = existing?.scheduledAt ? new Date(existing.scheduledAt) : null;
  const isScheduledRide =
    scheduledAt && Number.isFinite(scheduledAt.getTime()) && scheduledAt.getTime() > Date.now();

  if (!isScheduledRide) {
    stopDispatchFlow(rideId);
    throw new Error('Only upcoming scheduled rides can be cancelled by the driver');
  }

  if (existing.status === RIDE_STATUS.COMPLETED || existing.liveStatus === RIDE_LIVE_STATUS.COMPLETED) {
    stopDispatchFlow(rideId);
    throw new Error('Completed rides cannot be cancelled');
  }

  if (existing.status === RIDE_STATUS.CANCELLED || existing.liveStatus === RIDE_LIVE_STATUS.CANCELLED) {
    stopDispatchFlow(rideId);
    return existing;
  }

  const cancelUpdate = {
    status: RIDE_STATUS.CANCELLED,
    liveStatus: RIDE_LIVE_STATUS.CANCELLED,
    cancelledBy: 'driver',
    cancelledAt: new Date(),
  };
  if (existing.bookingMode === 'bidding') {
    cancelUpdate.biddingStatus = 'cancelled';
  }

  let ride = await Ride.findOneAndUpdate(
    {
      _id: rideId,
      driverId,
      status: { $nin: [RIDE_STATUS.CANCELLED, RIDE_STATUS.COMPLETED] },
      liveStatus: { $nin: [RIDE_LIVE_STATUS.CANCELLED, RIDE_LIVE_STATUS.COMPLETED] },
    },
    { $set: cancelUpdate },
    { new: true },
  );

  if (!ride) {
    stopDispatchFlow(rideId);
    return Ride.findOne({ _id: rideId, driverId });
  }

  let cancellationSettlement = null;
  try {
    cancellationSettlement = await settleDriverCancellationFee(ride);
  } catch (error) {
    console.error('Could not settle the driver cancellation fee', error);
  }

  await Promise.all([
    ride.deliveryId
      ? Delivery.findByIdAndUpdate(ride.deliveryId, {
        driverId: ride.driverId || null,
        status: ride.status,
        liveStatus: ride.liveStatus,
      })
      : Promise.resolve(),
    User.findByIdAndUpdate(ride.userId, { currentRideId: null }),
    ride.driverId ? Driver.findByIdAndUpdate(ride.driverId, { isOnRide: false }) : Promise.resolve(),
  ]);

  await persistDispatchTrackingProgress({ rideId, reset: true }).catch(() => null);

  const cancelReason = 'Your scheduled ride was cancelled by the driver.';

  closeBookingAlert(ride._id);
  emitToRoom(getUserRoom(ride.userId), 'rideCancelled', {
    rideId: String(ride._id),
    room: getRideRoom(ride._id),
    reason: cancelReason,
  });

  emitToRoom(getRideRoom(ride._id), 'rideRequestClosed', {
    rideId: String(ride._id),
    reason: 'driver-cancelled',
    message: cancelReason,
  });

  if (ride.driverId) {
    emitToRoom(getDriverRoom(ride.driverId), 'rideRequestClosed', {
      rideId: String(ride._id),
      reason: 'driver-cancelled',
      message: 'Scheduled ride cancelled.',
    });
  }

  for (const notifiedDriverId of dispatchState.notifiedDriverIds) {
    emitToDriver(notifiedDriverId, 'rideRequestClosed', {
      rideId: String(ride._id),
      reason: 'driver-cancelled',
      message: cancelReason,
    });
  }

  emitToRoom(getRideRoom(ride._id), SOCKET_EVENTS.RIDE_STATUS_UPDATED, {
    rideId: String(ride._id),
    status: ride.status,
    liveStatus: ride.liveStatus,
  });

  if (cancellationSettlement?.driverWalletResult?.transaction) {
    emitToDriver(ride.driverId, 'driver:wallet:updated', {
      wallet: cancellationSettlement.driverWalletResult.wallet,
      transaction: cancellationSettlement.driverWalletResult.transaction,
      notification: {
        id: `ride-cancel-debit-${String(ride._id)}`,
        title: 'Cancellation fee charged',
        body: `Rs ${Number(cancellationSettlement.feeAmount || 0).toFixed(2)} deducted for scheduled ride cancellation.`,
        sentAt: new Date().toISOString(),
      },
    });
  }

  sendPushNotificationToEntities({
    userIds: [String(ride.userId)],
    title: 'Scheduled ride cancelled',
    body: cancelReason,
    data: {
      type: 'ride_cancelled_by_driver',
      rideId: String(ride._id),
      serviceType: ride.serviceType || 'ride',
    },
  }).catch((error) => {
    console.error('Failed to send user scheduled-ride cancellation push notification', error);
  });

  stopDispatchFlow(rideId);
  return ride;
};

const scheduleNextAttempt = (rideId, nextAttemptIndex, retryDelayMs) => {
  const timer = setTimeout(() => {
    dispatchAttempt(rideId, nextAttemptIndex).catch((error) => {
      console.error('Dispatch retry failed', error);
    });
  }, retryDelayMs);

  saveDispatchState(rideId, { timer });
};

const getAttemptRadiusMeters = (baseDistanceMeters, attemptIndex) => {
  const safeBaseDistance = Math.max(1000, Number(baseDistanceMeters) || 0);
  const growthMultiplier = Math.min(1 + (Math.max(0, attemptIndex) * 0.5), 3);

  return Math.round(safeBaseDistance * growthMultiplier);
};

const dispatchAttempt = async (rideId, attemptIndex = 0) => {
  const ownsDispatch = await ensureDispatchLease(rideId);
  if (!ownsDispatch) {
    stopDispatchFlow(rideId, { releaseLease: false });
    return;
  }

  const ride = await Ride.findById(rideId).populate('userId', 'name phone countryCode profileImage');

  if (!ride || ride.status !== RIDE_STATUS.SEARCHING) {
    stopDispatchFlow(rideId);
    return;
  }

  try {
    const dispatchState = hydrateDispatchStateFromRide(ride);
    const dispatchConfig = await resolveTransportDispatchConfig({
      bidding: ride.pricingNegotiationMode === 'driver_bid',
    });
    // Scheduled rides use a clock that survives restarts and recovery sweeps, not the attempt counter.
    const isScheduledSearch = Boolean(ride.scheduledAt) && !dispatchConfig.bidding;
    let scheduledDeadlineMs = 0;
    if (isScheduledSearch) {
      let startedAt = ride.dispatchTracking?.searchStartedAt ? new Date(ride.dispatchTracking.searchStartedAt) : null;
      if (!startedAt) {
        startedAt = new Date();
        await Ride.updateOne(
          { _id: rideId, 'dispatchTracking.searchStartedAt': null },
          { $set: { 'dispatchTracking.searchStartedAt': startedAt } },
        ).catch(() => null);
        sendPushNotificationToEntities({
          userIds: [String(ride.userId?._id || ride.userId)],
          title: 'Finding your driver',
          body: 'We have started looking for a driver for your scheduled ride.',
          data: { type: 'scheduled_search_started', rideId: String(ride._id), serviceType: ride.serviceType || 'ride' },
        }).catch((error) => console.error('Failed to send scheduled search push notification', error));
      }
      scheduledDeadlineMs = scheduledSearchDeadlineMs(ride.scheduledAt, startedAt.getTime(), dispatchConfig);
      if (Date.now() >= scheduledDeadlineMs) {
        await closeRideAsUnmatched(rideId);
        stopDispatchFlow(rideId);
        return;
      }
    }
    const radius = getAttemptRadiusMeters(
      dispatchConfig.baseDistanceMeters || dispatchConfig.maxDistanceMeters,
      attemptIndex,
    );
    const dispatchVehicleTypeIds = getDispatchVehicleTypeIds(ride);
    if (dispatchConfig.dispatchType === 'one_by_one' && attemptIndex > 0 && dispatchState.driverIds.length) {
      closeDriverRequestWindow(rideId, dispatchState.driverIds);
    }

    const { zone, drivers, searchRadiusMeters } = await matchDispatchDrivers({
      ride,
      radius,
      dispatchVehicleTypeIds,
    });
    const effectiveRadius = Number.isFinite(searchRadiusMeters) && searchRadiusMeters > 0
      ? searchRadiusMeters
      : radius;

    const rejectedDriverIds = new Set(dispatchState.rejectedDriverIds);
    const notifiedDriverIds = new Set(dispatchState.notifiedDriverIds);
    const availableDrivers = drivers.filter((driver) => {
      const driverId = String(driver._id);
      return !rejectedDriverIds.has(driverId) && !notifiedDriverIds.has(driverId);
    });
    const targetDrivers = dispatchConfig.dispatchType === 'broadcast'
      ? availableDrivers
      : availableDrivers.slice(0, 1);
    const nextNotifiedDriverIds = [
      ...dispatchState.notifiedDriverIds,
      ...targetDrivers.map((driver) => String(driver._id)),
    ];

    saveDispatchState(rideId, {
      radiusIndex: attemptIndex,
      driverIds: targetDrivers.map((driver) => String(driver._id)),
      notifiedDriverIds: nextNotifiedDriverIds,
      timer: null,
    });

    await emitRideRequestToDrivers({
      ride,
      targetDrivers,
      zone,
      effectiveRadius,
      dispatchVehicleTypeIds,
      dispatchConfig,
      attemptIndex,
    });
    await persistDispatchTrackingProgress({
      rideId,
      notifiedDriverIds: targetDrivers.map((driver) => String(driver._id)),
    }).catch(() => null);

    emitToRoom(getUserRoom(ride.userId), 'rideSearchUpdate', {
      rideId: String(ride._id),
      status: ride.status,
      radius: effectiveRadius,
      dispatchType: dispatchConfig.dispatchType,
      attempt: attemptIndex + 1,
      maxAttempts: dispatchConfig.maxAttempts,
      matchedDrivers: targetDrivers.length,
      totalNotifiedDrivers: nextNotifiedDriverIds.length,
    });

    const scheduledRemainingMs = scheduledDeadlineMs - Date.now();
    if (isScheduledSearch && !ride.dispatchTracking?.nearEndNotifiedAt && scheduledRemainingMs <= SCHEDULED_NEAR_END_MS) {
      Ride.updateOne({ _id: rideId }, { $set: { 'dispatchTracking.nearEndNotifiedAt': new Date() } }).catch(() => null);
      sendPushNotificationToEntities({
        userIds: [String(ride.userId?._id || ride.userId)],
        title: 'Still looking for a driver',
        body: 'No driver has accepted yet. We will keep trying for a few more minutes, or you can book another time.',
        data: { type: 'scheduled_search_ending', rideId: String(ride._id), serviceType: ride.serviceType || 'ride' },
      }).catch((error) => console.error('Failed to send scheduled search ending push notification', error));
    }

    const isFinalAttempt = isScheduledSearch
      ? scheduledRemainingMs <= dispatchConfig.retryDelayMs
      : attemptIndex >= dispatchConfig.maxAttempts - 1;
    if (isFinalAttempt) {
      // Final attempt waits one more cycle (scheduled: until the deadline) before the ride is closed as unmatched.
      const closeDelayMs = isScheduledSearch
        ? Math.max(1000, Math.min(dispatchConfig.retryDelayMs, scheduledRemainingMs))
        : dispatchConfig.retryDelayMs;
      const timer = setTimeout(() => {
        if (isOutstationScheduledRide(ride) && ride.scheduledAt && new Date(ride.scheduledAt).getTime() > Date.now()) {
          Ride.updateOne(
            { _id: rideId },
            { $set: { 'dispatchTracking.initialDispatchDoneAt': new Date() } },
          ).catch(() => null).finally(() => stopDispatchFlow(rideId));
          return;
        }
        closeRideAsUnmatched(rideId)
          .catch((error) => console.error('Failed to mark ride unmatched', error))
          .finally(() => stopDispatchFlow(rideId));
      }, closeDelayMs);

        saveDispatchState(rideId, {
          radiusIndex: attemptIndex,
          driverIds: targetDrivers.map((driver) => String(driver._id)),
          notifiedDriverIds: nextNotifiedDriverIds,
          timer,
        });

      return;
    }

    scheduleNextAttempt(rideId, attemptIndex + 1, dispatchConfig.retryDelayMs);
  } catch (error) {
    await closeRideAsUnmatched(rideId);
    stopDispatchFlow(rideId);
    throw error;
  }
};

export const startDispatchFlow = async (ride, { forceRestart = false } = {}) => {
  if (!ride?._id) {
    return;
  }

  if (!forceRestart && hasLocalDispatchFlow(ride._id)) {
    return;
  }

  stopDispatchFlow(ride._id, { releaseLease: false });

  const ownsDispatch = await ensureDispatchLease(ride._id);
  if (!ownsDispatch) {
    return;
  }

  const scheduledAt = ride?.scheduledAt ? new Date(ride.scheduledAt) : null;
  // Start searching a lead window before the scheduled pickup, so a captain is
  // lined up ahead of time instead of only when the trip is already due. If the
  // lead window has already passed (e.g. a trip booked for 10 minutes out),
  // delayMs goes <= 0 and we fall through to dispatching immediately.
  const delayMs = scheduledAt
    ? scheduledAt.getTime() - SCHEDULED_DISPATCH_LEAD_MS - Date.now()
    : 0;
  const bookingMode = String(ride?.bookingMode || 'normal').trim().toLowerCase();
  const isOutstationImmediate =
    isOutstationScheduledRide(ride) &&
    (!ride?.dispatchTracking?.initialDispatchDoneAt || forceRestart);
  const shouldDispatchImmediately = bookingMode === 'bidding' || isOutstationImmediate;

  if (!shouldDispatchImmediately && scheduledAt && Number.isFinite(delayMs) && delayMs > 0) {
    const rideId = String(ride._id);
    const timer = setTimeout(() => {
      scheduledDispatchTimers.delete(rideId);
      dispatchAttempt(ride._id, 0).catch((error) => {
        console.error('Scheduled dispatch failed', error);
      });
    }, delayMs);

    scheduledDispatchTimers.set(rideId, timer);
    return;
  }

  try {
    await dispatchAttempt(ride._id, 0);
  } catch (error) {
    console.error('Initial dispatch attempt failed', error);
  }
};

export const restoreScheduledDispatches = async () => {
  const now = new Date();
  const nowMs = now.getTime();
  const rides = await Ride.find({
    status: RIDE_STATUS.SEARCHING,
    liveStatus: RIDE_LIVE_STATUS.SEARCHING,
    bookingSource: { $ne: 'website' },
  }).select('_id serviceType driverId scheduledAt bookingMode dispatchTracking');

  for (const ride of rides) {
    if (isOutstationScheduledRide(ride)) {
      const pickupMs = new Date(ride.scheduledAt).getTime();
      if (!Number.isFinite(pickupMs)) continue;
      if (pickupMs <= nowMs) {
        await closeRideAsUnmatched(ride._id).catch(() => null);
        stopDispatchFlow(ride._id);
        continue;
      }
      if (hasLocalDispatchFlow(ride._id)) continue;

      const msLeft = pickupMs - nowMs;
      if (!ride.dispatchTracking?.initialDispatchDoneAt) {
        await startDispatchFlow(ride);
      } else if (
        msLeft <= OUTSTATION_REDISPATCH_2H_MS &&
        msLeft > OUTSTATION_REDISPATCH_30M_MS &&
        !ride.dispatchTracking?.sameDayRedispatch2hAt
      ) {
        await Ride.updateOne(
          { _id: ride._id },
          {
            $set: {
              'dispatchTracking.notifiedDriverIds': [],
              'dispatchTracking.sameDayRedispatch2hAt': now,
            },
          },
        ).catch(() => null);
        await startDispatchFlow(ride, { forceRestart: true });
      } else if (
        msLeft <= OUTSTATION_REDISPATCH_30M_MS &&
        !ride.dispatchTracking?.sameDayRedispatch30mAt
      ) {
        await Ride.updateOne(
          { _id: ride._id },
          {
            $set: {
              'dispatchTracking.notifiedDriverIds': [],
              'dispatchTracking.sameDayRedispatch30mAt': now,
            },
          },
        ).catch(() => null);
        await startDispatchFlow(ride, { forceRestart: true });
      }
      continue;
    }

    if (hasLocalDispatchFlow(ride._id)) {
      continue;
    }

    await startDispatchFlow(ride);
  }

  // Send 2h & 30m ride-day reminders to drivers who already accepted scheduled rides.
  const reminderWindowEnd = new Date(nowMs + OUTSTATION_REDISPATCH_2H_MS);
  const upcomingAssigned = await Ride.find({
    status: RIDE_STATUS.ACCEPTED,
    driverId: { $ne: null },
    scheduledAt: { $gt: now, $lte: reminderWindowEnd },
    $or: [
      { 'dispatchTracking.driverReminder2hSentAt': null },
      { 'dispatchTracking.driverReminder30mSentAt': null },
    ],
  }).select('_id driverId serviceType scheduledAt pickupAddress dropAddress dispatchTracking').lean();

  for (const ride of upcomingAssigned) {
    const pickupMs = new Date(ride.scheduledAt).getTime();
    const msLeft = pickupMs - nowMs;
    const driverId = String(ride.driverId || '');
    if (!driverId) continue;

    if (msLeft <= OUTSTATION_REDISPATCH_30M_MS && !ride.dispatchTracking?.driverReminder30mSentAt) {
      const claimed = await Ride.findOneAndUpdate(
        { _id: ride._id, 'dispatchTracking.driverReminder30mSentAt': null },
        { $set: { 'dispatchTracking.driverReminder30mSentAt': now } },
      );
      if (claimed) {
        const title = 'Scheduled Ride Starting Soon';
        const body = `Pickup in ~30 mins: ${ride.pickupAddress || 'Pickup'} -> ${ride.dropAddress || 'Drop'}`;
        emitToDriver(driverId, 'scheduledRideReminder', { rideId: String(ride._id), title, body, scheduledAt: ride.scheduledAt });
        sendPushNotificationToEntities({
          driverIds: [driverId],
          title,
          body,
          data: { type: 'scheduled_ride_reminder', rideId: String(ride._id), serviceType: ride.serviceType || 'ride' },
        }).catch(() => null);
      }
    } else if (msLeft <= OUTSTATION_REDISPATCH_2H_MS && msLeft > OUTSTATION_REDISPATCH_30M_MS && !ride.dispatchTracking?.driverReminder2hSentAt) {
      const claimed = await Ride.findOneAndUpdate(
        { _id: ride._id, 'dispatchTracking.driverReminder2hSentAt': null },
        { $set: { 'dispatchTracking.driverReminder2hSentAt': now } },
      );
      if (claimed) {
        const title = 'Upcoming Scheduled Ride Today';
        const body = `Pickup in ~2 hours: ${ride.pickupAddress || 'Pickup'} -> ${ride.dropAddress || 'Drop'}`;
        emitToDriver(driverId, 'scheduledRideReminder', { rideId: String(ride._id), title, body, scheduledAt: ride.scheduledAt });
        sendPushNotificationToEntities({
          driverIds: [driverId],
          title,
          body,
          data: { type: 'scheduled_ride_reminder', rideId: String(ride._id), serviceType: ride.serviceType || 'ride' },
        }).catch(() => null);
      }
    }
  }
};

export const startDispatchRecoveryLoop = () => {
  if (dispatchRecoveryTimer) {
    return;
  }

  dispatchRecoveryTimer = setInterval(() => {
    restoreScheduledDispatches().catch((error) => {
      console.error('Dispatch recovery sweep failed', error);
    });
  }, DISPATCH_RECOVERY_INTERVAL_MS);

  dispatchRecoveryTimer.unref?.();
};

export const notifyLateAvailableDriver = async (driverId) => {
  if (!driverId || activeDispatches.size === 0) {
    return;
  }

  const driverKey = String(driverId);
  const lastNotifiedAt = lateDriverNotificationTimestamps.get(driverKey) || 0;
  if (Date.now() - lastNotifiedAt < LATE_DRIVER_NOTIFICATION_COOLDOWN_MS) {
    return;
  }

  if (lateDriverNotificationInflight.has(driverKey)) {
    return lateDriverNotificationInflight.get(driverKey);
  }

  const notifyPromise = (async () => {
    lateDriverNotificationTimestamps.set(driverKey, Date.now());

    const driver = await Driver.findById(driverId)
      .select('_id isOnline isOnRide wallet location zoneId vehicleTypeId vehicleType vehicleIconType');

    if (!driver?.isOnline || driver?.isOnRide || driver?.wallet?.isBlocked || !driver?.location?.coordinates?.length) {
      return;
    }

    const activeRideIds = Array.from(activeDispatches.keys());

    for (const rideId of activeRideIds) {
      const ride = await Ride.findById(rideId).populate('userId', 'name phone countryCode profileImage');

      if (!ride || ride.status !== RIDE_STATUS.SEARCHING) {
        continue;
      }

      // Per ride, not once for the loop: a ride being bid on runs on the
      // admin's bidding timers rather than the regular ride's.
      const dispatchConfig = await resolveTransportDispatchConfig({
        bidding: ride.pricingNegotiationMode === 'driver_bid',
      });
      const dispatchState = getDispatchState(rideId);

      if (
        dispatchState.notifiedDriverIds.includes(driverKey) ||
        dispatchState.rejectedDriverIds.includes(driverKey)
      ) {
        continue;
      }

      const attemptIndex = Number.isInteger(dispatchState.radiusIndex) ? dispatchState.radiusIndex : 0;
      const radius = getAttemptRadiusMeters(
        dispatchConfig.baseDistanceMeters || dispatchConfig.maxDistanceMeters,
        attemptIndex,
      );
      const dispatchVehicleTypeIds = getDispatchVehicleTypeIds(ride);
      const { zone, drivers, searchRadiusMeters } = await matchDispatchDrivers({
        ride,
        radius,
        dispatchVehicleTypeIds,
      });

      const matchedDriver = drivers.find((item) => String(item._id) === driverKey);
      if (!matchedDriver) {
        continue;
      }

      const effectiveRadius = Number.isFinite(searchRadiusMeters) && searchRadiusMeters > 0
        ? searchRadiusMeters
        : radius;

      const nextNotifiedDriverIds = [...dispatchState.notifiedDriverIds, driverKey];
      const nextDriverIds = dispatchConfig.dispatchType === 'broadcast'
        ? [...new Set([...dispatchState.driverIds, driverKey])]
        : dispatchState.driverIds.length
          ? dispatchState.driverIds
          : [driverKey];

      saveDispatchState(rideId, {
        driverIds: nextDriverIds,
        notifiedDriverIds: nextNotifiedDriverIds,
      });

      await emitRideRequestToDrivers({
        ride,
        targetDrivers: [matchedDriver],
        zone,
        effectiveRadius,
        dispatchVehicleTypeIds,
        dispatchConfig,
        attemptIndex,
      });
    }
  })()
    .finally(() => {
      lateDriverNotificationInflight.delete(driverKey);
    });

  lateDriverNotificationInflight.set(driverKey, notifyPromise);
  return notifyPromise;
};

export const notifyRideAccepted = async (ride) => {
  const state = getDispatchState(ride._id);
  closeBookingAlert(ride._id);
  stopDispatchFlow(ride._id);
  await persistDispatchTrackingProgress({ rideId: ride._id, reset: true }).catch(() => null);

  // Once one driver wins the race, the rider is updated and the rest are told to stop.
  const populatedRide = await Ride.findById(ride._id).populate(
    'driverId',
    'name phone profileImage vehicleTypeId vehicleType vehicleIconType vehicleNumber vehicleColor vehicleMake vehicleModel vehicleImage rating',
  );

  if (!populatedRide) {
    return;
  }

  emitToRoom(getUserRoom(populatedRide.userId), 'rideAccepted', {
    rideId: String(populatedRide._id),
    room: getRideRoom(populatedRide._id),
    type: populatedRide.serviceType || 'ride',
    serviceType: populatedRide.serviceType || 'ride',
    status: populatedRide.status,
    liveStatus: populatedRide.liveStatus,
    otp: populatedRide.otp || '',
    scheduledAt: populatedRide.scheduledAt || null,
    scheduledActivatedAt: populatedRide.scheduledActivatedAt || null,
    vehicleIconType: populatedRide.vehicleIconType || '',
    vehicleIconUrl: populatedRide.vehicleIconUrl || '',
    driver: populatedRide.driverId,
    parcel: populatedRide.parcel || null,
  });

  emitToRoom(getUserRoom(populatedRide.userId), SOCKET_EVENTS.RIDE_STATE, {
    rideId: String(populatedRide._id),
    room: getRideRoom(populatedRide._id),
    type: populatedRide.serviceType || 'ride',
    serviceType: populatedRide.serviceType || 'ride',
    status: populatedRide.status,
    liveStatus: populatedRide.liveStatus,
    fare: populatedRide.fare,
    estimatedDistanceMeters: populatedRide.estimatedDistanceMeters || 0,
    estimatedDurationMinutes: populatedRide.estimatedDurationMinutes || 0,
    paymentMethod: populatedRide.paymentMethod,
    otp: populatedRide.otp || '',
    vehicleIconType: populatedRide.vehicleIconType || '',
    vehicleIconUrl: populatedRide.vehicleIconUrl || '',
    parcel: populatedRide.parcel || null,
    intercity: populatedRide.intercity || null,
    rental: serializeRideRental(populatedRide.rental),
    commissionAmount: populatedRide.commissionAmount,
    driverEarnings: populatedRide.driverEarnings,
    pickupLocation: populatedRide.pickupLocation,
    pickupAddress: populatedRide.pickupAddress || '',
    dropLocation: populatedRide.dropLocation,
    dropAddress: populatedRide.dropAddress || '',
    acceptedAt: populatedRide.acceptedAt,
    startedAt: populatedRide.startedAt,
    completedAt: populatedRide.completedAt,
    lastDriverLocation: populatedRide.lastDriverLocation?.coordinates?.length
      ? {
          type: populatedRide.lastDriverLocation.type,
          coordinates: populatedRide.lastDriverLocation.coordinates,
          heading: populatedRide.lastDriverLocation.heading,
          speed: populatedRide.lastDriverLocation.speed,
          updatedAt: populatedRide.lastDriverLocation.updatedAt,
        }
      : null,
    driver: populatedRide.driverId,
  });

  emitToRoom(getRideRoom(populatedRide._id), SOCKET_EVENTS.RIDE_STATUS_UPDATED, {
    rideId: String(populatedRide._id),
    status: populatedRide.status,
    liveStatus: populatedRide.liveStatus,
    acceptedAt: populatedRide.acceptedAt,
  });

  emitToRoom(getDriverRoom(populatedRide.driverId._id), 'rideAccepted', {
    rideId: String(populatedRide._id),
    room: getRideRoom(populatedRide._id),
    status: populatedRide.status,
    liveStatus: populatedRide.liveStatus,
    acceptedAt: populatedRide.acceptedAt,
    scheduledAt: populatedRide.scheduledAt || null,
    scheduledActivatedAt: populatedRide.scheduledActivatedAt || null,
    otp: populatedRide.otp || '',
  });

  emitToRoom(getRideRoom(populatedRide._id), 'rideRequestClosed', {
    rideId: String(populatedRide._id),
        acceptedDriverId: String(populatedRide.driverId._id),
        notifiedDriverIds: state.notifiedDriverIds,
        reason: 'accepted-by-another-driver',
  });

  for (const driverId of state.notifiedDriverIds) {
    emitToDriver(driverId, 'rideRequestClosed', {
      rideId: String(populatedRide._id),
      acceptedDriverId: String(populatedRide.driverId._id),
      reason: 'accepted-by-another-driver',
    });
  }

  sendPushNotificationToEntities({
    userIds: [String(populatedRide.userId)],
    title: 'Ride accepted',
    body: populatedRide.driverId?.name
      ? `${populatedRide.driverId.name} accepted your request.`
      : 'A driver accepted your request.',
    data: {
      type: 'ride_accepted',
      rideId: String(populatedRide._id),
      serviceType: populatedRide.serviceType || 'ride',
      driverId: String(populatedRide.driverId?._id || ''),
    },
  }).catch((error) => {
    console.error('Failed to send user ride-accepted push notification', error);
  });
};

export const notifyRideBidUpdated = async ({ ride, bid }) => {
  const safeRide = ride?._id ? ride : await Ride.findById(ride?.rideId || ride);

  if (!safeRide) {
    return;
  }

  const payload = {
    rideId: String(safeRide._id),
    bookingMode: safeRide.bookingMode || 'normal',
    pricingNegotiationMode: safeRide.pricingNegotiationMode || 'none',
    biddingStatus: safeRide.biddingStatus || 'none',
    fare: Number(safeRide.fare || 0),
    baseFare: Number(safeRide.baseFare || safeRide.fare || 0),
    bidFloorFare: Number(safeRide.bidFloorFare ?? safeRide.baseFare ?? safeRide.fare ?? 0),
    userMaxBidFare: Number(safeRide.userMaxBidFare || safeRide.fare || 0),
    bidCeilingMaxFare: Number(safeRide.bidCeilingMaxFare || safeRide.userMaxBidFare || safeRide.fare || 0),
    bidStepAmount: Number(safeRide.bidStepAmount || 10),
    fareIncreaseWaitMinutes: Number(safeRide.fareIncreaseWaitMinutes || 0),
    nextFareIncreaseAt: safeRide.nextFareIncreaseAt || null,
    driverCounter: { enabled: Boolean(safeRide.driverCounter?.enabled), maxPercentage: Number(safeRide.driverCounter?.maxPercentage || 0), stepAmount: Number(safeRide.driverCounter?.stepAmount || 10) },
    bid,
  };

  emitToRoom(getUserRoom(safeRide.userId), 'rideBidUpdated', payload);
  emitToRoom(getRideRoom(safeRide._id), 'rideBidUpdated', payload);
};

export const notifyRideBiddingUpdated = async (ride) => {
  const safeRide = ride?._id ? ride : await Ride.findById(ride);

  if (!safeRide) {
    return;
  }

  const payload = {
    rideId: String(safeRide._id),
    bookingMode: safeRide.bookingMode || 'normal',
    pricingNegotiationMode: safeRide.pricingNegotiationMode || 'none',
    biddingStatus: safeRide.biddingStatus || 'none',
    fare: Number(safeRide.fare || 0),
    baseFare: Number(safeRide.baseFare || safeRide.fare || 0),
    bidFloorFare: Number(safeRide.bidFloorFare ?? safeRide.baseFare ?? safeRide.fare ?? 0),
    userMaxBidFare: Number(safeRide.userMaxBidFare || safeRide.fare || 0),
    bidCeilingMaxFare: Number(safeRide.bidCeilingMaxFare || safeRide.userMaxBidFare || safeRide.fare || 0),
    bidStepAmount: Number(safeRide.bidStepAmount || 10),
    fareIncreaseWaitMinutes: Number(safeRide.fareIncreaseWaitMinutes || 0),
    nextFareIncreaseAt: safeRide.nextFareIncreaseAt || null,
    driverCounter: { enabled: Boolean(safeRide.driverCounter?.enabled), maxPercentage: Number(safeRide.driverCounter?.maxPercentage || 0), stepAmount: Number(safeRide.driverCounter?.stepAmount || 10) },
  };

  emitToRoom(getUserRoom(safeRide.userId), 'rideBiddingUpdated', payload);
  emitToRoom(getRideRoom(safeRide._id), 'rideBiddingUpdated', payload);

  const dispatchState = getDispatchState(safeRide._id);
  for (const driverId of dispatchState.notifiedDriverIds) {
    emitToDriver(driverId, 'rideBiddingUpdated', payload);
  }
};
