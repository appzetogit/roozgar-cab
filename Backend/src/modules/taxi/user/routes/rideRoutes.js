import { Router } from 'express';
import { asyncHandler } from '../../../../utils/asyncHandler.js';
import { authenticate } from '../../middlewares/authMiddleware.js';
import {
  availableDriversRateLimit,
  paymentOrderRateLimit,
  rideCreationRateLimit,
} from '../../middlewares/rateLimitMiddleware.js';
import {
  acceptRideBid,
  createRazorpayRideCompletionOrder,
  createRazorpayRideFareOrder,
  verifyRazorpayRideFare,
  cancelRide,
  createRazorpayRideTipOrder,
  createRide,
  quoteRide,
  getRideBids,
  getRideAppTipSettings,
  getRideBiddingSettings,
  getMyActiveRide,
  getMyScheduledRides,
  getRideById,
  listMyRides,
  listAvailableDrivers,
  payRideCompletionWithWallet,
  submitDriverFeedback,
  submitRideReview,
  updateRideBidCeiling,
  enableBidding,
  updateRideStatus,
  uploadParcelProof,
  verifyRazorpayRideCompletion,
  verifyRazorpayRideTip,
  quoteOutstationAdvance,
  createOutstationAdvanceOrder,
  verifyOutstationAdvance,
} from '../controllers/rideController.js';

export const rideRouter = Router();

rideRouter.post('/', authenticate(['user']), rideCreationRateLimit, asyncHandler(createRide));
rideRouter.post('/quote', authenticate(['user']), asyncHandler(quoteRide));
rideRouter.get('/', authenticate(['user', 'driver']), asyncHandler(listMyRides));
rideRouter.get('/app-settings/tip', asyncHandler(getRideAppTipSettings));
rideRouter.get('/app-settings/bidding', asyncHandler(getRideBiddingSettings));
// Outstation advance: what to pay up front, the payment, and its confirmation (before POST /rides).
rideRouter.post('/outstation/advance/quote', authenticate(['user']), asyncHandler(quoteOutstationAdvance));
rideRouter.post('/outstation/advance/order', authenticate(['user']), paymentOrderRateLimit, asyncHandler(createOutstationAdvanceOrder));
rideRouter.post('/outstation/advance/verify', authenticate(['user']), asyncHandler(verifyOutstationAdvance));
rideRouter.get('/available-drivers', availableDriversRateLimit, asyncHandler(listAvailableDrivers));
rideRouter.get('/active/me', authenticate(['user', 'driver']), asyncHandler(getMyActiveRide));
rideRouter.get('/scheduled/me', authenticate(['user']), asyncHandler(getMyScheduledRides));
rideRouter.patch('/:rideId/cancel', authenticate(['user']), asyncHandler(cancelRide));
rideRouter.get('/:rideId/bids', authenticate(['user']), asyncHandler(getRideBids));
rideRouter.patch('/:rideId/bids/ceiling', authenticate(['user']), asyncHandler(updateRideBidCeiling));
rideRouter.post('/:rideId/enable-bidding', authenticate(['user']), asyncHandler(enableBidding));
rideRouter.post('/:rideId/bids/:bidId/accept', authenticate(['user']), asyncHandler(acceptRideBid));
rideRouter.get('/:rideId', authenticate(['user', 'driver']), asyncHandler(getRideById));
rideRouter.patch('/:rideId/status', authenticate(['driver']), asyncHandler(updateRideStatus));
// Parcel handover photos. The delivery cannot start or complete without them.
rideRouter.post('/:rideId/parcel-proof', authenticate(['driver']), asyncHandler(uploadParcelProof));
rideRouter.post('/:rideId/complete-payment/razorpay/order', authenticate(['user']), paymentOrderRateLimit, asyncHandler(createRazorpayRideCompletionOrder));
rideRouter.post('/:rideId/complete-payment/razorpay/verify', authenticate(['user']), asyncHandler(verifyRazorpayRideCompletion));
rideRouter.post('/:rideId/complete-payment/wallet', authenticate(['user']), asyncHandler(payRideCompletionWithWallet));
// The rider pays a cash ride's fare online (Razorpay) instead of the driver's UPI.
rideRouter.post('/:rideId/fare-payment/razorpay/order', authenticate(['user']), paymentOrderRateLimit, asyncHandler(createRazorpayRideFareOrder));
rideRouter.post('/:rideId/fare-payment/razorpay/verify', authenticate(['user']), asyncHandler(verifyRazorpayRideFare));
rideRouter.post('/:rideId/tip/razorpay/order', authenticate(['user']), paymentOrderRateLimit, asyncHandler(createRazorpayRideTipOrder));
rideRouter.post('/:rideId/tip/razorpay/verify', authenticate(['user']), asyncHandler(verifyRazorpayRideTip));
rideRouter.patch('/:rideId/feedback', authenticate(['user']), asyncHandler(submitRideReview));
rideRouter.post('/:rideId/driver-feedback', authenticate(['driver']), asyncHandler(submitDriverFeedback));
