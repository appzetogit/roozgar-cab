import mongoose from 'mongoose';
import { ApiError } from '../../../utils/ApiError.js';
import { getOrLoadCachedValue } from '../../../utils/cache.js';
import { normalizePoint, toPoint } from '../../../utils/geo.js';
import { RIDE_LIVE_STATUS, RIDE_STATUS } from '../constants/index.js';
import { AdminBusinessSetting } from '../admin/models/AdminBusinessSetting.js';
import { SetPrice } from '../admin/models/SetPrice.js';
import { Vehicle } from '../admin/models/Vehicle.js';
import { Driver } from '../driver/models/Driver.js';
import { WalletTransaction } from '../driver/models/WalletTransaction.js';
import { incrementDriverTodaySummaryForCompletedRide } from '../driver/services/driverTodaySummaryService.js';
import { applyDriverWalletAdjustment, ensureDriverWalletCanAcceptRide, settleCompletedRideWallet } from '../driver/services/walletService.js';
import { sendRideInvoiceEmail } from './invoiceService.js';
import { sendPushNotificationToEntities } from './pushNotificationService.js';
import { Delivery } from '../user/models/Delivery.js';
import { RideBid } from '../user/models/RideBid.js';
import { applyOutstationExtraDays, resolveOutstationDayQuote } from './outstationDays.js';
import { amountDueAfterAdvance, appliedAdvanceAmount, claimAdvance, linkAdvanceToRide, quoteAdvance, releaseAdvance } from './rideAdvanceService.js';
import { Ride } from '../user/models/Ride.js';
import { User } from '../user/models/User.js';
import { UserWallet } from '../user/models/UserWallet.js';
import { consumeUserSubscriptionRide, resolveApplicableUserSubscription } from '../user/services/subscriptionService.js';
import { applyPromoToRideInTransaction } from './promoService.js';
import { ABSOLUTE_MAX_MULTIPLIER, getSurgeAt, getSurgeProfiles, surgeForVehicle } from './surgeService.js';
import { closeBookingAlert } from './dispatchService.js';
import { estimateTolls, isRoundTripValue } from './tollService.js';
import { classifyTrip } from './tripCategoryService.js';
import { getTipSettings } from './appSettingsService.js';
import { getBidRideSettings, SCHEDULED_DISPATCH_LEAD_MS } from './transportSettingsService.js';
import { resolveBiddingPolicy, resolveDriverCounterRange } from './biddingPolicyService.js';
import { resolveRideRoute } from './routeService.js';
import { compareFareToQuote, computeCityFare } from './fareQuoteService.js';
import { applyHourlyRentalCharges, driverTakesRentals, resolveHourlyRentalQuote, serializeRideRental } from './rentalPackageService.js';

const clearUserActiveRideIfPresent = async (user) => {
  if (!user?.currentRideId) {
    return;
  }

  const activeRide = await Ride.findById(user.currentRideId);

  if (!activeRide) {
    user.currentRideId = null;
    await user.save();
    return;
  }

  if ([RIDE_STATUS.COMPLETED, RIDE_STATUS.CANCELLED].includes(activeRide.status) || isRideScheduledForFuture(activeRide)) {
    user.currentRideId = null;
    await user.save();
    return;
  }

  activeRide.status = RIDE_STATUS.CANCELLED;
  activeRide.liveStatus = RIDE_LIVE_STATUS.CANCELLED;
  await activeRide.save();
  closeBookingAlert(activeRide._id);
  await syncDeliveryWithRide(activeRide);

  await Promise.all([
    activeRide.driverId ? Driver.findByIdAndUpdate(activeRide.driverId, { isOnRide: false }) : Promise.resolve(),
    User.findByIdAndUpdate(activeRide.userId, { currentRideId: null }),
  ]);

  user.currentRideId = null;
};

export const clearDriverActiveRideIfStale = async (driverOrId) => {
  const driver =
    typeof driverOrId === 'object' && driverOrId?._id
      ? driverOrId
      : await Driver.findById(driverOrId);

  if (!driver?.isOnRide) {
    return driver;
  }

  const activeRide = await Ride.findOne({
    driverId: driver._id,
    status: { $in: activeRideStatuses },
  }).select('_id status liveStatus');

  if (activeRide) {
    return driver;
  }

  driver.isOnRide = false;
  await driver.save();

  return driver;
};

const normalizeRidePaymentMethod = (paymentMethod) => (
  !paymentMethod || String(paymentMethod).trim().toLowerCase() === 'cash' ? 'cash' : 'online'
);

const isNonCabOutstationVehicle = (vehicle = {}) => {
  if (!vehicle) return false;
  const tt = String(vehicle.transport_type || '').trim().toLowerCase();
  const dc = String(vehicle.delivery_category || '').trim().toLowerCase();
  if (tt === 'delivery' || dc) return true;
  const text = [
    vehicle.icon_types,
    vehicle.category,
    vehicle.vehicle_type,
    vehicle.name,
  ].map((v) => String(v || '').toLowerCase()).join(' ');
  const blocked = [
    'bike', 'scooter', 'scooty', 'moto', 'two_wheeler', 'two-wheeler',
    '2wheeler', 'auto', 'rickshaw', 'erickshaw', 'e-rickshaw',
    'tuktuk', 'tuk', 'parcel', 'truck', 'mover', 'bus',
  ];
  return blocked.some((word) => text.includes(word));
};

const normalizeServiceType = (serviceType) => {
  const normalized = String(serviceType || 'ride').trim().toLowerCase();
  return ['parcel', 'intercity', 'hourly_rental'].includes(normalized) ? normalized : 'ride';
};

const ensureUserWallet = async (userId) => {
  if (!userId) {
    return;
  }

  await UserWallet.updateOne(
    { userId },
    { $setOnInsert: { userId, balance: 0, refundWallet: 0, transactions: [] } },
    { upsert: true },
  );
};

const getUserReferralProgramSettings = async () => {
  const setting = await AdminBusinessSetting.findOne({ scope: 'default' }).lean();
  const userReferral = setting?.referral?.user || {};

  return {
    enabled: Boolean(userReferral.enabled),
    type: String(userReferral.type || 'instant_referrer').trim().toLowerCase(),
    amount: Math.max(0, Number(userReferral.amount || 0) || 0),
    rideCount: Math.max(0, Number(userReferral.ride_count || 0) || 0),
  };
};

const getDriverReferralProgramSettings = async () => {
  const setting = await AdminBusinessSetting.findOne({ scope: 'default' }).lean();
  const driverReferral = setting?.referral?.driver || {};

  return {
    enabled: Boolean(driverReferral.enabled),
    type: String(driverReferral.type || 'instant_referrer').trim().toLowerCase(),
    amount: Math.max(0, Number(driverReferral.amount || 0) || 0),
    rideCount: Math.max(0, Number(driverReferral.ride_count || 0) || 0),
  };
};

const creditUserWalletByReference = async ({ userId, amount, title, referenceKey }) => {
  const normalizedAmount = Math.max(0, Number(amount || 0) || 0);
  const normalizedReferenceKey = String(referenceKey || '').trim();

  if (!userId || normalizedAmount <= 0 || !normalizedReferenceKey) {
    return 'skipped';
  }

  await ensureUserWallet(userId);

  const existingTransaction = await UserWallet.findOne({
    userId,
    'transactions.referenceKey': normalizedReferenceKey,
  })
    .select('_id')
    .lean();

  if (existingTransaction) {
    return 'existing';
  }

  await UserWallet.updateOne(
    { userId },
    {
      $inc: { balance: normalizedAmount },
      $push: {
        transactions: {
          $each: [
            {
              kind: 'credit',
              amount: normalizedAmount,
              title: String(title || 'Referral Reward').trim(),
              referenceKey: normalizedReferenceKey,
            },
          ],
          $slice: -50,
        },
      },
    },
  );

  return 'credited';
};

const creditDriverWalletByReference = async ({ driverId, amount, title, referenceKey, metadata = {} }) => {
  const normalizedAmount = Math.max(0, Number(amount || 0) || 0);
  const normalizedReferenceKey = String(referenceKey || '').trim();

  if (!driverId || normalizedAmount <= 0 || !normalizedReferenceKey) {
    return 'skipped';
  }

  const existingTransaction = await WalletTransaction.findOne({
    driverId,
    'metadata.referenceKey': normalizedReferenceKey,
  })
    .select('_id')
    .lean();

  if (existingTransaction) {
    return 'existing';
  }

  await applyDriverWalletAdjustment({
    driverId,
    amount: normalizedAmount,
    type: 'adjustment',
    description: String(title || 'Referral Reward').trim(),
    metadata: {
      ...metadata,
      referenceKey: normalizedReferenceKey,
      source: 'driver_referral',
    },
  });

  return 'credited';
};

const processCompletedRideReferralReward = async (ride) => {
  if (!ride?.userId) {
    return;
  }

  const referredUser = await User.findById(ride.userId)
    .select('phone referredBy referredRideCompletionCount referralRewardGrantedAt')
    .lean();

  if (!referredUser?.referredBy || referredUser?.referralRewardGrantedAt) {
    return;
  }

  const settings = await getUserReferralProgramSettings();
  const isConditionalProgram =
    settings.enabled &&
    ['conditional_referrer', 'conditional_referrer_new'].includes(settings.type);

  if (!isConditionalProgram) {
    return;
  }

  const completedRideCount = await Ride.countDocuments({
    userId: ride.userId,
    status: RIDE_STATUS.COMPLETED,
    serviceType: { $in: ['ride', 'intercity', 'hourly_rental'] },
  });

  const requiredRideCount = Math.max(1, settings.rideCount || 1);

  await User.updateOne(
    { _id: ride.userId },
    { $set: { referredRideCompletionCount: completedRideCount } },
  );

  if (completedRideCount < requiredRideCount || settings.amount <= 0) {
    return;
  }

  const rewardBaseKey = `user-referral:completed:${String(ride.userId)}:${requiredRideCount}`;
  const referrerResult = await creditUserWalletByReference({
    userId: referredUser.referredBy,
    amount: settings.amount,
    title: `Referral reward after ${completedRideCount} completed rides by ${referredUser.phone || 'referred user'}`,
    referenceKey: `${rewardBaseKey}:referrer`,
  });

  let newUserResult = 'skipped';
  if (settings.type === 'conditional_referrer_new') {
    newUserResult = await creditUserWalletByReference({
      userId: ride.userId,
      amount: settings.amount,
      title: `Referral completion reward after ${completedRideCount} rides`,
      referenceKey: `${rewardBaseKey}:new-user`,
    });
  }

  const rewardSatisfied =
    ['credited', 'existing'].includes(referrerResult) &&
    (settings.type !== 'conditional_referrer_new' || ['credited', 'existing'].includes(newUserResult));

  if (rewardSatisfied) {
    await User.updateOne(
      { _id: ride.userId },
      { $set: { referralRewardGrantedAt: new Date(), referredRideCompletionCount: completedRideCount } },
    );
  }
};

const processCompletedDriverReferralReward = async (ride) => {
  if (!ride?.driverId) {
    return;
  }

  const referredDriver = await Driver.findById(ride.driverId)
    .select('phone referredBy referredRideCompletionCount referralRewardGrantedAt')
    .lean();

  if (!referredDriver?.referredBy || referredDriver?.referralRewardGrantedAt) {
    return;
  }

  const settings = await getDriverReferralProgramSettings();
  const isConditionalProgram =
    settings.enabled &&
    ['conditional_referrer', 'conditional_referrer_new'].includes(settings.type);

  if (!isConditionalProgram) {
    return;
  }

  const completedRideCount = await Ride.countDocuments({
    driverId: ride.driverId,
    status: RIDE_STATUS.COMPLETED,
  });

  const requiredRideCount = Math.max(1, settings.rideCount || 1);

  await Driver.updateOne(
    { _id: ride.driverId },
    { $set: { referredRideCompletionCount: completedRideCount } },
  );

  if (completedRideCount < requiredRideCount || settings.amount <= 0) {
    return;
  }

  const rewardBaseKey = `driver-referral:completed:${String(ride.driverId)}:${requiredRideCount}`;
  const referrerResult = await creditDriverWalletByReference({
    driverId: referredDriver.referredBy,
    amount: settings.amount,
    title: `Referral reward after ${completedRideCount} completed rides by ${referredDriver.phone || 'referred driver'}`,
    referenceKey: `${rewardBaseKey}:referrer`,
    metadata: {
      referredDriverId: String(ride.driverId),
      completedRideCount,
    },
  });

  let newDriverResult = 'skipped';
  if (settings.type === 'conditional_referrer_new') {
    newDriverResult = await creditDriverWalletByReference({
      driverId: ride.driverId,
      amount: settings.amount,
      title: `Referral completion reward after ${completedRideCount} rides`,
      referenceKey: `${rewardBaseKey}:new-driver`,
      metadata: {
        referrerDriverId: String(referredDriver.referredBy),
        completedRideCount,
      },
    });
  }

  const rewardSatisfied =
    ['credited', 'existing'].includes(referrerResult) &&
    (settings.type !== 'conditional_referrer_new' || ['credited', 'existing'].includes(newDriverResult));

  if (rewardSatisfied) {
    await Driver.updateOne(
      { _id: ride.driverId },
      { $set: { referralRewardGrantedAt: new Date(), referredRideCompletionCount: completedRideCount } },
    );
  }
};

const normalizeAddress = (value = '') => String(value || '').trim();
const generateRideOtp = () => String(Math.floor(1000 + Math.random() * 9000));

/// The rider's ride OTP: the same four digits for every trip they take.
///
/// Kept on the account and resolved once. A rider who already has rides keeps
/// the code from their most recent one, so a code a driver has already been
/// given does not change underneath them.
const resolveRiderOtp = async (user) => {
  if (/^\d{4}$/.test(String(user.rideOtp || ''))) {
    return String(user.rideOtp);
  }

  const previous = await Ride.findOne({ userId: user._id, otp: /^\d{4}$/ })
    .sort({ createdAt: -1 })
    .select('otp')
    .lean();

  const otp = previous?.otp || generateRideOtp();
  user.rideOtp = otp;
  await User.updateOne({ _id: user._id }, { $set: { rideOtp: otp } });
  return otp;
};
const DEFAULT_BID_STEP_AMOUNT = 10;
const DEFAULT_MAX_BID_STEPS = 5;

/// Sender photos: at most two, each a plain URL. Anything else is dropped
/// rather than stored, so a malformed client cannot push arbitrary payloads
/// into the ride document.
const normalizeParcelPhotos = (value) => {
  if (!Array.isArray(value)) return [];

  return value
    .map((entry) => String(entry || '').trim())
    .filter((entry) => entry.length > 0 && entry.length <= 2048)
    .slice(0, 2);
};

/// Carries a stored proof forward unchanged. Only ever reads what the driver
/// endpoint already wrote - never rider input.
const normalizeParcelProof = (proof = {}) => ({
  url: String(proof?.url || '').trim(),
  at: proof?.at || null,
});

const normalizeParcelPayload = (parcel = {}) => ({
  category: String(parcel.category || '').trim(),
  weight: String(parcel.weight || '').trim(),
  description: String(parcel.description || '').trim(),
  deliveryCategory: String(parcel.deliveryCategory || parcel.delivery_category || '').trim().toLowerCase(),
  goodsTypeFor: String(parcel.goodsTypeFor || parcel.goods_type_for || '').trim(),
  deliveryScope: String(parcel.deliveryScope || (parcel.isOutstation ? 'outstation' : 'city')).trim().toLowerCase() === 'outstation'
    ? 'outstation'
    : 'city',
  isOutstation: Boolean(parcel.isOutstation || String(parcel.deliveryScope || '').trim().toLowerCase() === 'outstation'),
  senderName: String(parcel.senderName || '').trim(),
  senderMobile: String(parcel.senderMobile || '').trim(),
  receiverName: String(parcel.receiverName || '').trim(),
  receiverMobile: String(parcel.receiverMobile || '').trim(),
  photos: normalizeParcelPhotos(parcel.photos),
  instructions: String(parcel.instructions || parcel.specialInstructions || '').trim().slice(0, 500),
});

const normalizeIntercityPayload = (intercity = {}) => ({
  bookingId: String(intercity.bookingId || '').trim(),
  fromCity: String(intercity.fromCity || '').trim(),
  toCity: String(intercity.toCity || '').trim(),
  tripType: String(intercity.tripType || '').trim(),
  travelDate: String(intercity.travelDate || intercity.date || '').trim(),
  // When the rider wants to be driven back. Only meaningful for a round trip;
  // one-way bookings leave it blank. Stored as the client's ISO string so the
  // driver app can show "returning on ..." without a second schema shape.
  returnDate: String(intercity.returnDate || intercity.returnAt || '').trim(),
  passengers: Math.max(Number(intercity.passengers || 1), 1),
  distance: Math.max(Number(intercity.distance || 0), 0),
  vehicleName: String(intercity.vehicleName || '').trim(),
  packageId: String(intercity.packageId || '').trim(),
  packageTypeName: String(intercity.packageTypeName || '').trim(),
});

const normalizeScheduledAt = (value) => {
  if (!value) {
    return null;
  }

  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

export const DRIVER_SCHEDULE_LOCK_WINDOW_MS = 30 * 60 * 1000;
const DRIVER_SCHEDULE_MIN_DURATION_MINUTES = 30;
const DRIVER_SCHEDULE_TURNOVER_BUFFER_MS = 15 * 60 * 1000;

const getScheduledRideTimestamp = (ride = {}) => {
  const scheduledAt = ride?.scheduledAt ? new Date(ride.scheduledAt) : null;
  const time = scheduledAt?.getTime?.() || NaN;
  return Number.isFinite(time) ? time : NaN;
};

const SCHEDULED_ACTIVATION_WINDOW_MS = 30 * 60 * 1000;

export const isRideScheduledForFuture = (ride = {}, referenceTime = new Date()) => {
  if (ride?.scheduledActivatedAt) return false;
  const live = String(ride?.liveStatus || '').toLowerCase();
  if (['arriving', 'started', 'arrived', 'completed'].includes(live)) return false;
  const scheduledTime = getScheduledRideTimestamp(ride);
  return Number.isFinite(scheduledTime) && scheduledTime > new Date(referenceTime).getTime() + SCHEDULED_ACTIVATION_WINDOW_MS;
};

const getScheduledRideCommitmentWindow = (ride = {}) => {
  const scheduledTime = getScheduledRideTimestamp(ride);

  if (!Number.isFinite(scheduledTime)) {
    return null;
  }

  const durationMinutes = Math.max(
    DRIVER_SCHEDULE_MIN_DURATION_MINUTES,
    Number(ride?.estimatedDurationMinutes || 0),
  );

  return {
    startTime: scheduledTime - DRIVER_SCHEDULE_LOCK_WINDOW_MS,
    endTime:
      scheduledTime +
      (durationMinutes * 60 * 1000) +
      DRIVER_SCHEDULE_TURNOVER_BUFFER_MS,
  };
};

const doRideCommitmentWindowsOverlap = (firstWindow, secondWindow) => (
  Boolean(firstWindow)
  && Boolean(secondWindow)
  && firstWindow.startTime < secondWindow.endTime
  && secondWindow.startTime < firstWindow.endTime
);

export const findDriverConflictingScheduledRide = async ({
  driverId,
  ride,
  excludeRideId = null,
  session = null,
} = {}) => {
  const normalizedDriverId = String(driverId || '').trim();
  const targetWindow = getScheduledRideCommitmentWindow(ride);

  if (!normalizedDriverId || !targetWindow) {
    return null;
  }

  const query = {
    driverId: normalizedDriverId,
    scheduledAt: { $ne: null },
    status: { $in: [RIDE_STATUS.SEARCHING, RIDE_STATUS.ACCEPTED, RIDE_STATUS.ONGOING] },
    liveStatus: { $nin: [RIDE_LIVE_STATUS.CANCELLED, RIDE_LIVE_STATUS.COMPLETED] },
  };

  if (excludeRideId) {
    query._id = { $ne: excludeRideId };
  }

  const ridesQuery = Ride.find(query)
    .select('_id scheduledAt estimatedDurationMinutes status liveStatus')
    .sort({ scheduledAt: 1 })
    .lean();

  if (session) {
    ridesQuery.session(session);
  }

  const rides = await ridesQuery;

  return rides.find((candidateRide) =>
    doRideCommitmentWindowsOverlap(
      targetWindow,
      getScheduledRideCommitmentWindow(candidateRide),
    )) || null;
};

export const getDriverIdsBlockedByUpcomingScheduledRides = async (
  driverIds = [],
  { referenceTime = new Date(), lockWindowMs = DRIVER_SCHEDULE_LOCK_WINDOW_MS, session = null } = {},
) => {
  const normalizedDriverIds = [...new Set((Array.isArray(driverIds) ? driverIds : [driverIds])
    .map((id) => String(id || '').trim())
    .filter(Boolean))];

  if (normalizedDriverIds.length === 0) {
    return new Set();
  }

  const windowStart = new Date(referenceTime);
  const windowEnd = new Date(windowStart.getTime() + Math.max(0, Number(lockWindowMs) || 0));
  const query = {
    driverId: { $in: normalizedDriverIds },
    scheduledAt: {
      $ne: null,
      $gte: windowStart,
      $lte: windowEnd,
    },
    status: { $in: [RIDE_STATUS.ACCEPTED, RIDE_STATUS.ONGOING] },
    liveStatus: { $nin: [RIDE_LIVE_STATUS.CANCELLED, RIDE_LIVE_STATUS.COMPLETED] },
  };

  const ridesQuery = Ride.find(query).select('driverId').lean();
  if (session) {
    ridesQuery.session(session);
  }

  const rides = await ridesQuery;
  return new Set(
    rides
      .map((ride) => String(ride?.driverId || '').trim())
      .filter(Boolean),
  );
};

const normalizeVehicleTypeIds = (vehicleTypeIds = [], vehicleTypeId = null) => {
  const values = Array.isArray(vehicleTypeIds) ? vehicleTypeIds : [vehicleTypeIds];

  if (vehicleTypeId) {
    values.push(vehicleTypeId);
  }

  return [...new Set(values.map((value) => String(value || '').trim()).filter(Boolean))];
};

const normalizeVehicleKey = (value = '') => String(value || '').trim().toLowerCase();

const normalizeVehicleKeys = (vehicles = []) => {
  const keys = vehicles.flatMap((vehicle) => [
    vehicle?.name,
    vehicle?.vehicle_type,
    vehicle?.icon_types,
    String(vehicle?.name || '').replace(/\s+/g, '_'),
    String(vehicle?.icon_types || '').replace(/\s+/g, '_'),
  ]);

  return [...new Set(keys.map(normalizeVehicleKey).filter(Boolean))];
};

const normalizeBidStepAmount = (value) => {
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 ? Math.round(amount) : DEFAULT_BID_STEP_AMOUNT;
};

const clampPercentage = (value, fallback = 0) => {
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) {
    return fallback;
  }

  return Math.max(0, Math.min(100, numericValue));
};

const toPositiveNumber = (value, fallback) => {
  const numericValue = Number(value);
  return Number.isFinite(numericValue) && numericValue > 0 ? numericValue : fallback;
};

const alignBidAmountToStep = ({ baseFare, amount, bidStepAmount, direction = 'up' }) => {
  const safeBaseFare = Math.max(0, Math.round(Number(baseFare || 0)));
  const safeStep = normalizeBidStepAmount(bidStepAmount);
  const safeAmount = Math.max(0, Math.round(Number(amount || 0)));
  const delta = safeAmount - safeBaseFare;

  if (delta === 0) {
    return safeBaseFare;
  }

  const absoluteDelta = Math.abs(delta);
  const rawSteps = absoluteDelta / safeStep;
  const normalizedSteps = direction === 'down'
    ? Math.floor(rawSteps)
    : direction === 'nearest'
      ? Math.round(rawSteps)
      : Math.ceil(rawSteps);

  const signedDelta = Math.sign(delta) * Math.max(0, normalizedSteps) * safeStep;
  return Math.max(0, safeBaseFare + signedDelta);
};

const resolveBidRideRange = ({ baseFare, bidStepAmount, settings = {} }) => {
  const safeBaseFare = Math.max(0, Math.round(Number(baseFare || 0)));
  const safeStep = normalizeBidStepAmount(bidStepAmount);
  const driverLowPercentage = clampPercentage(settings?.bidding_low_percentage, 10);
  const driverHighPercentage = clampPercentage(settings?.bidding_high_percentage, 20);
  const userLowPercentage = clampPercentage(settings?.user_bidding_low_percentage, 10);
  const userHighPercentage = clampPercentage(settings?.user_bidding_high_percentage, 20);

  const normalizedUserLowPercentage = Math.min(userLowPercentage, userHighPercentage);
  const normalizedUserHighPercentage = Math.max(userLowPercentage, userHighPercentage);
  const normalizedDriverLowPercentage = Math.min(driverLowPercentage, driverHighPercentage);
  const normalizedDriverHighPercentage = Math.max(driverLowPercentage, driverHighPercentage);

  const driverBidFloorFare = alignBidAmountToStep({
    baseFare: safeBaseFare,
    amount: safeBaseFare * (1 - (normalizedDriverLowPercentage / 100)),
    bidStepAmount: safeStep,
    direction: 'down',
  });
  const driverBidCeilingFare = alignBidAmountToStep({
    baseFare: safeBaseFare,
    amount: safeBaseFare * (1 + (normalizedDriverHighPercentage / 100)),
    bidStepAmount: safeStep,
    direction: 'up',
  });
  const userBidFloorFare = alignBidAmountToStep({
    baseFare: safeBaseFare,
    amount: safeBaseFare * (1 + (normalizedUserLowPercentage / 100)),
    bidStepAmount: safeStep,
    direction: 'up',
  });
  const userBidCeilingFare = alignBidAmountToStep({
    baseFare: safeBaseFare,
    amount: safeBaseFare * (1 + (normalizedUserHighPercentage / 100)),
    bidStepAmount: safeStep,
    direction: 'up',
  });

  return {
    safeBaseFare,
    safeStep,
    driverBidFloorFare: Math.min(driverBidFloorFare, safeBaseFare),
    driverBidCeilingFare: Math.max(driverBidCeilingFare, safeBaseFare),
    userBidFloorFare: Math.max(userBidFloorFare, safeBaseFare),
    userBidCeilingFare: Math.max(userBidCeilingFare, safeBaseFare),
  };
};

const clampBidAmountWithinRange = ({ amount, minFare, maxFare, baseFare, bidStepAmount }) => {
  const safeBaseFare = Math.max(0, Math.round(Number(baseFare || 0)));
  const safeMinFare = Math.max(0, Math.round(Number(minFare ?? safeBaseFare)));
  const safeMaxFare = Math.max(safeMinFare, Math.round(Number(maxFare ?? safeMinFare)));
  const safeRequestedFare = Number.isFinite(Number(amount))
    ? Math.round(Number(amount))
    : safeMinFare;
  const clampedFare = Math.min(safeMaxFare, Math.max(safeMinFare, safeRequestedFare));

  return alignBidAmountToStep({
    baseFare: safeBaseFare,
    amount: clampedFare,
    bidStepAmount,
    direction: 'nearest',
  });
};

const normalizeRideBidAmount = ({ ride, bidFare }) => {
  const safeBidFare = Math.round(Number(bidFare || 0));
  const baseFare = Math.max(0, Math.round(Number(ride?.baseFare || ride?.fare || 0)));
  const bidStepAmount = normalizeBidStepAmount(ride?.bidStepAmount);
  const bidFloorFare = Math.max(0, Math.round(Number(ride?.bidFloorFare ?? baseFare)));
  const userMaxBidFare = Math.max(bidFloorFare, Math.round(Number(ride?.userMaxBidFare || baseFare)));

  if (!Number.isFinite(safeBidFare) || safeBidFare < bidFloorFare) {
    throw new ApiError(400, 'Bid fare is below the minimum allowed floor');
  }

  if (safeBidFare > userMaxBidFare) {
    throw new ApiError(400, 'Bid fare exceeds rider ceiling');
  }

  const delta = safeBidFare - baseFare;
  if (Math.abs(delta) % bidStepAmount !== 0) {
    throw new ApiError(400, `Bid fare must increase in Rs ${bidStepAmount} steps`);
  }

  return {
    bidFare: safeBidFare,
    incrementAmount: delta,
  };
};

const serializeRideBid = (bid) => ({
  id: String(bid._id),
  rideId: String(bid.rideId?._id || bid.rideId),
  driverId: String(bid.driverId?._id || bid.driverId),
  bidFare: Number(bid.bidFare || 0),
  incrementAmount: Number(bid.incrementAmount || 0),
  kind: String(bid.kind || 'bid'),
  status: String(bid.status || 'pending'),
  createdAt: bid.createdAt || null,
  updatedAt: bid.updatedAt || null,
  driver: bid.driverId && typeof bid.driverId === 'object'
    ? {
        id: String(bid.driverId._id),
        name: bid.driverId.name || '',
        phone: bid.driverId.phone || '',
        profileImage: bid.driverId.profileImage || '',
        vehicleType: bid.driverId.vehicleType || '',
        vehicleNumber: bid.driverId.vehicleNumber || '',
        vehicleColor: bid.driverId.vehicleColor || '',
        vehicleMake: bid.driverId.vehicleMake || '',
        vehicleModel: bid.driverId.vehicleModel || '',
        rating: bid.driverId.rating || '',
      }
    : null,
});

export const normalizeAllowedRidePaymentMethods = (paymentTypes = []) => {
  const rawItems = Array.isArray(paymentTypes)
    ? paymentTypes
    : typeof paymentTypes === 'string'
      ? paymentTypes.split(',')
      : [];

  const normalized = rawItems
    .map((item) => String(item || '').trim().toLowerCase())
    .filter(Boolean)
    .map((item) => (item === 'cash' ? 'cash' : item === 'online' || item === 'wallet' ? 'online' : null))
    .filter(Boolean);

  const unique = [...new Set(normalized)];
  return unique.length ? unique : ['cash', 'online'];
};

const SET_PRICE_CACHE_TTL_MS = 30_000;

export const resolveSetPriceForRide = async ({ zoneId = null, serviceLocationId = null, transportType = 'taxi', vehicleTypeId = null, excludePackages = false }) => {
  if (!vehicleTypeId) {
    return null;
  }

  const normalizedTransportType = String(transportType || 'taxi').trim().toLowerCase() || 'taxi';
  const filters = [
    ...(zoneId
      ? [
          {
            vehicle_type: vehicleTypeId,
            active: 1,
            status: 'active',
            zone_id: zoneId,
            transport_type: normalizedTransportType,
          },
          {
            vehicle_type: vehicleTypeId,
            active: 1,
            status: 'active',
            zone_id: zoneId,
            transport_type: 'both',
          },
        ]
      : []),
    ...(serviceLocationId
      ? [
          {
            vehicle_type: vehicleTypeId,
            active: 1,
            status: 'active',
            service_location_id: serviceLocationId,
            transport_type: normalizedTransportType,
          },
          {
            vehicle_type: vehicleTypeId,
            active: 1,
            status: 'active',
            service_location_id: serviceLocationId,
            transport_type: 'both',
          },
        ]
      : []),
    {
      vehicle_type: vehicleTypeId,
      active: 1,
      status: 'active',
      transport_type: normalizedTransportType,
    },
    {
      vehicle_type: vehicleTypeId,
      active: 1,
      status: 'active',
      transport_type: 'both',
    },
  ];

  // A city ride is priced from a ride tariff, never from an outstation/rental package row of the same vehicle.
  if (excludePackages) {
    filters.forEach((filter) => { filter.pricing_scope = { $ne: 'package' }; });
  }

  const cacheKey = [
    'cache:set_price',
    excludePackages ? 'ride' : 'any',
    String(zoneId || 'none'),
    String(serviceLocationId || 'none'),
    normalizedTransportType,
    String(vehicleTypeId),
  ].join(':');

  return getOrLoadCachedValue(
    cacheKey,
    {
      ttlMs: SET_PRICE_CACHE_TTL_MS,
      load: async () => {
        for (const filter of filters) {
          const match = await SetPrice.findOne(filter).sort({ updatedAt: -1, createdAt: -1 }).lean();
          if (match) {
            return match;
          }
        }

        return null;
      },
    },
  );
};

export const getAllowedRidePaymentMethodsForPricing = async ({ zoneId = null, serviceLocationId = null, transportType = 'taxi', vehicleTypeId = null, excludePackages = false }) => {
  const pricingRule = await resolveSetPriceForRide({ zoneId, serviceLocationId, transportType, vehicleTypeId, excludePackages });

  return {
    pricingRule,
    allowedPaymentMethods: normalizeAllowedRidePaymentMethods(pricingRule?.payment_type),
  };
};

const normalizeRideTransportType = (value = 'taxi') => {
  const normalized = String(value || 'taxi').trim().toLowerCase() || 'taxi';

  if (normalized === 'both' || normalized === 'all') {
    return 'taxi';
  }

  return normalized;
};

/// Why this driver was refused, in words a driver can act on.
///
/// The five conditions on the accept filter all produced the same sentence,
/// which meant a driver seeing it - and whoever they called about it - could
/// not tell "you are offline" from "this ride is not for your vehicle". Read
/// only when a refusal has already happened, so it costs nothing in the normal
/// path.
const explainWhyDriverCannotAccept = async ({ driverId, ride }) => {
  const driver = await Driver.findById(driverId)
    .select('isOnline isOnRide wallet.isBlocked owner_id vehicleTypeId vehicleTypeIds')
    .lean();

  if (!driver) {
    return 'Driver account not found';
  }

  if (!driver.isOnline) {
    return 'You are offline. Go online to accept rides';
  }

  if (driver.isOnRide) {
    return 'You are already on a ride. Finish it before accepting another';
  }

  if (driver.wallet?.isBlocked && !driver.owner_id) {
    return 'Your wallet is blocked. Clear the balance to accept rides';
  }

  const wanted = normalizeVehicleTypeIds(ride.dispatchVehicleTypeIds || [], ride.vehicleTypeId)
    .map(String);
  const mine = [driver.vehicleTypeId, ...(driver.vehicleTypeIds || [])]
    .filter(Boolean)
    .map(String);
  if (wanted.length && !mine.some((id) => wanted.includes(id))) {
    return 'This ride is for a different vehicle type than yours';
  }

  return 'Driver is unavailable to accept this ride';
};

const buildDriverVehicleAcceptFilter = async (ride) => {
  const vehicleTypeIds = normalizeVehicleTypeIds(ride.dispatchVehicleTypeIds || [], ride.vehicleTypeId);

  if (vehicleTypeIds.length === 0) {
    const fallbackKeys = [
      ride?.vehicleIconType,
      ride?.vehicleType,
      String(ride?.vehicleIconType || '').replace(/\s+/g, '_'),
      String(ride?.vehicleType || '').replace(/\s+/g, '_'),
    ]
      .map(normalizeVehicleKey)
      .filter(Boolean);
    const clauses = [
      ...([...(new Set(fallbackKeys))].length
        ? [
            { vehicleType: { $in: [...(new Set(fallbackKeys))] } },
            { vehicleIconType: { $in: [...(new Set(fallbackKeys))] } },
          ]
        : []),
    ];

    return clauses.length > 1 ? { $or: clauses } : clauses[0] || {};
  }

  // Both fields, because dispatch matches on both. A driver who enrolled in
  // more than one category at onboarding keeps the extras in vehicleTypeIds
  // and only the first in vehicleTypeId - so checking the singular alone
  // offered them rides they were then told they could not accept.
  return {
    $or: [
      { vehicleTypeId: { $in: vehicleTypeIds } },
      { vehicleTypeIds: { $in: vehicleTypeIds } },
    ],
  };
};

/// Waiting charge for a parcel, applied once when the trip completes.
///
/// `arrivedAt` is stamped when the driver reaches the pickup and `startedAt`
/// when the parcel is collected, so the gap between them is the time the driver
/// spent waiting for the sender. The free window and per-minute rate come from
/// the delivery tariff the fare was priced on, locked onto the ride at booking
/// so they follow the pickup zone just as the fare does.
///
/// Only whole elapsed minutes are charged, so a part-minute is never rounded up
/// against the customer. The cap is a safety net: if a driver marks the pickup
/// and forgets to start the trip, this bounds the damage rather than billing
/// them for the rest of the day.
const PARCEL_WAITING_CHARGE_CAP_MINUTES = 60;

const applyParcelWaitingCharge = async (ride) => {
  if (!ride || (ride.serviceType || 'ride') !== 'parcel') return;
  if (!ride.arrivedAt || !ride.startedAt) return;
  if (Number(ride.waitingCharge) > 0) return; // already applied

  const elapsedMs = new Date(ride.startedAt).getTime() - new Date(ride.arrivedAt).getTime();
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return;

  let perMinute;
  let freeMinutes;

  if (ride.pricingSnapshot?.delivery_tariff_source) {
    perMinute = Math.max(0, Number(ride.pricingSnapshot.waiting_charge) || 0);
    freeMinutes = Math.max(0, Number(ride.pricingSnapshot.free_waiting_before) || 0);
  } else {
    // Booked before the terms were locked onto the ride: read the vehicle, as
    // this always did.
    const vehicle = ride.vehicleTypeId
      ? await Vehicle.findById(ride.vehicleTypeId).select('delivery_distance_pricing').lean()
      : null;
    const pricing = vehicle?.delivery_distance_pricing || {};
    perMinute = Math.max(0, Number(pricing.time_price) || 0);
    freeMinutes = Math.max(0, Number(pricing.free_time) || 0);
  }

  if (perMinute <= 0) return;
  const waitedMinutes = Math.floor(elapsedMs / 60000);
  const chargeableMinutes = Math.min(
    Math.max(0, waitedMinutes - freeMinutes),
    PARCEL_WAITING_CHARGE_CAP_MINUTES,
  );
  if (chargeableMinutes <= 0) return;

  const charge = Math.round(chargeableMinutes * perMinute * 100) / 100;

  ride.waitingMinutes = chargeableMinutes;
  ride.waitingCharge = charge;
  // Added before the ride is saved, because the wallet settlement that follows
  // completion reads ride.fare.
  ride.fare = Math.round((Number(ride.fare || 0) + charge) * 100) / 100;
};

/// Waiting charge for a city/airport ride, applied once when the trip completes: the time the driver waited at the
/// pickup (arrivedAt -> startedAt) beyond the tariff's free minutes, at its per-minute rate. The terms were locked
/// onto the ride at booking. Not charged on a subscription-covered ride (the plan covers the fare).
const applyCityWaitingCharge = async (ride) => {
  if (!ride || (ride.serviceType || 'ride') !== 'ride') return;
  if (ride.subscriptionUsage?.covered || !ride.arrivedAt || !ride.startedAt) return;
  if (Number(ride.waitingCharge) > 0) return;
  const perMinute = Math.max(0, Number(ride.pricingSnapshot?.waiting_charge) || 0);
  const freeMinutes = Math.max(0, Number(ride.pricingSnapshot?.free_waiting_before) || 0);
  const elapsedMs = new Date(ride.startedAt).getTime() - new Date(ride.arrivedAt).getTime();
  if (perMinute <= 0 || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return;
  const chargeableMinutes = Math.min(Math.max(0, Math.floor(elapsedMs / 60000) - freeMinutes), 60);
  if (chargeableMinutes <= 0) return;
  const charge = Math.round(chargeableMinutes * perMinute * 100) / 100;
  ride.waitingMinutes = chargeableMinutes;
  ride.waitingCharge = charge;
  ride.fare = Math.round((Number(ride.fare || 0) + charge) * 100) / 100;
};

const syncDeliveryWithRide = async (ride) => {
  if (!ride || (ride.serviceType || 'ride') !== 'parcel') {
    return null;
  }

  const payload = {
    rideId: ride._id,
    userId: ride.userId,
    driverId: ride.driverId || null,
    vehicleTypeId: ride.vehicleTypeId || null,
    vehicleIconType: ride.vehicleIconType || '',
    vehicleIconUrl: ride.vehicleIconUrl || '',
    status: ride.status,
    liveStatus: ride.liveStatus,
    pickupLocation: ride.pickupLocation,
    pickupAddress: normalizeAddress(ride.pickupAddress),
    dropLocation: ride.dropLocation,
    dropAddress: normalizeAddress(ride.dropAddress),
    fare: ride.fare,
    waitingMinutes: ride.waitingMinutes || 0,
    waitingCharge: ride.waitingCharge || 0,
    paymentMethod: ride.paymentMethod,
    parcel: {
      ...normalizeParcelPayload(ride.parcel),
      pickupProof: normalizeParcelProof(ride.parcel?.pickupProof),
      deliveryProof: normalizeParcelProof(ride.parcel?.deliveryProof),
    },
    acceptedAt: ride.acceptedAt || null,
    startedAt: ride.startedAt || null,
    completedAt: ride.completedAt || null,
  };

  if (ride.deliveryId) {
    return Delivery.findByIdAndUpdate(ride.deliveryId, payload, { returnDocument: 'after' });
  }

  const delivery = await Delivery.create(payload);
  ride.deliveryId = delivery._id;
  await ride.save();
  return delivery;
};

/// Zone and service location a pickup sits in, or nulls outside every zone.
/// Imported lazily: matchingService already imports this module.
export const resolveZoneForPickup = async (pickupCoords) => {
  try {
    const { findZoneByPickup } = await import('./matchingService.js');
    const zone = await findZoneByPickup(pickupCoords);
    const serviceLocationId = zone?.service_location_id?._id || zone?.service_location_id;
    return {
      zoneId: zone?._id ? String(zone._id) : null,
      serviceLocationId: serviceLocationId ? String(serviceLocationId) : null,
    };
  } catch {
    return { zoneId: null, serviceLocationId: null };
  }
};

/// Service location of the zone a pickup sits in, or null outside every zone.
export const resolveServiceLocationIdForPickup = async (pickupCoords) =>
  (await resolveZoneForPickup(pickupCoords)).serviceLocationId;

/** The tolls on an outstation ride, in the shape the apps read. */
export const serializeTollCharges = (tolls) =>
  tolls && Number(tolls.total) > 0
    ? {
        total: Number(tolls.total),
        roundTrip: Boolean(tolls.roundTrip),
        items: (tolls.items || []).map((item) => ({
          name: item.name || '',
          highway: item.highway || '',
          oneWay: Number(item.oneWay || 0),
          returnTrip: Number(item.returnTrip || 0),
          amount: Number(item.amount || 0),
        })),
      }
    : null;

/// Tolls for an outstation ride, or null (not outstation, no route, no tolls).
const resolveRideTolls = async ({ serviceType, pickupCoords, dropCoords, vehicleTypeId, intercity }) => {
  if (normalizeServiceType(serviceType) !== 'intercity' || !vehicleTypeId) return null;
  try {
    const roundTrip = isRoundTripValue(intercity?.tripType);
    const { byVehicle } = await estimateTolls({
      origin: pickupCoords,
      destination: dropCoords,
      vehicleTypeIds: [String(vehicleTypeId)],
      roundTrip,
    });
    const tolls = byVehicle[String(vehicleTypeId)];
    if (!tolls || !(tolls.total > 0)) return null;
    return {
      total: tolls.total,
      roundTrip,
      items: tolls.items
        .filter((item) => item.amount > 0)
        .map((item) => ({
          plazaId: item.plaza_id,
          name: item.name,
          highway: item.highway,
          oneWay: item.one_way,
          returnTrip: item.return_trip,
          amount: item.amount,
        })),
    };
  } catch (error) {
    // Tolls must never stop a booking; the trip is quoted without them.
    console.error('[tolls] not resolved for ride', error?.message);
    return null;
  }
};

/// The fare an outstation booking is really made at: the app's fare with its own toll taken out and the server's
/// route tolls put in. The advance is a share of this, so the quote and the booking must use the same number.
export const resolveOutstationBookingFare = async ({ pickupCoords, dropCoords, vehicleTypeId, intercity, fare, tollAmount }) => {
  // A multi-day trip is priced by the server from the package row, so the app's fare (and toll) are not used.
  const dayQuote = await resolveOutstationDayQuote({ packageId: intercity?.packageId, vehicleTypeId, intercity });
  const quoted = dayQuote ? dayQuote.fare : Number(fare);
  const tolls = await resolveRideTolls({ serviceType: 'intercity', pickupCoords, dropCoords, vehicleTypeId, intercity });
  const appToll = dayQuote ? 0 : Math.max(0, Number(tollAmount) || 0);
  return tolls ? Math.round((Math.max(0, quoted - appToll) + tolls.total) * 100) / 100 : quoted;
};

// An outstation booking with an advance: the paid advance is claimed first (atomically) and attached to the ride,
// and given back if the booking cannot be created.
export const createRideRecord = async (params) => {
  const advanceState = { claim: null };
  try {
    const created = await createRideRecordCore({ ...params, __advanceState: advanceState });
    if (advanceState.claim) await linkAdvanceToRide(advanceState.claim._id, created._id);
    return created;
  } catch (error) {
    if (advanceState.claim) await releaseAdvance(advanceState.claim._id).catch(() => null);
    throw error;
  }
};

const createRideRecordCore = async ({
  userId,
  pickupCoords,
  dropCoords,
  pickupAddress,
  dropAddress,
  fare,
  estimatedDistanceMeters,
  estimatedDurationMinutes,
  vehicleTypeId,
  vehicleTypeIds,
  vehicleIconType,
  vehicleIconUrl,
  paymentMethod,
  serviceType,
  parcel,
  intercity,
  rental,
  promo_code,
  zone_id,
  service_location_id,
  transport_type,
  scheduledAt,
  bookingMode,
  userMaxBidFare,
  bidStepAmount,
  platformFee,
  surgeMultiplier,
  tollAmount,
  advanceId,
  __advanceState,
}) => {
  const user = await User.findById(userId);

  if (!user) {
    throw new ApiError(404, 'User not found');
  }

  await clearUserActiveRideIfPresent(user);

  const riderOtp = await resolveRiderOtp(user);

  // An hourly rental is priced from the admin's package, never from the app:
  // the package and vehicle are all the app chooses.
  const rentalQuote = normalizeServiceType(serviceType) === 'hourly_rental'
    ? await resolveHourlyRentalQuote({
        packagePriceId: rental?.packagePriceId,
        vehicleTypeId: vehicleTypeId || (Array.isArray(vehicleTypeIds) ? vehicleTypeIds[0] : null),
      })
    : null;

  // A multi-day outstation round trip is priced from the package row too: days x the admin's prices.
  const dayQuote = normalizeServiceType(serviceType) === 'intercity'
    ? await resolveOutstationDayQuote({
        packageId: intercity?.packageId,
        vehicleTypeId: vehicleTypeId || (Array.isArray(vehicleTypeIds) ? vehicleTypeIds[0] : null),
        intercity,
      })
    : null;
  const quotedFare = rentalQuote ? rentalQuote.packagePrice : dayQuote ? dayQuote.fare : Number(fare);
  // A rental's estimate is its package allowance, not a pickup-to-drop route.
  const safeEstimatedDistanceMeters = rentalQuote
    ? rentalQuote.includedKm * 1000
    : Math.max(0, Number(estimatedDistanceMeters || 0));
  const safeEstimatedDurationMinutes = rentalQuote
    ? rentalQuote.includedMinutes
    : Math.max(0, Number(estimatedDurationMinutes || 0));

  if (!Number.isFinite(quotedFare) || quotedFare < 0) {
    throw new ApiError(400, 'fare must be a positive number or zero');
  }

  const dispatchVehicleTypeIds = normalizeVehicleTypeIds(vehicleTypeIds, vehicleTypeId);

  if (dispatchVehicleTypeIds.some((id) => !mongoose.Types.ObjectId.isValid(id))) {
    throw new ApiError(400, 'vehicleTypeId is invalid');
  }

  const primaryVehicleTypeId = dispatchVehicleTypeIds[0] || null;

  // Outstation tolls are worked out here from the route, whatever the app
  // sent: the app's own toll (`tollAmount`) is taken out of its fare and the
  // server's put in. An app that knows nothing of tolls therefore still books
  // them, so the driver is never short, and a stale quote is corrected.
  const rideTollCharges = await resolveRideTolls({
    serviceType,
    pickupCoords,
    dropCoords,
    vehicleTypeId: primaryVehicleTypeId,
    intercity,
  });
  const appToll = dayQuote ? 0 : Math.max(0, Number(tollAmount) || 0);
  const safeFare = rideTollCharges
    ? Math.round((Math.max(0, quotedFare - appToll) + rideTollCharges.total) * 100) / 100
    : quotedFare;
  const primaryVehicle = primaryVehicleTypeId
    ? await Vehicle.findById(primaryVehicleTypeId).select('name icon_types category vehicle_type transport_type delivery_category icon map_icon image dispatch_type admin_commission_type_from_driver admin_commission_from_driver admin_commission_type_for_owner admin_commission_for_owner').lean()
    : null;
  if (normalizeServiceType(serviceType) === 'intercity' && isNonCabOutstationVehicle(primaryVehicle)) {
    throw new ApiError(400, 'Outstation rides are only available for cabs');
  }
  const resolvedVehicleIconUrl = String(
    vehicleIconUrl || primaryVehicle?.image || primaryVehicle?.map_icon || primaryVehicle?.icon || '',
  ).trim();
  // Neither app sends this, so taking it only from the request left it empty on
  // every ride and both maps fell through to the default car marker. The
  // catalog already records the family ('bike' for a scooty, 'auto', ...).
  const resolvedVehicleIconType = String(
    vehicleIconType ||
    primaryVehicle?.icon_types ||
    primaryVehicle?.category ||
    primaryVehicle?.vehicle_type ||
    '',
  ).trim();
  const normalizedTransportType = normalizeRideTransportType(transport_type);
  // The rider app sends neither id, so every ride was stored without a zone
  // or city and priced its commission and waiting charge from a fallback
  // tariff row instead of the pickup zone's. Taken from the pickup when absent.
  const pickupZone =
    (zone_id && mongoose.Types.ObjectId.isValid(zone_id)) &&
    (service_location_id && mongoose.Types.ObjectId.isValid(service_location_id))
      ? null
      : await resolveZoneForPickup(pickupCoords);
  const zoneIdInput =
    zone_id && mongoose.Types.ObjectId.isValid(zone_id) ? zone_id : pickupZone?.zoneId;
  const serviceLocationIdInput =
    service_location_id && mongoose.Types.ObjectId.isValid(service_location_id)
      ? service_location_id
      : pickupZone?.serviceLocationId;
  const resolvedZoneId = zoneIdInput ? new mongoose.Types.ObjectId(zoneIdInput) : null;
  const resolvedServiceLocationId = serviceLocationIdInput
    ? new mongoose.Types.ObjectId(serviceLocationIdInput)
    : null;
  const { pricingRule, allowedPaymentMethods } = await getAllowedRidePaymentMethodsForPricing({
    zoneId: resolvedZoneId,
    serviceLocationId: resolvedServiceLocationId,
    transportType: normalizedTransportType,
    vehicleTypeId: primaryVehicleTypeId,
    excludePackages: normalizeServiceType(serviceType) === 'ride',
  });
  const normalizedPaymentMethod = normalizeRidePaymentMethod(paymentMethod);
  const resolvedRequestedPaymentMethod = allowedPaymentMethods.includes(normalizedPaymentMethod)
    ? normalizedPaymentMethod
    : (allowedPaymentMethods[0] || 'cash');
  const requestedBookingMode = String(bookingMode || '').trim().toLowerCase();
  const normalizedServiceType = normalizeServiceType(serviceType);
  // Outstation: the advance the admin set on this price row has to be paid online before the booking exists.
  let advanceClaim = null;
  if (normalizedServiceType === 'intercity') {
    const requiredAdvance = await quoteAdvance({
      packageId: intercity?.packageId, vehicleTypeId: primaryVehicleTypeId, toCity: intercity?.toCity,
      serviceLocationId: resolvedServiceLocationId, fare: safeFare,
    });
    if (requiredAdvance.required) {
      advanceClaim = await claimAdvance({ advanceId, userId, vehicleTypeId: primaryVehicleTypeId, required: requiredAdvance });
      if (__advanceState) __advanceState.claim = advanceClaim;
    }
  }
  const rideAdvanceFields = advanceClaim
    ? { advance: { advanceId: advanceClaim._id, amount: advanceClaim.amount, paidAt: advanceClaim.paidAt, paymentId: advanceClaim.razorpayPaymentId, status: 'applied' } }
    : {};
  const bidRideSettings = await getBidRideSettings();
  // Bidding wait window: 0 = instant (no cool-off between rider fare raises).
  // toPositiveNumber would reject a configured 0 and fall back, so read it as a
  // non-negative number and default to 0 (instant).
  const rawFareIncreaseWait = Number(bidRideSettings.user_fare_increase_wait_minutes);
  const fareIncreaseWaitMinutes =
    Number.isFinite(rawFareIncreaseWait) && rawFareIncreaseWait >= 0 ? rawFareIncreaseWait : 0;
  // Whether this booking may be negotiated is the admin's call, not the app's.
  // The policy weighs the master switch, the services bidding is switched on
  // for, whether this vehicle is marked biddable, and the distance cap - which
  // had been sitting in the settings unread. A request the policy turns down
  // is booked at the quoted fare rather than refused, so an app that has not
  // caught up with the setting still books.
  const biddingPolicy = await resolveBiddingPolicy({
    vehicle: primaryVehicle,
    serviceType: normalizedServiceType,
    distanceMeters: safeEstimatedDistanceMeters,
    bidSettings: bidRideSettings,
  });
  // Rapido's behaviour, and what the client asked for: a rider who is waiting
  // and getting nobody should be offered the chance to add to their fare,
  // whether or not they thought about bidding when they booked. Applies only
  // to the raise-your-own-fare mode - an outstation ride hands pricing to the
  // drivers, which is a different thing to opt into, so that still needs the
  // rider to ask for it.
  const offerFareRaiseWithoutOptIn =
    biddingPolicy.allowed &&
    biddingPolicy.mode === 'user_increment_only' &&
    String(bidRideSettings.user_increment_always ?? '1').trim() === '1';
  // A rental's price is the package's, so it is never negotiated.
  const pricingNegotiationMode = !rentalQuote && biddingPolicy.allowed
    && (requestedBookingMode === 'bidding' || offerFareRaiseWithoutOptIn)
    ? biddingPolicy.mode
    : 'none';
  // A rider who never asked for bidding must still be charged what they were
  // quoted. Opting in starts them at the bid floor, which the admin may have
  // set above the fare; this path starts at the fare itself and only moves if
  // the rider chooses to raise it.
  const startsAtQuotedFare = pricingNegotiationMode === 'user_increment_only'
    && requestedBookingMode !== 'bidding';
  const effectiveBookingMode = pricingNegotiationMode === 'driver_bid' ? 'bidding' : 'normal';
  // One step amount now, the rider's, because the rider is the only one who
  // ever moves the fare. The separate driver step only applied to driver bids.
  const configuredBidStepAmount = pricingNegotiationMode !== 'none'
    ? normalizeBidStepAmount(bidRideSettings.user_bidding_amount_increase_or_decrease)
    : normalizeBidStepAmount(bidStepAmount);
  const effectiveBidStepAmount = configuredBidStepAmount || normalizeBidStepAmount(bidStepAmount);
  const bidRideRange = resolveBidRideRange({
    baseFare: safeFare,
    bidStepAmount: effectiveBidStepAmount,
    settings: bidRideSettings,
  });
  const effectiveUserMaxBidFare = pricingNegotiationMode === 'driver_bid'
    ? clampBidAmountWithinRange({
        amount: userMaxBidFare,
        minFare: bidRideRange.userBidFloorFare,
        maxFare: Math.min(bidRideRange.userBidCeilingFare, bidRideRange.driverBidCeilingFare),
        baseFare: safeFare,
        bidStepAmount: effectiveBidStepAmount,
      })
    : pricingNegotiationMode === 'user_increment_only'
      ? clampBidAmountWithinRange({
          amount: safeFare,
          minFare: startsAtQuotedFare ? safeFare : bidRideRange.userBidFloorFare,
          maxFare: Math.max(safeFare, bidRideRange.userBidCeilingFare),
          baseFare: safeFare,
          bidStepAmount: effectiveBidStepAmount,
        })
      : safeFare;
  // The floor has to be the fare the rider is actually starting at, not the
  // raw quote. A quote of 159.30 is charged as 159 - every bid figure is a
  // whole number of rupees - and a floor of 159.30 would sit fractionally
  // above the fare it is meant to be the floor of.
  const effectiveBidFloorFare = pricingNegotiationMode === 'driver_bid'
    ? bidRideRange.driverBidFloorFare
    : pricingNegotiationMode === 'user_increment_only'
      ? (startsAtQuotedFare ? effectiveUserMaxBidFare : bidRideRange.userBidFloorFare)
      : safeFare;
  const effectiveBidCeilingMaxFare = pricingNegotiationMode === 'driver_bid'
    ? Math.min(bidRideRange.userBidCeilingFare, bidRideRange.driverBidCeilingFare)
    : pricingNegotiationMode === 'user_increment_only'
      ? Math.max(safeFare, bidRideRange.userBidCeilingFare)
      : safeFare;
  // Whether drivers may answer this offer with their own, higher price: the admin's rule, locked at booking.
  // A rental's price is the package's, so it is never negotiated.
  const driverCounterSnapshot = !rentalQuote && biddingPolicy.allowed && biddingPolicy.driverCounter?.allowed
    ? { enabled: true, maxPercentage: biddingPolicy.driverCounter.maxPercentage, stepAmount: biddingPolicy.driverCounter.stepAmount }
    : { enabled: false, maxPercentage: 0, stepAmount: effectiveBidStepAmount };
  const effectiveStartingFare = pricingNegotiationMode === 'user_increment_only'
    ? effectiveUserMaxBidFare
    : safeFare;
  const nextFareIncreaseAt = pricingNegotiationMode === 'user_increment_only'
    ? new Date(Date.now() + fareIncreaseWaitMinutes * 60 * 1000)
    : null;
  const parcelCommissionFallback =
    normalizedServiceType === 'parcel'
      ? {
          admin_commission_type_from_driver: Number(primaryVehicle?.admin_commission_type_from_driver ?? 1),
          admin_commission_from_driver: Number(primaryVehicle?.admin_commission_from_driver ?? 0),
          admin_commission_type_for_owner: Number(primaryVehicle?.admin_commission_type_for_owner ?? 1),
          admin_commission_for_owner: Number(primaryVehicle?.admin_commission_for_owner ?? 0),
        }
      : null;
  // The per-ride fee the rider was charged on top of the trip, kept apart so
  // settlement pays it to admin rather than the driver. Taken from what the app
  // says it added and capped at what this tariff allows: a build that predates
  // the fee adds none and sends none, and a driver must never pay for a fee the
  // rider was not charged.
  const configuredPlatformFee = Number(pricingRule?.admin_commision_type ?? 1) === 1
    ? (safeFare * Math.max(0, Number(pricingRule?.admin_commision) || 0)) / 100
    : Math.max(0, Number(pricingRule?.admin_commision) || 0);
  const riderPlatformFee = Math.round(
    Math.min(Math.max(0, Number(platformFee) || 0), configuredPlatformFee) * 100,
  ) / 100;

  // An outstation ride settles on the commission the admin set on its package row. The city tariff lookup above is by
  // transport type 'intercity', which matches no city row, so without this every outstation ride paid 0 commission.
  const outstationPackageRow = normalizedServiceType === 'intercity' && intercity?.packageId && mongoose.Types.ObjectId.isValid(String(intercity.packageId))
    ? (await SetPrice.findOne({ _id: intercity.packageId, pricing_scope: 'package' }).select('package_vehicle_prices').lean())
      ?.package_vehicle_prices?.find((row) => String(row.vehicle_type) === String(primaryVehicleTypeId))
    : null;
  const outstationCommission = outstationPackageRow
    && (Number(outstationPackageRow.admin_commission_from_driver) > 0 || Number(outstationPackageRow.admin_commission_for_owner) > 0)
    ? {
        admin_commission_type_from_driver: Number(outstationPackageRow.admin_commission_type_from_driver ?? 1),
        admin_commission_from_driver: Number(outstationPackageRow.admin_commission_from_driver ?? 0),
        admin_commission_type_for_owner: Number(outstationPackageRow.admin_commission_type_for_owner ?? 1),
        admin_commission_for_owner: Number(outstationPackageRow.admin_commission_for_owner ?? 0),
      }
    : {};
  const pricingSnapshot = {
    setPriceId: pricingRule?._id || null,
    admin_commission_type_from_driver: Number(pricingRule?.admin_commission_type_from_driver ?? parcelCommissionFallback?.admin_commission_type_from_driver ?? 1),
    admin_commission_from_driver: Number(pricingRule?.admin_commission_from_driver ?? parcelCommissionFallback?.admin_commission_from_driver ?? 0),
    admin_commission_type_for_owner: Number(pricingRule?.admin_commission_type_for_owner ?? parcelCommissionFallback?.admin_commission_type_for_owner ?? 1),
    admin_commission_for_owner: Number(pricingRule?.admin_commission_for_owner ?? parcelCommissionFallback?.admin_commission_for_owner ?? 0),
    waiting_charge: Number(pricingRule?.waiting_charge ?? 0),
    free_waiting_before: Number(pricingRule?.free_waiting_before ?? 0),
    free_waiting_after: Number(pricingRule?.free_waiting_after ?? 0),
    allowed_payment_methods: allowedPaymentMethods,
    rider_platform_fee: riderPlatformFee,
    resolvedAt: pricingRule ? new Date() : null,
    // A rental settles on the commission set on its package row.
    ...(rentalQuote ? rentalQuote.commission : {}),
    ...outstationCommission,
  };

  // The surge this fare was quoted under, kept on the ride so the driver's
  // offer can say "1.2x surge ride" and reports can separate surge income. The
  // fare already includes it. Surge is set per vehicle type, so it is the
  // booked vehicle's surge at the pickup - read here rather than taken from
  // the app, whose older builds send one multiplier for every vehicle.
  // `surgeMultiplier` from the app is only used if the vehicle is still
  // surging, to keep the value the fare was quoted with.
  const pickupSurge = await getSurgeAt(pickupCoords?.[1], pickupCoords?.[0]).catch(() => null);
  const surgeProfiles = await getSurgeProfiles().catch(() => null);
  const vehicleSurge = surgeProfiles
    ? surgeForVehicle(pickupSurge, surgeProfiles, primaryVehicleTypeId).multiplier
    : 1;
  const quotedSurge = Number(surgeMultiplier);
  // Rentals are sold at the package price, which carries no surge.
  const rideSurgeMultiplier = vehicleSurge > 1 && !rentalQuote
    ? Math.min(
      ABSOLUTE_MAX_MULTIPLIER,
      Number.isFinite(quotedSurge) && quotedSurge > 1 ? Math.min(quotedSurge, vehicleSurge) : vehicleSurge,
    )
    : 1;
  const rideSurge = {
    multiplier: Math.round(rideSurgeMultiplier * 100) / 100,
    source: rideSurgeMultiplier > 1 ? 'automatic' : 'none',
    hex: pickupSurge?.hex || '',
  };

  // City, airport or outstation, worked out here rather than trusted from the
  // app, so reports and the driver can tell the trips apart.
  const tripClass = await classifyTrip({ pickup: pickupCoords, drop: dropCoords }).catch(() => null);
  const tripCategory = {
    category: tripClass?.category || 'city',
    airport_id: tripClass?.airport?.id || null,
    airport_name: tripClass?.airport?.name || '',
    airport_fee: Number(tripClass?.airport?.total_fee || 0),
  };

  const promoCode = typeof promo_code === 'string' ? promo_code.trim() : '';
  const normalizedScheduledAt = normalizeScheduledAt(scheduledAt);
  const applicableSubscription = primaryVehicleTypeId
    ? await resolveApplicableUserSubscription({
        userId,
        vehicleTypeId: primaryVehicleTypeId,
      })
    : null;
  const isSubscriptionCovered = Boolean(applicableSubscription?._id);
  const subscriptionBenefitType = String(applicableSubscription?.benefit_type || '').trim().toLowerCase() === 'unlimited'
    ? 'unlimited'
    : 'limited';
  const subscriptionRideLimit = Math.max(0, Number(applicableSubscription?.ride_limit || 0));
  const subscriptionRidesUsed = Math.max(0, Number(applicableSubscription?.rides_used || 0));
  const subscriptionRidesRemaining = subscriptionBenefitType === 'unlimited'
    ? null
    : Math.max(0, subscriptionRideLimit - subscriptionRidesUsed);
  const effectiveDriverPaymentCollection = isSubscriptionCovered
    ? {
        provider: 'subscription',
        providerId: String(applicableSubscription._id),
        providerOrderId: '',
        providerPaymentId: '',
        providerMode: 'subscription_wallet',
        source: 'user_subscription',
        status: 'paid',
        amount: safeFare,
        currency: 'INR',
        linkUrl: '',
        paidAt: new Date(),
        updatedAt: new Date(),
      }
    : undefined;
  const effectivePaymentMethod = isSubscriptionCovered ? 'online' : resolvedRequestedPaymentMethod;
  const effectiveSubscriptionUsage = isSubscriptionCovered
    ? {
        covered: true,
        subscriptionId: applicableSubscription._id,
        planId: applicableSubscription.planId || null,
        planName: applicableSubscription.name || '',
        vehicleTypeId: applicableSubscription.vehicle_type_id || primaryVehicleTypeId,
        benefitType: subscriptionBenefitType,
        fareCovered: safeFare,
        ridesUsedBefore: subscriptionRidesUsed,
        ridesRemainingBefore: subscriptionRidesRemaining,
      }
    : undefined;

  if (scheduledAt && !normalizedScheduledAt) {
    throw new ApiError(400, 'scheduledAt is invalid');
  }

  if (isSubscriptionCovered && promoCode) {
    throw new ApiError(400, 'Promo codes cannot be combined with subscription rides');
  }

  // Never fatal: `resolveRideRoute` swallows its own failures and returns null,
  // so a routing outage costs a polyline rather than the booking.
  const resolvedRoute = await resolveRideRoute({ pickupCoords, dropCoords });

  // Deliveries send neither figure, and a rider's estimate is only ever a
  // guess, so the routed values win where we have them.
  const routedDistanceMeters = rentalQuote
    ? safeEstimatedDistanceMeters
    : resolvedRoute?.distanceMeters > 0
    ? resolvedRoute.distanceMeters
    : safeEstimatedDistanceMeters;
  const routedDurationMinutes = rentalQuote
    ? safeEstimatedDurationMinutes
    : resolvedRoute?.durationMinutes > 0
    ? resolvedRoute.durationMinutes
    : safeEstimatedDurationMinutes;
  const routeDocument = resolvedRoute
    ? {
        polyline: resolvedRoute.polyline,
        distanceMeters: resolvedRoute.distanceMeters,
        durationMinutes: resolvedRoute.durationMinutes,
        provider: resolvedRoute.provider,
        fetchedAt: resolvedRoute.fetchedAt,
      }
    : undefined;

  // What the admin's tariff says this city ride costs, kept beside the fare the app sent. Never changes the fare.
  if (normalizedServiceType === 'ride' && pricingRule) {
    try {
      const quote = computeCityFare({
        rule: pricingRule,
        distanceMeters: routedDistanceMeters,
        durationMinutes: routedDurationMinutes,
        surgeMultiplier: rideSurge.multiplier,
        airportFee: tripCategory.airport_fee,
      });
      pricingSnapshot.serverQuote = { ...quote, computedAt: new Date(), fareMismatch: compareFareToQuote({ appFare: quotedFare, quote }) };
    } catch (error) {
      console.error('server fare quote failed', error?.message || error);
    }
  }

  const rentalSnapshot = rentalQuote
    ? {
        packagePriceId: rentalQuote.packagePriceId,
        packageTypeId: rentalQuote.packageTypeId,
        packageName: rentalQuote.packageName,
        packagePrice: rentalQuote.packagePrice,
        includedKm: rentalQuote.includedKm,
        includedMinutes: rentalQuote.includedMinutes,
        extraKmRate: rentalQuote.extraKmRate,
        extraMinuteRate: rentalQuote.extraMinuteRate,
      }
    : null;

  if (!promoCode) {
    const ride = await Ride.create({
      userId,
      vehicleTypeId: primaryVehicleTypeId,
      dispatchVehicleTypeIds,
      vehicleIconType: resolvedVehicleIconType,
      vehicleIconUrl: resolvedVehicleIconUrl,
      ...(routeDocument ? { route: routeDocument } : {}),
      serviceType: normalizedServiceType,
      pickupLocation: toPoint(pickupCoords, 'pickup'),
      pickupAddress: normalizeAddress(pickupAddress),
      dropLocation: toPoint(dropCoords, 'drop'),
      dropAddress: normalizeAddress(dropAddress),
      fare: effectiveStartingFare,
      baseFare: safeFare,
      bookingMode: effectiveBookingMode,
      pricingNegotiationMode,
      biddingStatus: pricingNegotiationMode === 'driver_bid' ? 'open' : 'none',
      bidStepAmount: effectiveBidStepAmount,
      bidFloorFare: effectiveBidFloorFare,
      userMaxBidFare: effectiveUserMaxBidFare,
      bidCeilingMaxFare: effectiveBidCeilingMaxFare,
      driverCounter: driverCounterSnapshot,
      ...rideAdvanceFields,
      fareIncreaseWaitMinutes: pricingNegotiationMode === 'user_increment_only' ? fareIncreaseWaitMinutes : 0,
      nextFareIncreaseAt,
      estimatedDistanceMeters: routedDistanceMeters,
      estimatedDurationMinutes: routedDurationMinutes,
      paymentMethod: effectivePaymentMethod,
      driverPaymentCollection: effectiveDriverPaymentCollection,
      subscriptionUsage: effectiveSubscriptionUsage,
      otp: riderOtp,
      service_location_id: resolvedServiceLocationId,
      zone_id: resolvedZoneId,
      transport_type: normalizedTransportType,
      pricingSnapshot,
      surge: rideSurge,
      ...(rideTollCharges ? { tollCharges: rideTollCharges } : {}),
      trip_category: tripCategory,
      parcel: normalizeParcelPayload(parcel),
      intercity: { ...normalizeIntercityPayload(intercity), days: dayQuote?.days || 1, extraDayPrice: dayQuote?.extraDayPrice || 0 },
      rental: rentalSnapshot,
      scheduledAt: normalizedScheduledAt,
      status: RIDE_STATUS.SEARCHING,
      liveStatus: RIDE_LIVE_STATUS.SEARCHING,
    });

    if (!isRideScheduledForFuture(ride)) {
      user.currentRideId = ride._id;
      await user.save();
    }
    await syncDeliveryWithRide(ride);

    return ride;
  }

  // The rider app never sends a service location, and the promo is scoped by
  // one, so every booking with a coupon was refused outright. Work it out from
  // the pickup when the request leaves it out. Resolved before the transaction
  // so the zone lookup does not hold it open.
  const promoServiceLocationId = resolvedServiceLocationId ? String(resolvedServiceLocationId) : null;

  let lastError = null;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const session = await mongoose.startSession();

    try {
      session.startTransaction();

      const ride = await Ride.create(
        [
          {
            userId,
            vehicleTypeId: primaryVehicleTypeId,
            dispatchVehicleTypeIds,
            vehicleIconType: resolvedVehicleIconType,
            vehicleIconUrl: resolvedVehicleIconUrl,
            ...(routeDocument ? { route: routeDocument } : {}),
            serviceType: normalizedServiceType,
            pickupLocation: toPoint(pickupCoords, 'pickup'),
            pickupAddress: normalizeAddress(pickupAddress),
            dropLocation: toPoint(dropCoords, 'drop'),
            dropAddress: normalizeAddress(dropAddress),
            fare: effectiveStartingFare,
            baseFare: safeFare,
            bookingMode: effectiveBookingMode,
            pricingNegotiationMode,
            biddingStatus: pricingNegotiationMode === 'driver_bid' ? 'open' : 'none',
            bidStepAmount: effectiveBidStepAmount,
            bidFloorFare: effectiveBidFloorFare,
            userMaxBidFare: effectiveUserMaxBidFare,
            bidCeilingMaxFare: effectiveBidCeilingMaxFare,
            driverCounter: driverCounterSnapshot,
            ...rideAdvanceFields,
            fareIncreaseWaitMinutes: pricingNegotiationMode === 'user_increment_only' ? fareIncreaseWaitMinutes : 0,
            nextFareIncreaseAt,
            estimatedDistanceMeters: routedDistanceMeters,
            estimatedDurationMinutes: routedDurationMinutes,
            paymentMethod: effectivePaymentMethod,
            driverPaymentCollection: effectiveDriverPaymentCollection,
            subscriptionUsage: effectiveSubscriptionUsage,
            otp: riderOtp,
            service_location_id: resolvedServiceLocationId,
            zone_id: resolvedZoneId,
            transport_type: normalizedTransportType,
            pricingSnapshot,
            surge: rideSurge,
            ...(rideTollCharges ? { tollCharges: rideTollCharges } : {}),
            trip_category: tripCategory,
            parcel: normalizeParcelPayload(parcel),
            intercity: { ...normalizeIntercityPayload(intercity), days: dayQuote?.days || 1, extraDayPrice: dayQuote?.extraDayPrice || 0 },
            rental: rentalSnapshot,
            scheduledAt: normalizedScheduledAt,
            status: RIDE_STATUS.SEARCHING,
            liveStatus: RIDE_LIVE_STATUS.SEARCHING,
          },
        ],
        { session },
      );

      const rideDoc = ride[0];

      if (!isRideScheduledForFuture(rideDoc)) {
        user.currentRideId = rideDoc._id;
        await user.save({ session });
      }

      await applyPromoToRideInTransaction({
        session,
        ride: rideDoc,
        userId,
        code: promoCode,
        fare: safeFare,
        service_location_id: promoServiceLocationId,
        transport_type: transport_type || 'taxi',
      });

      await session.commitTransaction();
      await syncDeliveryWithRide(rideDoc);
      return rideDoc;
    } catch (error) {
      lastError = error;
      await session.abortTransaction();

      const isTransient =
        typeof error?.hasErrorLabel === 'function' &&
        (error.hasErrorLabel('TransientTransactionError') || error.hasErrorLabel('UnknownTransactionCommitResult'));

      if (!isTransient || attempt === 2) {
        throw error;
      }
    } finally {
      session.endSession();
    }
  }

  throw lastError || new ApiError(500, 'Failed to create ride with promo');
};

/**
 * The driver's last known position, to put on a ride the moment they accept
 * it. Without it the rider's map had no car to draw until the driver's phone
 * sent its first live fix - several seconds, longer on a weak signal. The live
 * fixes overwrite it as they arrive. Nothing when the driver has no usable
 * position on record.
 */
const driverLocationSeed = (driver) => {
  const coordinates = driver?.location?.coordinates;
  if (!Array.isArray(coordinates) || coordinates.length !== 2) return {};
  const [lng, lat] = coordinates.map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return {};
  return {
    lastDriverLocation: {
      type: 'Point',
      coordinates: [lng, lat],
      heading: null,
      speed: null,
      updatedAt: new Date(),
    },
  };
};

export const getRideDetails = async (rideId) => {
  const ride = await Ride.findById(rideId)
    .populate('deliveryId')
    .populate('userId', 'name phone profileImage rating')
    .populate('driverId', 'name phone profileImage vehicleType vehicleIconType vehicleNumber vehicleColor vehicleMake vehicleModel vehicleImage rating bankDetails.upiId bankDetails.qrCodeImage bankDetails.upiVerificationStatus bankDetails.upiVerifiedName');

  if (!ride) {
    throw new ApiError(404, 'Ride not found');
  }

  return ride;
};

export const getRideRoom = (rideId) => `ride_${rideId}`;

const activeRideStatuses = [RIDE_STATUS.SEARCHING, RIDE_STATUS.ACCEPTED, RIDE_STATUS.ONGOING];

const populateRideRealtime = async (rideId) =>
  Ride.findById(rideId)
    .populate('deliveryId')
    .populate('userId', 'name phone profileImage')
    .populate('driverId', 'name phone profileImage vehicleType vehicleIconType vehicleNumber vehicleColor vehicleMake vehicleModel vehicleImage rating bankDetails.upiId bankDetails.qrCodeImage bankDetails.upiVerificationStatus bankDetails.upiVerifiedName');

/// What the driver's offer card needs to answer with a price: the range they may counter with (above the fare, up to
/// the admin's limit, in whole steps), and the outstation advance already paid (so they know what to collect).
export const serializeDriverCounterOffer = (ride) => {
  const settings = ride?.driverCounter || {};
  const range = settings.enabled
    ? resolveDriverCounterRange({ fare: ride.fare, maxPercentage: settings.maxPercentage, stepAmount: settings.stepAmount })
    : { available: false, minFare: null, maxFare: null, options: [], stepAmount: Number(settings.stepAmount || DEFAULT_BID_STEP_AMOUNT) };
  return {
    enabled: Boolean(settings.enabled) && range.available,
    maxPercentage: Number(settings.maxPercentage || 0),
    stepAmount: range.stepAmount,
    minFare: range.minFare,
    maxFare: range.maxFare,
    options: range.options,
  };
};

export const serializeRideRealtime = (ride) => ({
  rideId: String(ride._id),
  room: getRideRoom(ride._id),
  deliveryId: ride.deliveryId?._id ? String(ride.deliveryId._id) : ride.deliveryId ? String(ride.deliveryId) : null,
  type: ride.serviceType || 'ride',
  serviceType: ride.serviceType || 'ride',
  status: ride.status,
  liveStatus: ride.liveStatus,
  fare: ride.fare,
  baseFare: Number(ride.baseFare || ride.fare || 0),
  bookingMode: ride.bookingMode || 'normal',
  pricingNegotiationMode: ride.pricingNegotiationMode || 'none',
  biddingStatus: ride.biddingStatus || 'none',
  bidStepAmount: Number(ride.bidStepAmount || DEFAULT_BID_STEP_AMOUNT),
  bidFloorFare: Number(ride.bidFloorFare ?? ride.baseFare ?? ride.fare ?? 0),
  userMaxBidFare: Number(ride.userMaxBidFare || ride.fare || 0),
  bidCeilingMaxFare: Number(ride.bidCeilingMaxFare || ride.userMaxBidFare || ride.fare || 0),
  fareIncreaseWaitMinutes: Number(ride.fareIncreaseWaitMinutes || 0),
  nextFareIncreaseAt: ride.nextFareIncreaseAt || null,
  acceptedBidId: ride.acceptedBidId ? String(ride.acceptedBidId) : null,
  // Drivers may answer the offer with a higher price (a counter-offer) up to this limit; the rider picks one.
  driverCounter: {
    enabled: Boolean(ride.driverCounter?.enabled),
    maxPercentage: Number(ride.driverCounter?.maxPercentage || 0),
    stepAmount: Number(ride.driverCounter?.stepAmount || DEFAULT_BID_STEP_AMOUNT),
  },
  // Outstation: what the rider paid online up front, and what is left to pay after the ride.
  advance: ride.advance && ride.advance.status && ride.advance.status !== 'none'
    ? { amount: Number(ride.advance.amount || 0), status: ride.advance.status, paidAt: ride.advance.paidAt || null }
    : null,
  advancePaid: appliedAdvanceAmount(ride),
  amountDue: amountDueAfterAdvance(ride),
  estimatedDistanceMeters: ride.estimatedDistanceMeters || 0,
  estimatedDurationMinutes: ride.estimatedDurationMinutes || 0,
  /// The stored road route. Both apps decode this rather than each fetching
  /// their own, which is what keeps the rider's line and the driver's identical.
  route: ride.route?.polyline
    ? {
        polyline: ride.route.polyline,
        distanceMeters: Number(ride.route.distanceMeters || 0),
        durationMinutes: Number(ride.route.durationMinutes || 0),
        provider: ride.route.provider || '',
      }
    : null,
  paymentMethod: ride.paymentMethod,
  collectedVia: ride.collectedVia || 'cash',
  tollCharges: serializeTollCharges(ride.tollCharges),
  // Driver's own static UPI handle + QR, exposed to the rider ONLY once admin
  // has verified it. The rider app uses this at ride-end to render a scannable
  // QR and a upi:// deep link. Never includes bank account number / IFSC.
  driverPayment: (() => {
    const bank = ride.driverId?.bankDetails;
    if (!bank || bank.upiVerificationStatus !== 'verified') return null;
    if (!bank.upiId && !bank.qrCodeImage) return null;
    return {
      upiId: bank.upiId || '',
      qrCodeImage: bank.qrCodeImage || '',
      payeeName: ride.driverId?.name || '',
    };
  })(),
  subscriptionUsage: ride.subscriptionUsage?.covered
    ? {
        covered: true,
        subscriptionId: ride.subscriptionUsage.subscriptionId ? String(ride.subscriptionUsage.subscriptionId) : '',
        planId: ride.subscriptionUsage.planId ? String(ride.subscriptionUsage.planId) : '',
        planName: ride.subscriptionUsage.planName || '',
        vehicleTypeId: ride.subscriptionUsage.vehicleTypeId ? String(ride.subscriptionUsage.vehicleTypeId) : '',
        benefitType: ride.subscriptionUsage.benefitType || '',
        fareCovered: Number(ride.subscriptionUsage.fareCovered || 0),
        ridesUsedBefore: Number(ride.subscriptionUsage.ridesUsedBefore || 0),
        ridesRemainingBefore: ride.subscriptionUsage.ridesRemainingBefore === null
          ? null
          : Number(ride.subscriptionUsage.ridesRemainingBefore || 0),
        ridesUsedAfter: ride.subscriptionUsage.ridesUsedAfter === null
          ? null
          : Number(ride.subscriptionUsage.ridesUsedAfter || 0),
        ridesRemainingAfter: ride.subscriptionUsage.ridesRemainingAfter === null
          ? null
          : Number(ride.subscriptionUsage.ridesRemainingAfter || 0),
      }
    : null,
  driverPaymentCollection: ride.driverPaymentCollection
    ? {
        provider: ride.driverPaymentCollection.provider || '',
        providerId: ride.driverPaymentCollection.providerId || '',
        providerOrderId: ride.driverPaymentCollection.providerOrderId || '',
        providerPaymentId: ride.driverPaymentCollection.providerPaymentId || '',
        providerMode: ride.driverPaymentCollection.providerMode || '',
        source: ride.driverPaymentCollection.source || '',
        status: ride.driverPaymentCollection.status || 'pending',
        amount: Number(ride.driverPaymentCollection.amount || 0),
        currency: ride.driverPaymentCollection.currency || 'INR',
        linkUrl: ride.driverPaymentCollection.linkUrl || '',
        paidAt: ride.driverPaymentCollection.paidAt || null,
        updatedAt: ride.driverPaymentCollection.updatedAt || null,
      }
    : null,
  otp: ride.otp || '',
  parcel: ride.deliveryId?.parcel || ride.parcel || null,
  intercity: ride.intercity || null,
  rental: serializeRideRental(ride.rental),
  commissionAmount: ride.commissionAmount,
  driverEarnings: ride.driverEarnings,
  promo: ride.promo?.code ? ride.promo : null,
  pricingSnapshot: ride.pricingSnapshot
    ? {
        setPriceId: ride.pricingSnapshot.setPriceId || null,
        admin_commission_type_from_driver: Number(ride.pricingSnapshot.admin_commission_type_from_driver ?? 1),
        admin_commission_from_driver: Number(ride.pricingSnapshot.admin_commission_from_driver ?? 0),
        admin_commission_type_for_owner: Number(ride.pricingSnapshot.admin_commission_type_for_owner ?? 1),
        admin_commission_for_owner: Number(ride.pricingSnapshot.admin_commission_for_owner ?? 0),
        waiting_charge: Number(ride.pricingSnapshot.waiting_charge ?? 0),
        free_waiting_before: Number(ride.pricingSnapshot.free_waiting_before ?? 0),
        free_waiting_after: Number(ride.pricingSnapshot.free_waiting_after ?? 0),
        allowed_payment_methods: normalizeAllowedRidePaymentMethods(ride.pricingSnapshot.allowed_payment_methods),
        resolvedAt: ride.pricingSnapshot.resolvedAt || null,
      }
    : null,
  // Lets the rider's map pick this vehicle's own art rather than the generic
  // family silhouette, so both maps show the same thing.
  vehicleTypeId: ride.vehicleTypeId ? String(ride.vehicleTypeId) : '',
  vehicleIconType: ride.vehicleIconType || '',
  vehicleIconUrl: ride.vehicleIconUrl || '',
  pickupLocation: ride.pickupLocation,
  pickupAddress: ride.pickupAddress || '',
  dropLocation: ride.dropLocation,
  dropAddress: ride.dropAddress || '',
  scheduledAt: ride.scheduledAt || null,
  scheduledActivatedAt: ride.scheduledActivatedAt || null,
  dispatchStartsAt: ride.scheduledAt ? new Date(new Date(ride.scheduledAt).getTime() - SCHEDULED_DISPATCH_LEAD_MS) : null,
  cancelledAt: ride.cancelledAt || null,
  cancelledBy: ride.cancelledBy || '',
  cancelReason: ride.cancelReason || '',
  acceptedAt: ride.acceptedAt,
  arrivedAt: ride.arrivedAt,
  startedAt: ride.startedAt,
  completedAt: ride.completedAt,
  feedback: ride.feedback || null,
  lastDriverLocation: ride.lastDriverLocation?.coordinates?.length
    ? {
        type: ride.lastDriverLocation.type,
        coordinates: ride.lastDriverLocation.coordinates,
        heading: ride.lastDriverLocation.heading,
        speed: ride.lastDriverLocation.speed,
        updatedAt: ride.lastDriverLocation.updatedAt,
      }
    : null,
  user: ride.userId,
  driver: ride.driverId,
  messages: (ride.messages || []).slice(-30).map((message) => ({
    id: String(message._id),
    senderRole: message.senderRole,
    senderId: String(message.senderId),
    message: message.message,
    imageUrl: message.imageUrl || '',
    sentAt: message.sentAt,
  })),
});

export const ensureRideParticipantAccess = async ({ rideId, role, entityId }) => {
  const ride = await Ride.findById(rideId).select('userId driverId status liveStatus');

  if (!ride) {
    throw new ApiError(404, 'Ride not found');
  }

  const actorId = String(entityId);
  const isUser = role === 'user' && String(ride.userId) === actorId;
  const isDriver = role === 'driver' && ride.driverId && String(ride.driverId) === actorId;

  if (!isUser && !isDriver) {
    throw new ApiError(403, 'You are not allowed to access this ride room');
  }

  return ride;
};

export const getActiveRideForIdentity = async ({ role, entityId }) => {
  if (role === 'user') {
    const user = await User.findById(entityId).select('currentRideId');

    if (user?.currentRideId) {
      const current = await populateRideRealtime(user.currentRideId);
      if (current && ![RIDE_STATUS.COMPLETED, RIDE_STATUS.CANCELLED].includes(current.status) && !isRideScheduledForFuture(current)) {
        return current;
      }
    }

    const dueScheduled = await Ride.find({
      userId: entityId,
      scheduledAt: { $ne: null },
      status: { $in: [RIDE_STATUS.SEARCHING, RIDE_STATUS.ACCEPTED, RIDE_STATUS.ONGOING] },
    }).sort({ scheduledAt: 1 }).limit(5);

    const due = dueScheduled.find((r) => !isRideScheduledForFuture(r));
    if (due) {
      return populateRideRealtime(due._id);
    }

    return null;
  }

  if (role === 'driver') {
    const rides = await Ride.find({
      driverId: entityId,
      status: { $in: activeRideStatuses },
    })
      .sort({ updatedAt: -1 })
      .populate('userId', 'name phone profileImage')
      .populate('driverId', 'name phone profileImage vehicleType vehicleIconType vehicleNumber vehicleColor vehicleMake vehicleModel vehicleImage rating bankDetails.upiId bankDetails.qrCodeImage bankDetails.upiVerificationStatus bankDetails.upiVerifiedName');

    return rides.find((ride) => !isRideScheduledForFuture(ride)) || null;
  }

  return null;
};

export const listUserScheduledRides = async (userId) => {
  const rides = await Ride.find({
    userId,
    scheduledAt: { $ne: null },
    status: { $in: [RIDE_STATUS.SEARCHING, RIDE_STATUS.ACCEPTED, RIDE_STATUS.ONGOING] },
  })
    .sort({ scheduledAt: 1 })
    .limit(20)
    .populate('deliveryId')
    .populate('userId', 'name phone profileImage')
    .populate('driverId', 'name phone profileImage vehicleType vehicleIconType vehicleNumber vehicleColor vehicleMake vehicleModel vehicleImage rating bankDetails.upiId bankDetails.qrCodeImage bankDetails.upiVerificationStatus bankDetails.upiVerifiedName');

  return rides
    .filter((ride) => isRideScheduledForFuture(ride))
    .map(serializeRideRealtime);
};

export const listRideHistoryForIdentity = async ({ role, entityId, limit = 50, page = 1, category = 'all' }) => {
  if (!['user', 'driver'].includes(role)) {
    throw new ApiError(403, 'Only riders and drivers can access ride history');
  }

  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
  const safePage = Math.max(Number(page) || 1, 1);
  const query = role === 'driver' ? { driverId: entityId } : { userId: entityId };
  const normalizedCategory = String(category || 'all').trim().toLowerCase();

  if (normalizedCategory === 'rides') {
    query.serviceType = { $in: ['ride', 'hourly_rental'] };
    query.scheduledAt = null;
  } else if (normalizedCategory === 'parcels') {
    query.serviceType = 'parcel';
    query.scheduledAt = null;
    query['parcel.isOutstation'] = { $ne: true };
    query['parcel.deliveryScope'] = { $ne: 'outstation' };
  } else if (normalizedCategory === 'outstation') {
    query.scheduledAt = null;
    query.$or = [
      { serviceType: 'intercity' },
      {
        serviceType: 'parcel',
        $or: [
          { 'parcel.isOutstation': true },
          { 'parcel.deliveryScope': 'outstation' },
        ],
      },
    ];
  } else if (normalizedCategory === 'scheduled') {
    query.scheduledAt = { $ne: null };
  }

  const counterpartPath = role === 'driver' ? 'userId' : 'driverId';
  const counterpartSelect =
    role === 'driver'
      ? 'name phone profileImage'
      : 'name phone profileImage vehicleType vehicleIconType vehicleNumber vehicleColor vehicleMake vehicleModel vehicleImage rating';

  const ridesQuery = Ride.find(query)
    .select([
      '_id',
      'deliveryId',
      'serviceType',
      'status',
      'liveStatus',
      'fare',
      'baseFare',
      'bookingMode',
      'biddingStatus',
      'bidStepAmount',
      'userMaxBidFare',
      'acceptedBidId',
      'estimatedDistanceMeters',
      'estimatedDurationMinutes',
      'paymentMethod',
      'otp',
      'parcel',
      'intercity',
      'rental',
      'pricingSnapshot',
      'commissionAmount',
      'driverEarnings',
      'vehicleIconType',
      'vehicleIconUrl',
      'pickupLocation',
      'pickupAddress',
      'dropLocation',
      'dropAddress',
      'scheduledAt',
      'acceptedAt',
      'arrivedAt',
      'startedAt',
      'completedAt',
      'feedback',
      'createdAt',
      'updatedAt',
      'userId',
      'driverId',
    ].join(' '))
    .sort({ createdAt: -1 })
    .skip((safePage - 1) * safeLimit)
    .limit(safeLimit)
    .populate(counterpartPath, counterpartSelect)
    .lean();

  if (role === 'user') {
    ridesQuery.populate('deliveryId', 'parcel');
  }

  const [rides, total] = await Promise.all([
    ridesQuery,
    Ride.countDocuments(query),
  ]);

  return {
    results: rides.map((ride) => ({
    rideId: String(ride._id),
    deliveryId: ride.deliveryId?._id ? String(ride.deliveryId._id) : ride.deliveryId ? String(ride.deliveryId) : null,
    type: ride.serviceType || 'ride',
    serviceType: ride.serviceType || 'ride',
    status: ride.status,
    liveStatus: ride.liveStatus,
    fare: ride.fare,
    baseFare: Number(ride.baseFare || ride.fare || 0),
    bookingMode: ride.bookingMode || 'normal',
    biddingStatus: ride.biddingStatus || 'none',
    bidStepAmount: Number(ride.bidStepAmount || DEFAULT_BID_STEP_AMOUNT),
    bidFloorFare: Number(ride.bidFloorFare ?? ride.baseFare ?? ride.fare ?? 0),
    userMaxBidFare: Number(ride.userMaxBidFare || ride.fare || 0),
    bidCeilingMaxFare: Number(ride.bidCeilingMaxFare || ride.userMaxBidFare || ride.fare || 0),
    acceptedBidId: ride.acceptedBidId ? String(ride.acceptedBidId) : null,
    estimatedDistanceMeters: ride.estimatedDistanceMeters || 0,
    estimatedDurationMinutes: ride.estimatedDurationMinutes || 0,
    paymentMethod: ride.paymentMethod,
    otp: ride.otp || '',
    parcel: ride.deliveryId?.parcel || ride.parcel || null,
    intercity: ride.intercity || null,
    rental: serializeRideRental(ride.rental),
    pricingSnapshot: ride.pricingSnapshot || null,
    commissionAmount: ride.commissionAmount,
    driverEarnings: ride.driverEarnings,
    vehicleIconType: ride.vehicleIconType,
    // Keep history responses light; giant data URLs can stall the activity screen.
    vehicleIconUrl: String(ride.vehicleIconUrl || '').startsWith('data:') ? '' : (ride.vehicleIconUrl || ''),
    pickupLocation: ride.pickupLocation,
    pickupAddress: ride.pickupAddress || '',
    dropLocation: ride.dropLocation,
    dropAddress: ride.dropAddress || '',
    scheduledAt: ride.scheduledAt || null,
    dispatchStartsAt: ride.scheduledAt ? new Date(new Date(ride.scheduledAt).getTime() - SCHEDULED_DISPATCH_LEAD_MS) : null,
    cancelledAt: ride.cancelledAt || null,
    cancelledBy: ride.cancelledBy || '',
    cancelReason: ride.cancelReason || '',
    acceptedAt: ride.acceptedAt,
    arrivedAt: ride.arrivedAt,
    startedAt: ride.startedAt,
    completedAt: ride.completedAt,
    feedback: ride.feedback || null,
    createdAt: ride.createdAt,
    updatedAt: ride.updatedAt,
    user: role === 'driver' ? (ride.userId || null) : null,
    driver: role === 'user' ? (ride.driverId || null) : null,
    })),
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages: Math.max(1, Math.ceil(total / safeLimit)),
      hasNextPage: safePage * safeLimit < total,
      hasPrevPage: safePage > 1,
    },
  };
};

export const activateScheduledRideByDriver = async ({ rideId, driverId }) => {
  const ride = await Ride.findOne({ _id: rideId, driverId, status: RIDE_STATUS.ACCEPTED });
  if (!ride) throw new ApiError(404, 'Scheduled ride not found for this driver');
  const driver = await Driver.findById(driverId).select('isOnline isOnRide currentLocation');
  if (!driver?.isOnline) throw new ApiError(409, 'Go online before starting this scheduled ride');
  if (driver.isOnRide) throw new ApiError(409, 'Complete your current ride before starting this scheduled trip');
  const claimed = await Driver.findOneAndUpdate({ _id: driverId, isOnline: true, isOnRide: false }, { $set: { isOnRide: true } }, { new: true });
  if (!claimed) throw new ApiError(409, 'Driver is currently busy on another ride');
  await Ride.updateOne({ _id: rideId, driverId, status: RIDE_STATUS.ACCEPTED }, { $set: { scheduledActivatedAt: new Date(), ...driverLocationSeed(claimed) } });
  return populateRideRealtime(ride._id);
};

export const acceptRideAssignment = async ({ rideId, driverId }) => {
  // Written without a transaction on purpose.
  //
  // This deployment runs a standalone mongod, which rejects transactions
  // outright ("Transaction numbers are only allowed on a replica set member or
  // mongos") — so the previous version could never accept a ride here at all.
  //
  // The atomicity that actually matters is narrow: exactly one driver may win a
  // ride, and one driver may hold only one ride. Both are single-document
  // conditions, and a conditional findOneAndUpdate is atomic on a single
  // document without any transaction. The validations below are ordinary reads
  // because re-reading them inside a transaction bought nothing the two claims
  // below do not already guarantee.
  const ride = await Ride.findOne({
    _id: rideId,
    status: RIDE_STATUS.SEARCHING,
    driverId: null,
  });

  if (!ride) {
    throw new ApiError(409, 'Ride is no longer available for acceptance');
  }

  if (ride.bookingMode === 'bidding') {
    throw new ApiError(409, 'Bidding rides must be won through bid acceptance');
  }

  // Hourly rentals only for drivers who take them - also from the Scheduled
  // Rides list, which dispatch's filter does not cover.
  if (ride.serviceType === 'hourly_rental') {
    const rentalDriver = await Driver.findById(driverId).select('rental').lean();
    if (!driverTakesRentals(rentalDriver)) {
      throw Object.assign(
        new ApiError(403, rentalDriver?.rental?.blockedByAdmin
          ? 'You are not allowed to take rental trips. Contact support.'
          : 'Turn on "Accept rental trips" in your profile to take rentals.', { code: 'RENTAL_NOT_ENABLED' }),
        { code: 'RENTAL_NOT_ENABLED' },
      );
    }
  }

  const driverVehicleFilter = await buildDriverVehicleAcceptFilter(ride);
  const driverFilter = {
    _id: driverId,
    isOnline: true,
    isOnRide: false,
    // Mirrors the dispatch filter. A fleet driver's wallet block is the
    // owner's problem, not theirs, so dispatch keeps offering them rides -
    // and accept used to refuse every one of them.
    $and: [
      { $or: [{ owner_id: { $ne: null } }, { 'wallet.isBlocked': { $ne: true } }] },
      driverVehicleFilter,
    ],
  };

  const driver = await Driver.findOne(driverFilter);

  if (!driver) {
    throw new ApiError(409, await explainWhyDriverCannotAccept({ driverId, ride }));
  }

  const blockedDriverIds = await getDriverIdsBlockedByUpcomingScheduledRides([driverId]);
  if (blockedDriverIds.has(String(driverId))) {
    throw new ApiError(409, 'Driver is blocked from new rides within 30 minutes of a scheduled trip');
  }

  const conflictingScheduledRide = await findDriverConflictingScheduledRide({
    driverId,
    ride,
    excludeRideId: ride._id,
  });
  if (conflictingScheduledRide) {
    throw new ApiError(409, 'Driver already has another scheduled trip in a similar time range');
  }

  await ensureDriverWalletCanAcceptRide(driver);

  // A trip booked for later does not occupy the driver now — they keep taking
  // rides until it is due.
  const occupyDriver = !isRideScheduledForFuture(ride);

  // Claim the driver first. The filter still requires isOnRide:false, so two
  // rides landing on the same driver at once cannot both succeed.
  const claimedDriver = await Driver.findOneAndUpdate(
    driverFilter,
    { $set: { isOnRide: occupyDriver } },
    { new: true },
  );

  if (!claimedDriver) {
    // Losing the claim after passing the checks above means another ride took
    // this driver in the intervening milliseconds. That is the race the filter
    // exists to win, not a misconfiguration, so it says so plainly.
    throw new ApiError(409, 'Another ride was accepted a moment before this one');
  }

  // Then claim the ride. Same idea: the filter pins it to an unassigned,
  // still-searching ride, so the second driver to arrive gets no document back.
  const acceptedRide = await Ride.findOneAndUpdate(
    { _id: rideId, status: RIDE_STATUS.SEARCHING, driverId: null },
    {
      $set: {
        driverId: claimedDriver._id,
        status: RIDE_STATUS.ACCEPTED,
        liveStatus: RIDE_LIVE_STATUS.ACCEPTED,
        acceptedAt: new Date(),
        ...driverLocationSeed(claimedDriver),
      },
    },
    { new: true },
  );

  if (!acceptedRide) {
    // Someone else won the race between the two claims. Release this driver so
    // they keep receiving offers instead of being stuck marked as on a trip.
    if (occupyDriver) {
      await Driver.updateOne(
        { _id: claimedDriver._id, isOnRide: true },
        { $set: { isOnRide: false } },
      ).catch(() => null);
    }
    throw new ApiError(409, 'Ride is no longer available for acceptance');
  }

  await RideBid.updateMany({ rideId: acceptedRide._id, status: 'pending' }, { $set: { status: 'expired' } }).catch(() => null);
  await syncDeliveryWithRide(acceptedRide);

  return acceptedRide;
};

const rideStatusConfig = {
  [RIDE_LIVE_STATUS.ACCEPTED]: {
    persistedStatus: RIDE_STATUS.ACCEPTED,
    allowedCurrent: [RIDE_LIVE_STATUS.ACCEPTED, RIDE_LIVE_STATUS.ARRIVING],
  },
  [RIDE_LIVE_STATUS.ARRIVING]: {
    persistedStatus: RIDE_STATUS.ACCEPTED,
    allowedCurrent: [RIDE_LIVE_STATUS.ACCEPTED, RIDE_LIVE_STATUS.ARRIVING],
  },
  [RIDE_LIVE_STATUS.STARTED]: {
    persistedStatus: RIDE_STATUS.ONGOING,
    allowedCurrent: [RIDE_LIVE_STATUS.ACCEPTED, RIDE_LIVE_STATUS.ARRIVING, RIDE_LIVE_STATUS.STARTED],
  },
  [RIDE_LIVE_STATUS.ARRIVED]: {
    persistedStatus: RIDE_STATUS.ONGOING,
    allowedCurrent: [RIDE_LIVE_STATUS.STARTED, RIDE_LIVE_STATUS.ARRIVED],
  },
  [RIDE_LIVE_STATUS.COMPLETED]: {
    persistedStatus: RIDE_STATUS.COMPLETED,
    allowedCurrent: [RIDE_LIVE_STATUS.STARTED, RIDE_LIVE_STATUS.ARRIVED, RIDE_LIVE_STATUS.ARRIVING, RIDE_LIVE_STATUS.ACCEPTED],
  },
};

/// A parcel trip may only move forward once the driver has photographed the
/// parcel at that stage.
///
/// This is the entire point of the proof photos: without the gate a driver
/// could mark a parcel collected, or delivered, having never handled it, and
/// neither sender nor receiver would have any record. Ordinary rides are
/// untouched.
const assertParcelProof = (ride, nextStatus) => {
  if (String(ride?.serviceType || '') !== 'parcel') return;

  if (nextStatus === RIDE_LIVE_STATUS.STARTED && !String(ride?.parcel?.pickupProof?.url || '').trim()) {
    throw new ApiError(400, 'Upload a photo of the parcel before starting the delivery');
  }

  if (nextStatus === RIDE_LIVE_STATUS.COMPLETED && !String(ride?.parcel?.deliveryProof?.url || '').trim()) {
    throw new ApiError(400, 'Upload a photo of the delivered parcel before completing');
  }
};

/// Records a parcel proof photo against the ride.
///
/// `stage` is 'pickup' or 'delivery'. The updated ride comes back so the driver
/// app can go straight on to the status change it was held up on. The Delivery
/// mirror is refreshed too, since ride details read the parcel from there.
export const saveParcelProof = async ({ rideId, driverId, stage, imageUrl }) => {
  const normalizedStage = String(stage || '').trim().toLowerCase();

  if (!['pickup', 'delivery'].includes(normalizedStage)) {
    throw new ApiError(400, 'Proof stage must be pickup or delivery');
  }

  const url = String(imageUrl || '').trim();

  if (!url || url.length > 2048) {
    throw new ApiError(400, 'A parcel photo is required');
  }

  const field = normalizedStage === 'pickup' ? 'parcel.pickupProof' : 'parcel.deliveryProof';

  const ride = await Ride.findOneAndUpdate(
    { _id: rideId, driverId, serviceType: 'parcel' },
    { $set: { [field + '.url']: url, [field + '.at']: new Date() } },
    { returnDocument: 'after' },
  );

  if (!ride) {
    throw new ApiError(404, 'Parcel delivery not found for this driver');
  }

  await syncDeliveryWithRide(ride);

  return ride;
};

const PIN_MAX_WRONG = 5;
const PIN_LOCK_MS = 5 * 60 * 1000;
const pinError = (status, message, code) => Object.assign(new ApiError(status, message), { code });

// The trip PIN the rider shows the driver at pickup. A wrong PIN is always refused, and after a few wrong tries on one
// ride the start is locked for a few minutes (only 10,000 PINs). A missing PIN is refused only when REQUIRE_TRIP_PIN is
// on: switch it on once every driver app sends the PIN (the Flutter and the web driver app both do).
const assertTripPin = async (ride, otp) => {
  const expected = String(ride.otp || '').trim();
  if (!/^\d{4}$/.test(expected)) return; // a ride with no stored PIN is not blocked
  const given = otp === undefined || otp === null ? '' : String(otp).trim();
  if (!given) {
    if (['1', 'true', 'yes', 'on'].includes(String(process.env.REQUIRE_TRIP_PIN || '').trim().toLowerCase())) {
      throw pinError(400, 'Trip PIN is required', 'OTP_REQUIRED');
    }
    return;
  }
  if (ride.startPinLockedUntil && new Date(ride.startPinLockedUntil) > new Date()) {
    throw pinError(429, 'Too many wrong PINs, try again in a few minutes', 'WRONG_OTP');
  }
  if (given !== expected) {
    const tries = Number(ride.startPinAttempts || 0) + 1;
    await Ride.updateOne(
      { _id: ride._id },
      { $set: { startPinAttempts: tries >= PIN_MAX_WRONG ? 0 : tries, startPinLockedUntil: tries >= PIN_MAX_WRONG ? new Date(Date.now() + PIN_LOCK_MS) : null } },
    );
    throw pinError(400, 'Incorrect trip PIN', 'WRONG_OTP');
  }
};

export const updateRideLifecycle = async ({ rideId, driverId, nextStatus, paymentMethod, collectedVia, otp }) => {
  const config = rideStatusConfig[nextStatus];

  if (!config) {
    throw new ApiError(400, 'Unsupported ride status');
  }

  const ride = await Ride.findOne({ _id: rideId, driverId });

  if (!ride) {
    throw new ApiError(404, 'Assigned ride not found');
  }

  assertParcelProof(ride, nextStatus);

  if (!config.allowedCurrent.includes(ride.liveStatus)) {
    throw new ApiError(409, `Ride cannot move from ${ride.liveStatus} to ${nextStatus}`);
  }

  // Starting the trip needs the rider's PIN (not for a trip that has already started: a repeated start stays harmless).
  if (nextStatus === RIDE_LIVE_STATUS.STARTED && ride.liveStatus !== RIDE_LIVE_STATUS.STARTED) {
    await assertTripPin(ride, otp);
  }

  // A rental is billed from its start to its end. Completing one that never
  // started would bill the bare package whatever the car was used for.
  if (ride.serviceType === 'hourly_rental' && !ride.startedAt
    && [RIDE_LIVE_STATUS.ARRIVED, RIDE_LIVE_STATUS.COMPLETED].includes(nextStatus)) {
    throw new ApiError(409, 'Start the rental trip before ending it');
  }

  ride.liveStatus = nextStatus;
  ride.status = config.persistedStatus;

  if (nextStatus === RIDE_LIVE_STATUS.ACCEPTED) {
    ride.arrivedAt = null;
  }

  if (nextStatus === RIDE_LIVE_STATUS.ARRIVING && !ride.arrivedAt) {
    ride.arrivedAt = new Date();
  }

  if (nextStatus === RIDE_LIVE_STATUS.STARTED && !ride.startedAt) {
    ride.startedAt = new Date();
  }

  // A rental's clock stops when the driver ends the trip ("arrived"), which is
  // before they collect payment, so the overage is billed now for the driver
  // to collect the full amount. Completion bills it only if this was skipped.
  if (nextStatus === RIDE_LIVE_STATUS.ARRIVED) {
    await applyHourlyRentalCharges(ride);
    // A multi-day outstation trip: days kept beyond the booked ones are in the fare before the driver collects it.
    applyOutstationExtraDays(ride);
    // Same for a parcel's pickup waiting: the receiver pays at this screen, so the charge must be in the fare now,
    // not added after the driver has already collected the lower amount (applied once; completion skips it).
    await applyParcelWaitingCharge(ride);
  }

  const normalizedCollectedVia = collectedVia !== undefined && collectedVia !== null
    ? String(collectedVia).trim().toLowerCase()
    : '';

  // A rider who already paid the fare online in the app: the money reached ZI
  // CAB and the driver's wallet, so whatever the driver taps it is recorded as
  // online. Settlement stays cash-like either way (see verifyRazorpayRideFare).
  const paidOnlineByRider = ride.driverPaymentCollection?.source === 'rider_fare_online'
    && String(ride.driverPaymentCollection?.status || '').toLowerCase() === 'paid';

  if (paidOnlineByRider) {
    ride.collectedVia = 'online';
    ride.paymentMethod = 'cash';
  } else if (['cash', 'upi'].includes(normalizedCollectedVia)) {
    // Driver collected the fare directly — cash in hand, or into their own UPI
    // via their personal QR. Either way the money never reached the platform,
    // so settlement must be cash-like (commission deducted from the driver's
    // wallet). We record the real tender in collectedVia but force
    // paymentMethod to 'cash' so settleCompletedRideWallet treats it correctly.
    ride.collectedVia = normalizedCollectedVia;
    ride.paymentMethod = 'cash';
  } else if (paymentMethod !== undefined && paymentMethod !== null && String(paymentMethod).trim()) {
    // A driver can report that they were paid in cash, never that the ride was
    // paid "online": online settlement credits the driver's wallet, and it must
    // only follow a rider payment the server verified (those paths set
    // paymentMethod themselves). Otherwise a driver could mark any cash ride
    // as online and be credited the fare with no payment behind it.
    if (normalizeRidePaymentMethod(paymentMethod) === 'cash') {
      ride.paymentMethod = 'cash';
    }
  }

  if (nextStatus === RIDE_LIVE_STATUS.COMPLETED) {
    ride.completedAt = new Date();
    await applyParcelWaitingCharge(ride);
    await applyCityWaitingCharge(ride);
    await applyHourlyRentalCharges(ride);
    applyOutstationExtraDays(ride);
  }

  await ride.save();
  await syncDeliveryWithRide(ride);

  let walletUpdate = null;

  if (nextStatus === RIDE_LIVE_STATUS.COMPLETED) {
    await Promise.all([
      User.updateOne({ _id: ride.userId, currentRideId: ride._id }, { $set: { currentRideId: null } }),
      Driver.findByIdAndUpdate(driverId, { isOnRide: false }),
    ]);

    walletUpdate = await settleCompletedRideWallet({ rideId: ride._id });
    await consumeUserSubscriptionRide({ ride });
    const settledRide = await Ride.findById(ride._id).select('completedAt driverEarnings estimatedDistanceMeters');

    await incrementDriverTodaySummaryForCompletedRide({
      driverId,
      completedAt: settledRide?.completedAt || ride.completedAt,
      driverEarnings: settledRide?.driverEarnings,
      distanceMeters: settledRide?.estimatedDistanceMeters,
    });

    await processCompletedRideReferralReward(ride);
    await processCompletedDriverReferralReward(ride);

    // Deliberately not awaited: the driver's "complete ride" tap should not wait
    // on an SMTP round trip, and a mail failure must not fail the completion.
    // sendRideInvoiceEmail resolves with {sent:false, reason} rather than throwing.
    sendRideInvoiceEmail({ rideId: ride._id }).then((result) => {
      if (!result.sent && result.reason !== 'no-customer-email') {
        console.warn('[invoice] not sent for ride', String(ride._id), '-', result.reason);
      }
    });
  }

  const populatedRide = await populateRideRealtime(ride._id);
  populatedRide.$locals.walletUpdate = walletUpdate;

  return populatedRide;
};

export const appendRideMessage = async ({ rideId, role, senderId, message, imageUrl }) => {
  const trimmedMessage = String(message || '').trim();
  const trimmedImageUrl = String(imageUrl || '').trim();

  if (!trimmedMessage && !trimmedImageUrl) {
    throw new ApiError(400, 'Message or image is required');
  }

  if (!['user', 'driver'].includes(role)) {
    throw new ApiError(403, 'Only rider and driver can send ride messages');
  }

  await ensureRideParticipantAccess({ rideId, role, entityId: senderId });

  const ride = await Ride.findById(rideId);

  if (!ride) {
    throw new ApiError(404, 'Ride not found');
  }

  ride.messages.push({
    senderRole: role,
    senderId,
    message: trimmedMessage,
    imageUrl: trimmedImageUrl,
  });

  if (ride.messages.length > 200) {
    ride.messages = ride.messages.slice(-200);
  }

  await ride.save();

  const latestMessage = ride.messages[ride.messages.length - 1];

  // Push the message to the OTHER party so a backgrounded or closed app still
  // gets it — the socket only reaches a live app. Fire-and-forget: a push
  // failure must not fail sending the chat message.
  try {
    const fromDriver = role === 'driver';
    const body = trimmedMessage || (trimmedImageUrl ? '📷 Photo' : '');
    if (body) {
      sendPushNotificationToEntities({
        userIds: fromDriver && ride.userId ? [String(ride.userId)] : [],
        driverIds: !fromDriver && ride.driverId ? [String(ride.driverId)] : [],
        title: fromDriver ? 'Message from your driver' : 'Message from your rider',
        body,
        data: {
          type: 'ride_message',
          rideId: String(ride._id),
          senderRole: role,
          hasImage: trimmedImageUrl ? 'true' : 'false',
        },
      }).catch(() => {});
    }
  } catch (_) {
    // ignore — chat delivery over the socket already succeeded
  }

  return {
    id: String(latestMessage._id),
    rideId: String(ride._id),
    senderRole: latestMessage.senderRole,
    senderId: String(latestMessage.senderId),
    message: latestMessage.message,
    imageUrl: latestMessage.imageUrl || '',
    sentAt: latestMessage.sentAt,
  };
};

export const updateRideDriverLocation = async ({ rideId, driverId, coordinates, heading = null, speed = null }) => {
  const normalizedCoords = normalizePoint(coordinates, 'coordinates');
  const nextDriverLocation = {
    type: 'Point',
    coordinates: normalizedCoords,
    heading: Number.isFinite(Number(heading)) ? Number(heading) : null,
    speed: Number.isFinite(Number(speed)) ? Number(speed) : null,
    updatedAt: new Date(),
  };
  const ride = await Ride.findOneAndUpdate(
    { _id: rideId, driverId },
    {
      $set: {
        lastDriverLocation: nextDriverLocation,
      },
    },
    {
      returnDocument: 'after',
      projection: {
        _id: 1,
        lastDriverLocation: 1,
      },
    },
  ).lean();

  if (!ride) {
    throw new ApiError(404, 'Assigned ride not found');
  }

  return {
    rideId: String(ride._id),
    coordinates: ride.lastDriverLocation?.coordinates || normalizedCoords,
    heading: ride.lastDriverLocation.heading,
    speed: ride.lastDriverLocation.speed,
    updatedAt: ride.lastDriverLocation.updatedAt,
  };
};

export const listRideBidsForUser = async ({ rideId, userId }) => {
  const ride = await Ride.findOne({ _id: rideId, userId }).select(
    '_id userId status liveStatus fare baseFare bookingMode pricingNegotiationMode biddingStatus bidStepAmount bidFloorFare userMaxBidFare bidCeilingMaxFare fareIncreaseWaitMinutes nextFareIncreaseAt acceptedBidId driverCounter advance',
  );

  if (!ride) {
    throw new ApiError(404, 'Ride not found');
  }

  const bids = await RideBid.find({ rideId: ride._id })
    .populate('driverId', 'name phone profileImage vehicleType vehicleNumber vehicleColor vehicleMake vehicleModel rating')
    .sort({ bidFare: 1, createdAt: 1 });

  return {
    ride: serializeRideRealtime(ride),
    bids: bids.map(serializeRideBid),
  };
};

/// A driver's counter-offer: a price above the fare, up to the admin's limit, in whole steps from the fare.
const normalizeDriverCounterAmount = ({ ride, bidFare }) => {
  const range = resolveDriverCounterRange({
    fare: ride.fare,
    maxPercentage: ride.driverCounter?.maxPercentage,
    stepAmount: ride.driverCounter?.stepAmount,
  });
  const requested = Math.round(Number(bidFare));
  const reject = (message, code) => Object.assign(new ApiError(400, message), { code });

  if (!range.available) throw Object.assign(new ApiError(409, 'A counter-offer is not possible on this fare'), { code: 'COUNTER_NOT_AVAILABLE' });
  if (!Number.isFinite(requested) || requested < range.minFare) throw reject(`Counter-offer must be at least Rs ${range.minFare}`, 'COUNTER_TOO_LOW');
  if (requested > range.maxFare) throw reject(`Counter-offer cannot be more than Rs ${range.maxFare}`, 'COUNTER_TOO_HIGH');
  if (!range.options.includes(requested)) throw reject(`Counter-offer must go up in Rs ${range.stepAmount} steps`, 'COUNTER_STEP');

  return { bidFare: requested, incrementAmount: requested - range.fare };
};

export const submitRideBid = async ({ rideId, driverId, bidFare }) => {
  const ride = await Ride.findById(rideId).select(
    '_id userId driverId vehicleTypeId dispatchVehicleTypeIds status liveStatus fare baseFare bookingMode pricingNegotiationMode biddingStatus bidStepAmount bidFloorFare userMaxBidFare bidCeilingMaxFare driverCounter',
  );

  if (!ride) {
    throw new ApiError(404, 'Ride not found');
  }

  if (ride.status !== RIDE_STATUS.SEARCHING || ride.liveStatus !== RIDE_LIVE_STATUS.SEARCHING) {
    throw new ApiError(409, 'Ride is no longer open for bidding');
  }

  // Two ways a driver names a price: the older rider-range bid (driver_bid), or a counter-offer above the quoted fare.
  const isCounter = ride.pricingNegotiationMode !== 'driver_bid' && Boolean(ride.driverCounter?.enabled);
  if (!isCounter && (ride.pricingNegotiationMode !== 'driver_bid' || ride.bookingMode !== 'bidding' || ride.biddingStatus !== 'open')) {
    throw new ApiError(409, 'Ride is not open for bidding');
  }

  const driverVehicleFilter = await buildDriverVehicleAcceptFilter(ride);
  const driver = await Driver.findOne({
    _id: driverId,
    isOnline: true,
    isOnRide: false,
    'wallet.isBlocked': { $ne: true },
    ...driverVehicleFilter,
  }).select('name phone profileImage vehicleType vehicleNumber vehicleColor vehicleMake vehicleModel rating owner_id');

  if (!driver) {
    throw new ApiError(409, 'Driver is unavailable to bid on this ride');
  }

  // A bid the driver could not honour if the rider picked it (no pass, owner stopped...) is not taken.
  await ensureDriverWalletCanAcceptRide(driver);

  const blockedDriverIds = await getDriverIdsBlockedByUpcomingScheduledRides([driverId]);
  if (blockedDriverIds.has(String(driverId))) {
    throw new ApiError(409, 'Driver is blocked from new rides within 30 minutes of a scheduled trip');
  }

  const conflictingScheduledRide = await findDriverConflictingScheduledRide({
    driverId,
    ride,
  });
  if (conflictingScheduledRide) {
    throw new ApiError(409, 'Driver already has another scheduled trip in a similar time range');
  }

  const normalizedBid = isCounter
    ? normalizeDriverCounterAmount({ ride, bidFare })
    : normalizeRideBidAmount({ ride, bidFare });

  const bid = await RideBid.findOneAndUpdate(
    { rideId: ride._id, driverId },
    {
      rideId: ride._id,
      userId: ride.userId,
      driverId,
      bidFare: normalizedBid.bidFare,
      incrementAmount: normalizedBid.incrementAmount,
      kind: isCounter ? 'counter' : 'bid',
      status: 'pending',
    },
    {
      upsert: true,
      returnDocument: 'after',
      setDefaultsOnInsert: true,
    },
  ).populate('driverId', 'name phone profileImage vehicleType vehicleNumber vehicleColor vehicleMake vehicleModel rating');

  return {
    ride: serializeRideRealtime(ride),
    bid: serializeRideBid(bid),
  };
};

export const increaseRideBidCeiling = async ({ rideId, userId, incrementSteps = 1 }) => {
  const ride = await Ride.findOne({
    _id: rideId,
    userId,
    status: RIDE_STATUS.SEARCHING,
    liveStatus: RIDE_LIVE_STATUS.SEARCHING,
  });

  if (!ride) {
    throw new ApiError(404, 'Active ride not found');
  }

  const safeSteps = Math.max(1, Math.round(Number(incrementSteps || 1)));
  const safeStepAmount = normalizeBidStepAmount(ride.bidStepAmount);
  if (ride.pricingNegotiationMode === 'driver_bid') {
    if (ride.bookingMode !== 'bidding' || ride.biddingStatus !== 'open') {
      throw new ApiError(409, 'Ride is not open for bid increases');
    }

    const nextUserMaxBidFare = Math.max(
      Number(ride.baseFare || ride.fare || 0),
      Number(ride.userMaxBidFare || ride.fare || 0) + (safeSteps * safeStepAmount),
    );
    const updatedRide = await Ride.findOneAndUpdate(
      {
        _id: rideId,
        userId,
        status: RIDE_STATUS.SEARCHING,
        liveStatus: RIDE_LIVE_STATUS.SEARCHING,
        bookingMode: 'bidding',
        biddingStatus: 'open',
        pricingNegotiationMode: 'driver_bid',
      },
      {
        $set: {
          userMaxBidFare: nextUserMaxBidFare,
        },
      },
      {
        returnDocument: 'after',
        runValidators: true,
      },
    );

    if (!updatedRide) {
      throw new ApiError(409, 'Ride is not open for bid increases');
    }

    return serializeRideRealtime(updatedRide);
  }

  if (ride.pricingNegotiationMode !== 'user_increment_only') {
    throw new ApiError(409, 'Ride is not open for fare increases');
  }

  const nextFareIncreaseAt = ride.nextFareIncreaseAt ? new Date(ride.nextFareIncreaseAt) : null;
  if (nextFareIncreaseAt && nextFareIncreaseAt.getTime() > Date.now()) {
    throw new ApiError(409, 'Fare can be increased after the waiting time completes');
  }

  const currentFare = Math.max(0, Number(ride.fare || ride.baseFare || 0));
  const maxAllowedFare = Math.max(currentFare, Number(ride.bidCeilingMaxFare || ride.userMaxBidFare || currentFare));
  if (currentFare >= maxAllowedFare) {
    throw new ApiError(409, 'Fare is already at the configured ceiling');
  }

  const nextFare = Math.min(maxAllowedFare, currentFare + (safeSteps * safeStepAmount));
  const waitMinutes = Math.max(0, Math.round(Number(ride.fareIncreaseWaitMinutes || 0)));
  const updatedRide = await Ride.findOneAndUpdate(
    {
      _id: rideId,
      userId,
      status: RIDE_STATUS.SEARCHING,
      liveStatus: RIDE_LIVE_STATUS.SEARCHING,
      pricingNegotiationMode: 'user_increment_only',
    },
    {
      $set: {
        fare: nextFare,
        userMaxBidFare: nextFare,
        nextFareIncreaseAt: waitMinutes > 0 ? new Date(Date.now() + waitMinutes * 60 * 1000) : null,
      },
    },
    {
      returnDocument: 'after',
      runValidators: true,
    },
  );

  if (!updatedRide) {
    throw new ApiError(409, 'Ride is not open for fare increases');
  }

  // A counter-offer at or below the new fare is stale: the rider is already offering more.
  await RideBid.updateMany({ rideId, status: 'pending', kind: 'counter', bidFare: { $lte: nextFare } }, { $set: { status: 'expired' } });

  return serializeRideRealtime(updatedRide);
};

/// Converts a still-searching fixed-fare booking into a driver-bid bidding ride.
///
/// The rider app offers this on the finding screen when no captain has accepted
/// at the quoted price (e.g. after 60s on a parcel). It respects the same admin
/// bidding policy as a booking made with bidding, computes the bid bands from
/// the configured percentages, and re-dispatches so captains are re-offered the
/// trip with the bidding block. The caller re-runs dispatch
/// (`restartRideDispatchWithLatestFare`) and notifies the room.
export const enableRideBidding = async ({ rideId, userId, userMaxBidFare }) => {
  const ride = await Ride.findOne({
    _id: rideId,
    userId,
    status: RIDE_STATUS.SEARCHING,
    liveStatus: RIDE_LIVE_STATUS.SEARCHING,
    driverId: null,
  });

  if (!ride) {
    throw new ApiError(404, 'Active ride not found');
  }

  if (ride.bookingMode === 'bidding' || ride.pricingNegotiationMode === 'driver_bid') {
    // Already a bidding ride — nothing to convert.
    return serializeRideRealtime(ride);
  }

  const bidRideSettings = await getBidRideSettings();
  const primaryVehicle = ride.vehicleTypeId
    ? await Vehicle.findById(ride.vehicleTypeId).select('dispatch_type').lean()
    : null;
  const policy = await resolveBiddingPolicy({
    vehicle: primaryVehicle,
    serviceType: normalizeServiceType(ride.serviceType),
    distanceMeters: Number(ride.estimatedDistanceMeters || 0),
    bidSettings: bidRideSettings,
  });
  if (!policy.allowed) {
    throw new ApiError(400, 'Bidding is not available for this booking');
  }

  const baseFare = Math.max(0, Math.round(Number(ride.baseFare || ride.fare || 0)));
  const stepAmount = normalizeBidStepAmount(bidRideSettings.user_bidding_amount_increase_or_decrease);
  const range = resolveBidRideRange({ baseFare, bidStepAmount: stepAmount, settings: bidRideSettings });
  const ceiling = Math.min(range.userBidCeilingFare, range.driverBidCeilingFare);
  const userMax = clampBidAmountWithinRange({
    amount: userMaxBidFare,
    minFare: range.userBidFloorFare,
    maxFare: ceiling,
    baseFare,
    bidStepAmount: stepAmount,
  });

  const updatedRide = await Ride.findOneAndUpdate(
    {
      _id: rideId,
      userId,
      status: RIDE_STATUS.SEARCHING,
      liveStatus: RIDE_LIVE_STATUS.SEARCHING,
      driverId: null,
      bookingMode: { $ne: 'bidding' },
    },
    {
      $set: {
        bookingMode: 'bidding',
        pricingNegotiationMode: 'driver_bid',
        biddingStatus: 'open',
        bidStepAmount: stepAmount,
        bidFloorFare: range.driverBidFloorFare,
        userMaxBidFare: userMax,
        bidCeilingMaxFare: ceiling,
        fare: baseFare,
        nextFareIncreaseAt: null,
      },
    },
    { returnDocument: 'after', runValidators: true },
  );

  if (!updatedRide) {
    throw new ApiError(409, 'Ride is no longer open for bidding');
  }

  return serializeRideRealtime(updatedRide);
};

export const acceptRideBidAssignment = async ({ rideId, bidId, userId }) => {
  let lastError = null;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const session = await mongoose.startSession();

    try {
      session.startTransaction();

      const ride = await Ride.findOne({
        _id: rideId,
        userId,
        status: RIDE_STATUS.SEARCHING,
        liveStatus: RIDE_LIVE_STATUS.SEARCHING,
        $or: [{ bookingMode: 'bidding', biddingStatus: 'open' }, { 'driverCounter.enabled': true }],
        driverId: null,
      }).session(session);

      if (!ride) {
        throw new ApiError(409, 'Ride is no longer available for bid acceptance');
      }

      const bid = await RideBid.findOne({
        _id: bidId,
        rideId: ride._id,
        status: 'pending',
      }).session(session);

      if (!bid) {
        throw new ApiError(404, 'Bid not found');
      }

      // The rider raised the fare after this counter-offer: it is no longer an offer above it.
      if (bid.kind === 'counter' && Number(bid.bidFare) <= Number(ride.fare)) {
        await RideBid.updateOne({ _id: bid._id }, { $set: { status: 'expired' } }, { session });
        throw Object.assign(new ApiError(409, 'This offer is no longer above your fare'), { code: 'COUNTER_STALE' });
      }

      const driverVehicleFilter = await buildDriverVehicleAcceptFilter(ride);
      const driver = await Driver.findOne({
        _id: bid.driverId,
        isOnline: true,
        isOnRide: false,
        'wallet.isBlocked': { $ne: true },
        ...driverVehicleFilter,
      }).session(session);

      if (!driver) {
        throw new ApiError(409, 'Driver is unavailable to accept this bid');
      }

      const blockedDriverIds = await getDriverIdsBlockedByUpcomingScheduledRides([String(bid.driverId || '')], { session });
      if (blockedDriverIds.has(String(bid.driverId || ''))) {
        throw new ApiError(409, 'Driver is blocked from new rides within 30 minutes of a scheduled trip');
      }

      const conflictingScheduledRide = await findDriverConflictingScheduledRide({
        driverId: String(bid.driverId || ''),
        ride,
        excludeRideId: ride._id,
        session,
      });
      if (conflictingScheduledRide) {
        throw new ApiError(409, 'Driver already has another scheduled trip in a similar time range');
      }

      await ensureDriverWalletCanAcceptRide(driver, { session });

      ride.driverId = driver._id;
      ride.fare = Number(bid.bidFare || ride.fare || 0);
      ride.acceptedBidId = bid._id;
      ride.status = RIDE_STATUS.ACCEPTED;
      ride.liveStatus = RIDE_LIVE_STATUS.ACCEPTED;
      ride.biddingStatus = 'accepted';
      ride.acceptedAt = new Date();
      Object.assign(ride, driverLocationSeed(driver));
      driver.isOnRide = !isRideScheduledForFuture(ride);
      bid.status = 'accepted';

      await ride.save({ session });
      await driver.save({ session });
      await bid.save({ session });
      await RideBid.updateMany(
        {
          rideId: ride._id,
          _id: { $ne: bid._id },
          status: 'pending',
        },
        { status: 'rejected' },
        { session },
      );

      await session.commitTransaction();
      await syncDeliveryWithRide(ride);

      return ride;
    } catch (error) {
      lastError = error;
      await session.abortTransaction();

      const isTransient =
        typeof error?.hasErrorLabel === 'function' &&
        (error.hasErrorLabel('TransientTransactionError') || error.hasErrorLabel('UnknownTransactionCommitResult'));

      if (!isTransient || attempt === 2) {
        throw error;
      }
    } finally {
      session.endSession();
    }
  }

  throw lastError || new ApiError(500, 'Failed to accept ride bid');
};

export const submitRideFeedback = async ({ rideId, userId, rating, comment = '', tipAmount = 0 }) => {
  const numericRating = Number(rating);
  const numericTip = Number(tipAmount || 0);

  if (!Number.isInteger(numericRating) || numericRating < 1 || numericRating > 5) {
    throw new ApiError(400, 'rating must be an integer between 1 and 5');
  }

  if (!Number.isFinite(numericTip) || numericTip < 0) {
    throw new ApiError(400, 'tipAmount must be zero or greater');
  }

  const tipSettings = await getTipSettings();
  const tipsEnabled = String(tipSettings.enable_tips || '1') === '1';
  const minimumTipAmount = Number(tipSettings.min_tip_amount || 0);

  if (!tipsEnabled && numericTip > 0) {
    throw new ApiError(400, 'Tips are currently disabled');
  }

  if (
    tipsEnabled &&
    numericTip > 0 &&
    Number.isFinite(minimumTipAmount) &&
    minimumTipAmount > 0 &&
    numericTip < minimumTipAmount
  ) {
    throw new ApiError(400, `tipAmount must be at least ${minimumTipAmount}`);
  }

  const ride = await Ride.findOne({
    _id: rideId,
    userId,
    status: RIDE_STATUS.COMPLETED,
  });

  if (!ride) {
    throw new ApiError(404, 'Completed ride not found');
  }

  if (!ride.driverId) {
    throw new ApiError(409, 'Ride has no assigned driver');
  }

  if (ride.feedback?.submittedAt) {
    throw new ApiError(409, 'Feedback already submitted for this ride');
  }

  const driver = await Driver.findById(ride.driverId);

  if (!driver) {
    throw new ApiError(404, 'Driver not found');
  }

  ride.feedback = {
    rating: numericRating,
    comment: String(comment || '').trim(),
    tipAmount: numericTip,
    submittedAt: new Date(),
  };

  driver.ratingCount = Number(driver.ratingCount || 0) + 1;
  driver.totalRatingScore = Number(driver.totalRatingScore || 0) + numericRating;
  driver.rating = Number((driver.totalRatingScore / driver.ratingCount).toFixed(1));

  await Promise.all([ride.save(), driver.save()]);

  return populateRideRealtime(ride._id);
};


export const submitDriverRideFeedback = async ({ rideId, driverId, rating, comment = '' }) => {
  const numericRating = Number(rating);
  if (!Number.isFinite(numericRating) || numericRating < 1 || numericRating > 5) {
    throw new ApiError(400, 'Rating must be between 1 and 5');
  }

  const ride = await Ride.findOne({
    _id: rideId,
    driverId,
    status: RIDE_STATUS.COMPLETED,
  });

  if (!ride) {
    throw new ApiError(404, 'Completed ride not found for this driver');
  }

  if (ride.driverFeedback?.submittedAt) {
    throw new ApiError(409, 'Passenger rating already submitted for this ride');
  }

  const user = await User.findById(ride.userId);
  if (!user) {
    throw new ApiError(404, 'Passenger not found');
  }

  ride.driverFeedback = {
    rating: numericRating,
    comment: String(comment || '').trim(),
    submittedAt: new Date(),
  };

  user.ratingCount = Number(user.ratingCount || 0) + 1;
  user.totalRatingScore = Number(user.totalRatingScore || 0) + numericRating;
  user.rating = Number((user.totalRatingScore / user.ratingCount).toFixed(1));

  await Promise.all([ride.save(), user.save()]);

  return {
    rideId: String(ride._id),
    rating: user.rating,
    driverFeedback: ride.driverFeedback,
  };
};
