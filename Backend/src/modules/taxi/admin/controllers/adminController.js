import * as adminRideDetails from '../services/adminRideDetailService.js';
import * as ownerSubscriptionAdmin from '../services/ownerSubscriptionAdminService.js';
import { asyncHandler } from "../../../../utils/asyncHandler.js";
import * as adminService from "../services/adminService.js";
import { getPayment, listPayments } from '../../services/paymentLedgerService.js';
import { getSubscriberReport, getSubscriptionAnalytics } from '../../services/subscriberReportService.js';
import { buildPaymentInvoicePdf } from '../../services/invoiceService.js';
import { hasAdminPermission } from "../services/adminAccessService.js";
import * as landingContentService from "../services/landingContentService.js";
import * as websiteEnquiryService from "../services/websiteEnquiryService.js";
import ExcelJS from 'exceljs';
import { getPublicActivePaymentGateway } from '../../services/paymentGatewayService.js';
import { getOrLoadCachedValue, invalidateCachedPrefix, invalidateCachedValue } from '../../../../utils/cache.js';
import { getMailConfigStatus, sendEmail } from '../../services/mailService.js';
// Used ~40 times below but never imported: those paths threw ReferenceError
// instead of the intended 4xx.
import { ApiError } from '../../../../utils/ApiError.js';
import { uploadDataUrl } from '../../../../utils/fileUpload.js';

const PUBLIC_BOOTSTRAP_CACHE_TTL_MS = 30_000;
// These three public config caches all have a 30s TTL, and every one of them is
// derived from data the admin panel edits. Without invalidation a save lands in
// Mongo but the panel's refetch — and the app bootstrap the mobile clients read —
// keep serving the old value, so the edit looks like it silently failed.
//
// app_bootstrap aggregates BOTH app modules and several general-settings
// categories, so a write to either has to clear it too. That is why all writers
// call the same helper rather than clearing just their own key.
const APP_MODULES_CACHE_PREFIX = 'cache:public:app_modules:';
const GENERAL_SETTINGS_CACHE_PREFIX = 'cache:public:general_settings:';
const APP_BOOTSTRAP_CACHE_KEY = 'cache:public:app_bootstrap';

const invalidatePublicConfigCaches = async () => {
  await Promise.all([
    invalidateCachedPrefix(APP_MODULES_CACHE_PREFIX),
    invalidateCachedPrefix(GENERAL_SETTINGS_CACHE_PREFIX),
    invalidateCachedValue(APP_BOOTSTRAP_CACHE_KEY),
  ]);
};

const ok = (res, data, extra = {}) =>
  res.json({ success: true, data, ...extra });

















const sendFile = async (res, filename, reportData, format) => {
  const { headers, rows } = reportData;

  if (format === 'csv') {
    const content = adminService.csvFromRows(headers, rows);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}.csv"`);
    res.send(content);
  } else {
    // Generate real Excel file
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet('Report');

    // Add headers
    worksheet.addRow(headers.map(h => String(h).toUpperCase()));
    
    // Add rows
    rows.forEach(row => {
      worksheet.addRow(headers.map(h => row[h]));
    });

    // Style the header row
    worksheet.getRow(1).font = { bold: true };
    worksheet.getRow(1).fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFE0E0E0' }
    };

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}.xlsx"`);
    
    await workbook.xlsx.write(res);
    res.end();
  }
};

export const getAdminStatus = asyncHandler(async (_req, res) =>
  ok(res, await adminService.getAdminModuleInfo()),
);
export const loginAdmin = asyncHandler(async (req, res) =>
  ok(res, await adminService.loginAdmin({ ...req.body, ip: req.ip || '' })),
);
export const forgotPassword = asyncHandler(async (req, res) =>
  ok(res, await adminService.forgotPassword(req.body.email)),
);
export const verifyResetOtp = asyncHandler(async (req, res) =>
  ok(res, await adminService.verifyResetOtp(req.body)),
);
export const resetPassword = asyncHandler(async (req, res) =>
  ok(res, await adminService.resetPassword(req.body)),
);
export const getAdmins = asyncHandler(async (req, res) =>
  ok(res, { results: await adminService.listAdmins(req.auth?.admin) }),
);
export const getAdminPermissions = asyncHandler(async (_req, res) =>
  ok(res, { results: await adminService.listAdminPermissions() }),
);
export const createAdminAccount = asyncHandler(async (req, res) =>
  ok(res, await adminService.createAdminAccount(req.auth?.admin, req.body)),
);
export const updateAdminAccount = asyncHandler(async (req, res) =>
  ok(res, await adminService.updateAdminAccount(req.auth?.admin, req.params.id, req.body)),
);
export const getAdminActivitySummary = asyncHandler(async (req, res) =>
  ok(res, await adminService.getAdminActivitySummary(req.auth?.admin)),
);
export const deleteAdminAccount = asyncHandler(async (req, res) => {
  await adminService.deleteAdminAccount(req.auth?.admin, req.params.id);
  ok(res, { deleted: true });
});

export const getUsers = asyncHandler(async (req, res) =>
  ok(res, await adminService.listUsers(req.query)),
);
export const getEmployees = asyncHandler(async (req, res) =>
  ok(res, await adminService.listEmployees(req.query, req.auth?.admin)),
);
export const bulkImportUsers = asyncHandler(async (req, res) =>
  ok(res, await adminService.bulkImportUsers(req.body)),
);
export const bulkImportDrivers = asyncHandler(async (req, res) =>
  ok(res, await adminService.bulkImportDrivers(req.body)),
);
export const createUser = asyncHandler(async (req, res) =>
  ok(res, await adminService.createUser(req.body)),
);
export const updateUser = asyncHandler(async (req, res) =>
  ok(res, await adminService.updateUser(req.params.id, req.body)),
);
export const getUser = asyncHandler(async (req, res) =>
  ok(res, await adminService.getUserById(req.params.id)),
);
export const createEmployee = asyncHandler(async (req, res) =>
  ok(res, await adminService.createEmployee(req.body, req.auth?.admin)),
);
export const updateEmployee = asyncHandler(async (req, res) =>
  ok(res, await adminService.updateEmployee(req.params.id, req.body, req.auth?.admin)),
);
export const getEmployee = asyncHandler(async (req, res) =>
  ok(res, await adminService.getEmployeeById(req.params.id, req.auth?.admin)),
);
export const deleteUser = asyncHandler(async (req, res) => {
  await adminService.deleteUser(req.params.id);
  ok(res, { deleted: true });
});

export const getDeletedUsers = asyncHandler(async (req, res) =>
  ok(res, await adminService.listDeletedUsers(req.query)),
);

export const restoreDeletedUser = asyncHandler(async (req, res) =>
  ok(res, await adminService.restoreDeletedUser(req.params.id)),
);

export const permanentlyDeleteDeletedUser = asyncHandler(async (req, res) => {
  await adminService.permanentlyDeleteDeletedUser(req.params.id);
  ok(res, { deleted: true });
});

export const getUserDeletionRequests = asyncHandler(async (req, res) =>
  ok(res, await adminService.listUserDeletionRequests(req.query)),
);

export const approveUserDeletionRequest = asyncHandler(async (req, res) =>
  ok(
    res,
    await adminService.approveUserDeletionRequest(req.params.id, req.auth?.sub),
  ),
);

export const rejectUserDeletionRequest = asyncHandler(async (req, res) =>
  ok(
    res,
    await adminService.rejectUserDeletionRequest(
      req.params.id,
      req.body,
      req.auth?.sub,
    ),
  ),
);

export const getUserRequests = asyncHandler(async (req, res) =>
  ok(res, await adminService.listUserRequests(req.params.id)),
);

export const getUserWalletHistory = asyncHandler(async (req, res) =>
  ok(res, await adminService.listUserWalletHistory(req.params.id)),
);

export const adjustUserWallet = asyncHandler(async (req, res) =>
  ok(res, await adminService.adjustUserWallet(req.params.id, req.body)),
);

export const getDrivers = asyncHandler(async (req, res) => {
  ok(res, await adminService.listDrivers(req.query, req.auth?.admin));
});

export const getDriverRatings = asyncHandler(async (req, res) =>
  ok(res, await adminService.listDriverRatings(req.query)),
);

export const getDriverRatingDetail = asyncHandler(async (req, res) =>
  ok(res, await adminService.getDriverRatingDetail(req.params.id)),
);

export const listDriverWalletHistory = asyncHandler(async (req, res) =>
  ok(res, await adminService.listDriverWalletHistory(req.params.id)),
);

export const adjustOwnerWallet = asyncHandler(async (req, res) =>
  ok(res, await adminService.adjustOwnerWallet(req.params.id, req.body)),
);

export const listOwnerWalletHistory = asyncHandler(async (req, res) =>
  ok(res, await adminService.listOwnerWalletHistory(req.params.id)),
);

export const getNegativeBalanceDrivers = asyncHandler(async (req, res) =>
  ok(res, await adminService.listNegativeBalanceDrivers(req.query)),
);

export const getDriverWithdrawalSummaries = asyncHandler(async (req, res) =>
  ok(res, await adminService.listDriverWithdrawalSummaries(req.query)),
);

export const getDriverWithdrawals = asyncHandler(async (req, res) =>
  ok(
    res,
    await adminService.listDriverWithdrawals({
      driverId: req.params.id,
      page: req.query.page,
      limit: req.query.limit,
    }),
  ),
);

export const getDriverWithdrawalContextByRequestId = asyncHandler(async (req, res) =>
  ok(
    res,
    await adminService.getDriverWithdrawalContextByRequestId({
      requestId: req.params.requestId,
      page: req.query.page,
      limit: req.query.limit,
    }),
  ),
);

export const approveDriverWithdrawalRequest = asyncHandler(async (req, res) =>
  ok(res, await adminService.approveDriverWithdrawalRequest(req.params.requestId, req.auth?.sub)),
);

export const rejectDriverWithdrawalRequest = asyncHandler(async (req, res) =>
  ok(res, await adminService.rejectDriverWithdrawalRequest(req.params.requestId)),
);


export const getDeletedDrivers = asyncHandler(async (req, res) =>
  ok(res, await adminService.listDeletedDrivers(req.query)),
);

export const restoreDeletedDriver = asyncHandler(async (req, res) =>
  ok(res, await adminService.restoreDeletedDriver(req.params.id)),
);

export const permanentlyDeleteDeletedDriver = asyncHandler(async (req, res) => {
  await adminService.permanentlyDeleteDeletedDriver(req.params.id);
  ok(res, { deleted: true });
});

export const getDriverDeletionRequests = asyncHandler(async (req, res) =>
  ok(res, await adminService.listDriverDeletionRequests(req.query)),
);

export const approveDriverDeletionRequest = asyncHandler(async (req, res) =>
  ok(
    res,
    await adminService.approveDriverDeletionRequest(req.params.id, req.auth?.sub),
  ),
);

export const rejectDriverDeletionRequest = asyncHandler(async (req, res) =>
  ok(
    res,
    await adminService.rejectDriverDeletionRequest(
      req.params.id,
      req.body,
      req.auth?.sub,
    ),
  ),
);

export const createDriver = asyncHandler(async (req, res) =>
  ok(res, await adminService.createDriver(req.body, req.auth?.admin)),
);
export const getDriver = asyncHandler(async (req, res) =>
  ok(res, await adminService.getDriverById(req.params.id, req.auth?.admin)),
);
export const getDriverProfile = asyncHandler(async (req, res) =>
  ok(res, await adminService.getDriverProfile(req.params.id)),
);
export const updateDriver = asyncHandler(async (req, res) =>
  ok(res, await adminService.updateDriver(req.params.id, req.body, req.auth?.admin)),
);
export const updateDriverPassword = asyncHandler(async (req, res) =>
  ok(
    res,
    await adminService.updateDriverPassword(req.params.id, req.body.password),
  ),
);
export const deleteDriver = asyncHandler(async (req, res) => {
  await adminService.deleteDriver(req.params.id);
  ok(res, { deleted: true });
});

export const adjustDriverWallet = asyncHandler(async (req, res) =>
  ok(res, await adminService.adjustDriverWallet(req.params.id, req.body)),
);

export const getSubscriptionPlans = asyncHandler(async (_req, res) =>
  ok(res, { results: await adminService.listSubscriptionPlans() }),
);
export const createSubscriptionPlan = asyncHandler(async (req, res) =>
  ok(res, await adminService.createSubscriptionPlan(req.body)),
);
export const updateSubscriptionPlan = asyncHandler(async (req, res) =>
  ok(res, await adminService.updateSubscriptionPlan(req.params.id, req.body)),
);
export const deleteSubscriptionPlan = asyncHandler(async (req, res) =>
  ok(res, await adminService.deleteSubscriptionPlan(req.params.id)),
);
export const getDriverSubscriptionPayments = asyncHandler(async (req, res) =>
  ok(res, await adminService.listDriverSubscriptionPayments(req.query)),
);
export const getOwnerPlans = asyncHandler(async (_req, res) =>
  ok(res, { results: await ownerSubscriptionAdmin.listOwnerPlansAdmin() }),
);
export const createOwnerPlan = asyncHandler(async (req, res) =>
  ok(res, await ownerSubscriptionAdmin.createOwnerPlan(req.body)),
);
export const updateOwnerPlan = asyncHandler(async (req, res) =>
  ok(res, await ownerSubscriptionAdmin.updateOwnerPlan(req.params.id, req.body)),
);
export const deleteOwnerPlan = asyncHandler(async (req, res) =>
  ok(res, await ownerSubscriptionAdmin.deleteOwnerPlan(req.params.id)),
);
export const getOwnerSubscriptionPayments = asyncHandler(async (req, res) =>
  ok(res, await ownerSubscriptionAdmin.listOwnerSubscriptionPayments(req.query)),
);
export const getOwnerBillingOverview = asyncHandler(async (_req, res) =>
  ok(res, await ownerSubscriptionAdmin.listOwnerBillingOverview()),
);
export const grantOwnerSubscriptionPlan = asyncHandler(async (req, res) =>
  ok(res, await ownerSubscriptionAdmin.grantOwnerPlan(req.body)),
);
export const setOwnerBillingModeAdmin = asyncHandler(async (req, res) =>
  ok(res, await ownerSubscriptionAdmin.setOwnerMode(req.params.id, req.body?.mode)),
);
export const getOwnerCommission = asyncHandler(async (_req, res) =>
  ok(res, await ownerSubscriptionAdmin.getOwnerCommissionSummary()),
);
export const setOwnerCommission = asyncHandler(async (req, res) =>
  ok(res, await ownerSubscriptionAdmin.applyOwnerCommission(req.body)),
);
export const getRideFullDetails = asyncHandler(async (req, res) =>
  ok(res, await adminRideDetails.getAdminRideDetails(req.params.id)),
);
export const getCustomerSubscriptionPlans = asyncHandler(async (_req, res) =>
  ok(res, { results: await adminService.listCustomerSubscriptionPlans() }),
);
export const createCustomerSubscriptionPlan = asyncHandler(async (req, res) =>
  ok(res, await adminService.createCustomerSubscriptionPlan(req.body)),
);
export const getUserSubscriptions = asyncHandler(async (req, res) =>
  ok(res, await adminService.listUserSubscriptionsByUserId(req.params.id)),
);

export const getSubscriptionSettings = asyncHandler(async (_req, res) =>
  ok(res, await adminService.getSubscriptionSettings()),
);
export const updateSubscriptionSettings = asyncHandler(async (req, res) =>
  ok(res, await adminService.updateSubscriptionSettings(req.body)),
);

export const getReferralSettings = asyncHandler(async (req, res) =>
  ok(res, await adminService.getReferralSettings(req.params.type)),
);

export const updateReferralSettings = asyncHandler(async (req, res) =>
  ok(res, await adminService.updateReferralSettings(req.params.type, req.body)),
);

export const getReferralDashboard = asyncHandler(async (_req, res) =>
  ok(res, await adminService.getReferralDashboard()),
);

export const getServiceLocations = asyncHandler(async (req, res) =>
  ok(res, await adminService.listServiceLocations(req.auth?.admin)),
);
export const getCountries = asyncHandler(async (_req, res) =>
  ok(res, { results: await adminService.listCountries() }),
);
export const createServiceLocation = asyncHandler(async (req, res) =>
  ok(res, await adminService.createServiceLocation(req.body, req.auth?.admin)),
);
export const updateServiceLocation = asyncHandler(async (req, res) =>
  ok(res, await adminService.updateServiceLocation(req.params.id, req.body, req.auth?.admin)),
);
export const deleteServiceLocation = asyncHandler(async (req, res) => {
  await adminService.deleteServiceLocation(req.params.id, req.auth?.admin);
  ok(res, { deleted: true });
});
export const getNearbyServiceLocations = asyncHandler(async (req, res) =>
  ok(res, {
    results: await adminService.listNearbyServiceLocations(req.query),
  }),
);
export const getRideModules = asyncHandler(async (_req, res) =>
  ok(res, await adminService.listRideModules()),
);
export const getOngoingRides = asyncHandler(async (req, res) =>
  ok(res, await adminService.listOngoingRides(req.query)),
);
export const getRideRequests = asyncHandler(async (req, res) =>
  ok(res, await adminService.listRideRequests(req.query)),
);
export const getAssignableDrivers = asyncHandler(async (req, res) =>
  ok(res, await adminService.listAssignableDriversForRide(req.params.id, req.auth?.admin)),
);
export const assignRideDriver = asyncHandler(async (req, res) =>
  ok(res, await adminService.assignDriverToRideAsAdmin(req.params.id, req.body || {}, req.auth?.admin)),
);
export const cancelRideRequest = asyncHandler(async (req, res) =>
  ok(res, await adminService.cancelRideRequestAsAdmin(req.params.id, req.body || {}, req.auth?.admin)),
);
export const deleteRideRequest = asyncHandler(async (req, res) =>
  ok(res, await adminService.deleteRideRequestAsAdmin(req.params.id, req.auth?.admin)),
);
export const getDeliveries = asyncHandler(async (req, res) =>
  ok(res, await adminService.listDeliveries(req.query)),
);
export const getIntercityTrips = asyncHandler(async (req, res) =>
  ok(res, await adminService.listIntercityTrips(req.query)),
);
export const deleteOngoingRide = asyncHandler(async (req, res) =>
  ok(res, await adminService.deleteOngoingRide(req.params.id)),
);
export const getVehicleTypes = asyncHandler(async (req, res) =>
  ok(res, await adminService.listVehicleTypes(req.query)),
);
export const getVehicleTypeCatalog = asyncHandler(async (_req, res) =>
  ok(res, await adminService.listVehicleCatalog()),
);
export const getVehicleTypeById = asyncHandler(async (req, res) =>
  ok(res, await adminService.getVehicleTypeById(req.params.id)),
);
export const getPublicVehicleTypeCatalog = asyncHandler(async (_req, res) =>
  ok(res, await adminService.listPublicVehicleCatalog()),
);
export const getVehiclePreferenceOptions = asyncHandler(async (_req, res) =>
  ok(res, await adminService.listVehiclePreferences()),
);
export const createVehicleType = asyncHandler(async (req, res) =>
  ok(res, await adminService.createVehicleType(req.body)),
);
export const updateVehicleType = asyncHandler(async (req, res) =>
  ok(res, await adminService.updateVehicleType(req.params.id, req.body)),
);
export const deleteVehicleType = asyncHandler(async (req, res) => {
  await adminService.deleteVehicleType(req.params.id);
  ok(res, { deleted: true });
});

export const getOwners = asyncHandler(async (req, res) =>
  ok(res, { results: await adminService.listOwners(req.query, req.auth?.admin) }),
);
export const getOwner = asyncHandler(async (req, res) =>
  ok(res, await adminService.getOwnerById(req.params.id, req.auth?.admin)),
);
export const createOwner = asyncHandler(async (req, res) =>
  ok(res, await adminService.createOwner(req.body)),
);
export const updateOwner = asyncHandler(async (req, res) =>
  ok(res, await adminService.updateOwner(req.params.id, req.body)),
);
export const approveOwner = asyncHandler(async (req, res) =>
  ok(res, await adminService.approveOwner(req.params.id, req.body)),
);
export const approveOwnerSignupFromDriver = asyncHandler(async (req, res) =>
  ok(res, await adminService.approveOwnerSignupFromDriver(req.params.driverId)),
);
export const deleteOwner = asyncHandler(async (req, res) => {
  await adminService.deleteOwner(req.params.id);
  ok(res, { deleted: true });
});

export const getFleetVehicles = asyncHandler(async (_req, res) =>
  ok(res, await adminService.listFleetVehicles()),
);
export const createFleetVehicle = asyncHandler(async (req, res) =>
  ok(res, await adminService.createFleetVehicle(req.body)),
);
export const updateFleetVehicle = asyncHandler(async (req, res) =>
  ok(res, await adminService.updateFleetVehicle(req.params.id, req.body)),
);
export const deleteFleetVehicle = asyncHandler(async (req, res) => {
  await adminService.deleteFleetVehicle(req.params.id);
  ok(res, { deleted: true });
});

export const getOwnerBookings = asyncHandler(async (_req, res) =>
  ok(res, { results: await adminService.listOwnerBookings() }),
);
export const createOwnerBooking = asyncHandler(async (req, res) =>
  ok(res, await adminService.createOwnerBooking(req.body)),
);
export const updateOwnerBooking = asyncHandler(async (req, res) =>
  ok(res, await adminService.updateOwnerBooking(req.params.id, req.body)),
);
export const deleteOwnerBooking = asyncHandler(async (req, res) => {
  await adminService.deleteOwnerBooking(req.params.id);
  ok(res, { deleted: true });
});

export const getDashboardData = asyncHandler(async (_req, res) =>
  ok(res, await adminService.getDashboardData()),
);
export const getOwnerDashboardData = asyncHandler(async (_req, res) =>
  ok(res, await adminService.getOwnerDashboardData()),
);
export const getOverallEarnings = asyncHandler(async (_req, res) =>
  ok(res, await adminService.getOverallEarnings()),
);
export const getAdminEarnings = asyncHandler(async (req, res) =>
  ok(res, await adminService.getAdminEarnings(req.query)),
);
/// The rows behind one Admin Earnings card (?metric=...).
export const getAdminEarningDetails = asyncHandler(async (req, res) =>
  ok(res, await adminService.getAdminEarningDetails(req.query)),
);
export const getTodayEarnings = asyncHandler(async (_req, res) =>
  ok(res, await adminService.getTodayEarnings()),
);
export const getCancelChart = asyncHandler(async (_req, res) =>
  ok(res, await adminService.getCancelChart()),
);
export const getWithdrawals = asyncHandler(async (_req, res) =>
  ok(res, { results: await adminService.listWithdrawals() }),
);

export const getZones = asyncHandler(async (req, res) =>
  ok(res, { results: await adminService.listZones(req.auth?.admin) }),
);
export const createZone = asyncHandler(async (req, res) =>
  ok(res, await adminService.createZone(req.body, req.auth?.admin)),
);
export const updateZone = asyncHandler(async (req, res) =>
  ok(res, await adminService.updateZone(req.params.id, req.body, req.auth?.admin)),
);
export const deleteZone = asyncHandler(async (req, res) => {
  await adminService.deleteZone(req.params.id, req.auth?.admin);
  ok(res, { deleted: true });
});
export const toggleZoneStatus = asyncHandler(async (req, res) =>
  ok(res, await adminService.toggleZoneStatus(req.params.id, req.auth?.admin)),
);

export const getSetPrices = asyncHandler(async (req, res) => {
  const data = await adminService.listSetPrices(req.query || {}, req.auth?.admin);
  res.json({ success: true, ...data });
});
export const getSetPriceById = asyncHandler(async (req, res) =>
  ok(res, await adminService.getSetPriceById(req.params.id, req.auth?.admin)),
);
export const createSetPrice = asyncHandler(async (req, res) =>
  ok(res, await adminService.createSetPrice(req.body, req.auth?.admin)),
);
export const updateSetPrice = asyncHandler(async (req, res) =>
  ok(res, await adminService.updateSetPrice(req.params.id, req.body, req.auth?.admin)),
);
export const deleteSetPrice = asyncHandler(async (req, res) => {
  await adminService.deleteSetPrice(req.params.id, req.auth?.admin);
  ok(res, { deleted: true });
});

export const getAirports = asyncHandler(async (req, res) =>
  ok(res, { airports: await adminService.listAirports(req.auth?.admin) }),
);
export const createAirport = asyncHandler(async (req, res) =>
  ok(res, await adminService.createAirport(req.body, req.auth?.admin)),
);
export const updateAirport = asyncHandler(async (req, res) =>
  ok(res, await adminService.updateAirport(req.params.id, req.body, req.auth?.admin)),
);
export const deleteAirport = asyncHandler(async (req, res) => {
  await adminService.deleteAirport(req.params.id, req.auth?.admin);
  ok(res, { deleted: true });
});

export const getPoolingRoutes = asyncHandler(async (_req, res) =>
  ok(res, { results: await adminService.listPoolingRoutes() }),
);
export const createPoolingRoute = asyncHandler(async (req, res) =>
  ok(res, await adminService.createPoolingRoute(req.body)),
);
export const updatePoolingRoute = asyncHandler(async (req, res) =>
  ok(res, await adminService.updatePoolingRoute(req.params.id, req.body)),
);
export const deletePoolingRoute = asyncHandler(async (req, res) => {
  await adminService.deletePoolingRoute(req.params.id);
  ok(res, { deleted: true });
});








export const getGoodsTypes = asyncHandler(async (_req, res) =>
  res.json(await adminService.listGoodsTypes()),
);
export const createGoodsType = asyncHandler(async (req, res) =>
  ok(res, await adminService.createGoodsType(req.body)),
);
export const updateGoodsType = asyncHandler(async (req, res) =>
  ok(res, await adminService.updateGoodsType(req.params.id, req.body)),
);
export const deleteGoodsType = asyncHandler(async (req, res) => {
  await adminService.deleteGoodsType(req.params.id);
  ok(res, { deleted: true });
});

export const getRentalPackageTypes = asyncHandler(async (req, res) =>
  ok(res, { rental_packages: await adminService.listRentalPackageTypes(req.auth?.admin) }),
);
export const createRentalPackageType = asyncHandler(async (req, res) =>
  ok(res, await adminService.createRentalPackageType(req.body, req.auth?.admin)),
);
export const updateRentalPackageType = asyncHandler(async (req, res) =>
  ok(res, await adminService.updateRentalPackageType(req.params.id, req.body, req.auth?.admin)),
);
export const deleteRentalPackageType = asyncHandler(async (req, res) => {
  await adminService.deleteRentalPackageType(req.params.id, req.auth?.admin);
  ok(res, { deleted: true });
});


export const getOwnerNeededDocuments = asyncHandler(async (_req, res) =>
  ok(res, { results: await adminService.listOwnerNeededDocuments() }),
);
export const getDriverNeededDocuments = asyncHandler(async (req, res) =>
  ok(res, {
    results: await adminService.listDriverNeededDocuments({
      templateType: req.query?.template_type || 'document',
      includeFields: String(req.query?.template_type || 'document').trim().toLowerCase() !== 'vehicle_field',
    }),
  }),
);
export const getDriverNeededDocument = asyncHandler(async (req, res) =>
  ok(res, await adminService.getDriverNeededDocumentById(req.params.id)),
);
export const createDriverNeededDocument = asyncHandler(async (req, res) =>
  ok(res, await adminService.createDriverNeededDocument(req.body)),
);
export const updateDriverNeededDocument = asyncHandler(async (req, res) =>
  ok(res, await adminService.updateDriverNeededDocument(req.params.id, req.body)),
);
export const deleteDriverNeededDocument = asyncHandler(async (req, res) => {
  await adminService.deleteDriverNeededDocument(req.params.id);
  ok(res, { deleted: true });
});
export const getReferralTranslations = asyncHandler(async (_req, res) =>
  ok(res, { results: await adminService.listReferralTranslations() }),
);
export const updateReferralTranslation = asyncHandler(async (req, res) =>
  ok(res, await adminService.updateReferralTranslation(req.params.languageCode, req.body)),
);
export const createOwnerNeededDocument = asyncHandler(async (req, res) =>
  ok(res, await adminService.createOwnerNeededDocument(req.body)),
);
export const updateOwnerNeededDocument = asyncHandler(async (req, res) =>
  ok(
    res,
    await adminService.updateOwnerNeededDocument(req.params.id, req.body),
  ),
);
export const deleteOwnerNeededDocument = asyncHandler(async (req, res) => {
  await adminService.deleteOwnerNeededDocument(req.params.id);
  ok(res, { deleted: true });
});

export const getLanguages = asyncHandler(async (_req, res) => {
  const items = await adminService.listLanguages();
  res.json({ success: true, paginator: { data: items }, results: items });
});
export const updateLanguageStatus = asyncHandler(async (req, res) =>
  ok(res, await adminService.updateLanguageStatus(req.params.id, req.body)),
);
export const deleteLanguage = asyncHandler(async (req, res) => {
  await adminService.deleteLanguage(req.params.id);
  ok(res, { deleted: true });
});

export const getPreferences = asyncHandler(async (_req, res) => {
  const items = await adminService.listPreferences();
  res.json({ success: true, paginator: { data: items }, results: items });
});
export const createPreference = asyncHandler(async (req, res) =>
  ok(res, await adminService.createPreference(req.body)),
);
export const updatePreferenceStatus = asyncHandler(async (req, res) =>
  ok(res, await adminService.updatePreferenceStatus(req.params.id, req.body)),
);
export const deletePreference = asyncHandler(async (req, res) => {
  await adminService.deletePreference(req.params.id);
  ok(res, { deleted: true });
});

export const getRoles = asyncHandler(async (_req, res) =>
  ok(res, { results: await adminService.listRoles() }),
);
export const createRole = asyncHandler(async (req, res) =>
  ok(res, await adminService.createRole(req.body)),
);
export const deleteRole = asyncHandler(async (req, res) => {
  await adminService.deleteRole(req.params.id);
  ok(res, { deleted: true });
});

export const getAppModules = asyncHandler(async (req, res) => {
  const cacheKey = `cache:public:app_modules:${JSON.stringify(req.query || {})}`;
  const data = await getOrLoadCachedValue(
    cacheKey,
    {
      ttlMs: PUBLIC_BOOTSTRAP_CACHE_TTL_MS,
      load: () => adminService.listAppModules(req.query),
    },
  );

  ok(res, data);
});
export const createAppModule = asyncHandler(async (req, res) => {
  const result = await adminService.createAppModule(req.body);
  await invalidatePublicConfigCaches();
  ok(res, result);
});
export const updateAppModule = asyncHandler(async (req, res) => {
  const result = await adminService.updateAppModule(req.params.id, req.body);
  await invalidatePublicConfigCaches();
  ok(res, result);
});
export const deleteAppModule = asyncHandler(async (req, res) => {
  await adminService.deleteAppModule(req.params.id);
  await invalidatePublicConfigCaches();
  ok(res, { deleted: true });
});

export const getNotificationChannels = asyncHandler(async (_req, res) =>
  ok(res, { results: await adminService.listNotificationChannels() }),
);
export const toggleChannelPush = asyncHandler(async (req, res) =>
  ok(
    res,
    await adminService.updateNotificationChannelField(
      req.params.id,
      "push_notification",
      req.body.push_notification,
    ),
  ),
);
export const toggleChannelMail = asyncHandler(async (req, res) =>
  ok(
    res,
    await adminService.updateNotificationChannelField(
      req.params.id,
      "mail",
      req.body.mail,
    ),
  ),
);

export const getPaymentGateways = asyncHandler(async (_req, res) =>
  ok(res, { results: await adminService.listPaymentGateways() }),
);
export const getPaymentMethods = asyncHandler(async (_req, res) =>
  ok(res, { results: await adminService.listPaymentMethods() }),
);
export const createPaymentMethod = asyncHandler(async (req, res) =>
  ok(res, await adminService.createPaymentMethod(req.body)),
);
export const updatePaymentMethod = asyncHandler(async (req, res) =>
  ok(res, await adminService.updatePaymentMethod(req.params.id, req.body)),
);
export const deletePaymentMethod = asyncHandler(async (req, res) => {
  await adminService.deletePaymentMethod(req.params.id);
  ok(res, { deleted: true });
});
export const getPaymentSettings = asyncHandler(async (_req, res) =>
  ok(res, await adminService.getPaymentSettings()),
);
export const updatePaymentSettings = asyncHandler(async (req, res) =>
  ok(res, await adminService.updatePaymentSettings(req.body)),
);

export const getSmsSettings = asyncHandler(async (_req, res) =>
  ok(res, await adminService.getSMSSettings()),
);
export const updateSmsSettings = asyncHandler(async (req, res) =>
  ok(res, await adminService.updateSMSSettings(req.body)),
);

export const getFirebaseSettings = asyncHandler(async (_req, res) =>
  ok(res, { settings: await adminService.getFirebaseSettings() }),
);
export const updateFirebaseSettings = asyncHandler(async (req, res) =>
  ok(res, { settings: await adminService.updateFirebaseSettings(req.body) }),
);

export const getMapSettings = asyncHandler(async (_req, res) =>
  ok(res, { settings: await adminService.getMapSettings() }),
);
export const updateMapSettings = asyncHandler(async (req, res) =>
  ok(res, { settings: await adminService.updateMapSettings(req.body) }),
);

export const getMailSettings = asyncHandler(async (_req, res) =>
  ok(res, { settings: await adminService.getMailSettings() }),
);
export const updateMailSettings = asyncHandler(async (req, res) =>
  ok(res, { settings: await adminService.updateMailSettings(req.body) }),
);

/**
 * Sends a real message using whatever SMTP is currently saved, so the panel can
 * prove the credentials work. The previous "Send Test Mail" button only waited
 * 1.2s in the browser and always reported success.
 */
export const sendTestMail = asyncHandler(async (req, res) => {
  const status = await getMailConfigStatus();

  if (!status.configured) {
    throw new ApiError(400, `SMTP is not configured: missing ${status.missing.join(', ')}`);
  }

  const to = String(req.body?.to || '').trim() || req.auth?.email;

  if (!to) {
    throw new ApiError(400, 'A recipient address is required');
  }

  try {
    await sendEmail({
      to,
      subject: 'Roozgar Cab SMTP test',
      text: `This is a test message from the Roozgar Cab admin panel.

SMTP host: ${status.host}:${status.port}
If you received this, outgoing mail works.`,
    });
  } catch (error) {
    // Surface the SMTP reason — this endpoint is admin-only and the whole point
    // is to diagnose credentials.
    throw new ApiError(502, `SMTP rejected the message: ${error.message}`);
  }

  ok(res, { sent: true, to, host: status.host, port: status.port });
});

export const getRechargeApiSettings = asyncHandler(async (_req, res) =>
  ok(res, await adminService.getRechargeApiSettings()),
);
export const updateRechargeApiSettings = asyncHandler(async (req, res) =>
  ok(res, await adminService.updateRechargeApiSettings(req.body)),
);
export const generateRechargeApiToken = asyncHandler(async (_req, res) =>
  ok(res, await adminService.generateRechargeApiToken()),
);
export const runRechargeApiTest = asyncHandler(async (_req, res) =>
  ok(res, await adminService.runRechargeApiTest()),
);

export const getUserOnboarding = asyncHandler(async (_req, res) =>
  res.json({
    success: true,
    results: await adminService.listOnboardingScreens("user"),
  }),
);
export const getDriverOnboarding = asyncHandler(async (_req, res) =>
  res.json({
    success: true,
    results: await adminService.listOnboardingScreens("driver"),
  }),
);
export const getOwnerOnboarding = asyncHandler(async (_req, res) =>
  res.json({
    success: true,
    results: await adminService.listOnboardingScreens("owner"),
  }),
);
export const createOnboardingScreen = asyncHandler(async (req, res) =>
  ok(res, await adminService.createOnboardingScreen(req.body)),
);
export const updateOnboardingScreen = asyncHandler(async (req, res) =>
  ok(res, await adminService.updateOnboardingScreen(req.params.id, req.body)),
);
export const deleteOnboardingScreen = asyncHandler(async (req, res) =>
  ok(res, await adminService.deleteOnboardingScreen(req.params.id)),
);

export const downloadUserReport = asyncHandler(async (req, res) => {
  const format = req.query.file_format || 'csv';
  const data = await adminService.buildUserReport(req.query);
  await sendFile(res, "user-report", data, format);
});

export const downloadDriverReport = asyncHandler(async (req, res) => {
  const format = req.query.file_format || 'csv';
  const data = await adminService.buildDriverReport(req.query);
  await sendFile(res, "driver-report", data, format);
});

export const downloadDriverDutyReport = asyncHandler(async (req, res) => {
  const format = req.query.file_format || 'csv';
  const data = await adminService.buildDriverDutyReport(req.query);
  await sendFile(res, "driver-duty-report", data, format);
});

export const downloadOwnerReport = asyncHandler(async (req, res) => {
  const format = req.query.file_format || 'csv';
  const data = await adminService.buildOwnerReport(req.query);
  await sendFile(res, "owner-report", data, format);
});

export const downloadFinanceReport = asyncHandler(async (req, res) => {
  const format = req.query.file_format || 'csv';
  const data = await adminService.buildFinanceReport(req.query);
  await sendFile(res, "finance-report", data, format);
});

export const downloadFleetFinanceReport = asyncHandler(async (req, res) => {
  const format = req.query.file_format || 'csv';
  const data = await adminService.buildFleetFinanceReport(req.query);
  await sendFile(res, "fleet-finance-report", data, format);
});
export const getGeneralSettingsCategory = asyncHandler(async (req, res) => {
  const category = String(req.params.category || '').trim().toLowerCase();
  const data = await getOrLoadCachedValue(
    `cache:public:general_settings:${category}`,
    {
      ttlMs: PUBLIC_BOOTSTRAP_CACHE_TTL_MS,
      load: () => adminService.getGeneralSettings(req.params.category),
    },
  );

  ok(res, data);
});
export const getUserHomeManagement = asyncHandler(async (req, res) => {
  const result = await adminService.getGeneralSettings('user-home-management');
  ok(res, result.settings || {});
});
export const updateGeneralSettingsCategory = asyncHandler(async (req, res) => {
  const result = await adminService.updateGeneralSettings(req.params.category, req.body);
  await invalidatePublicConfigCaches();
  ok(res, result);
});
export const getTransportTypes = asyncHandler(async (_req, res) =>
  ok(res, await adminService.listTransportTypes()),
);

export const getAppBootstrap = asyncHandler(async (_req, res) => {
  const data = await getOrLoadCachedValue(
    'cache:public:app_bootstrap',
    {
      ttlMs: PUBLIC_BOOTSTRAP_CACHE_TTL_MS,
      load: async () => {
        const [modules, general, transportRide, customize, paymentGateway, userHomeSettings] = await Promise.all([
          adminService.listAppModules(),
          adminService.getGeneralSettings('general'),
          adminService.getGeneralSettings('transport-ride'),
          adminService.getGeneralSettings('customize'),
          getPublicActivePaymentGateway(),
          adminService.getGeneralSettings('user-home-management'),
        ]);

        return {
          modules: modules.results || modules,
          settings: {
            general: general.settings || {},
            transportRide: transportRide.settings || {},
            customization: customize.settings || {},
            paymentGateway: paymentGateway?.activeGateway || null,
            userHomeSettings: userHomeSettings.settings || {},
          },
        };
      },
    },
  );

  ok(res, data);
});

// ---- public marketing site content -----------------------------------------
export const getPublicLandingContent = asyncHandler(async (_req, res) =>
  ok(res, await landingContentService.getLandingContent()),
);
// Separate from the landing payload on purpose - these documents are large and
// only the legal routes need them.
export const getPublicLegalContent = asyncHandler(async (_req, res) =>
  ok(res, await landingContentService.getLegalContent()),
);
// The router-level authenticate(['admin']) gate lets any admin through, so the
// per-permission check happens here - matching how the rest of admin does it.
const assertLandingContentAccess = (admin) => {
  if (!hasAdminPermission(admin, 'landing_content.view')) {
    throw new ApiError(403, 'You do not have permission to access website content');
  }
};
export const getAdminLandingContent = asyncHandler(async (req, res) => {
  assertLandingContentAccess(req.auth?.admin);
  ok(res, await landingContentService.getLandingContent({ fresh: true, includeLegal: true }));
});
export const saveAdminLandingContent = asyncHandler(async (req, res) => {
  assertLandingContentAccess(req.auth?.admin);
  ok(res, await landingContentService.updateLandingContent(req.body));
});

// ---- website enquiries (public marketing forms) ----------------------------
export const submitWebsiteEnquiry = asyncHandler(async (req, res) => {
  const data = await websiteEnquiryService.createWebsiteEnquiry(req.body);
  res.status(201).json({
    success: true,
    data: { message: 'Thanks - we have your details and will be in touch.', ...data },
  });
});

const assertEnquiryAccess = (admin) => {
  if (!hasAdminPermission(admin, 'enquiries.view')) {
    throw new ApiError(403, 'You do not have permission to access website enquiries');
  }
};

export const getWebsiteEnquiries = asyncHandler(async (req, res) => {
  assertEnquiryAccess(req.auth?.admin);
  ok(res, await websiteEnquiryService.listWebsiteEnquiries(req.query));
});

export const patchWebsiteEnquiry = asyncHandler(async (req, res) => {
  assertEnquiryAccess(req.auth?.admin);
  ok(res, await websiteEnquiryService.updateWebsiteEnquiry(req.params.id, req.body));
});

// ── Price hike (surge) ───────────────────────────────────────────────────────
export const getPriceHikes = asyncHandler(async (req, res) =>
  ok(res, await adminService.listPriceHikes(req.auth?.admin)),
);
export const createPriceHike = asyncHandler(async (req, res) =>
  ok(res, await adminService.createPriceHike(req.body, req.auth?.admin)),
);
export const updatePriceHike = asyncHandler(async (req, res) =>
  ok(res, await adminService.updatePriceHike(req.params.id, req.body, req.auth?.admin)),
);
export const deletePriceHike = asyncHandler(async (req, res) => {
  await adminService.deletePriceHike(req.params.id, req.auth?.admin);
  ok(res, { deleted: true });
});

export const getAutomaticSurge = asyncHandler(async (req, res) =>
  ok(res, await adminService.getAutomaticSurge(req.auth?.admin)),
);
export const updateAutomaticSurge = asyncHandler(async (req, res) =>
  ok(res, await adminService.updateAutomaticSurge(req.body, req.auth?.admin)),
);
export const resetVehicleAutomaticSurge = asyncHandler(async (req, res) =>
  ok(res, await adminService.resetVehicleAutomaticSurge(req.params.vehicleTypeId, req.auth?.admin)),
);

/// Every payment - ride fares, driver passes, wallet top-ups - for the
/// admin Payments page. Filters: kind, method, from, to, q, page, limit.
export const getPayments = asyncHandler(async (req, res) =>
  ok(res, await listPayments(req.query || {})),
);

/// Daily-pass subscribers for one pass day (6 AM to 6 AM IST): totals, the
/// 6 PM closing, vehicle-, service- and plan-wise splits, and the list.
/// Filters: date (YYYY-MM-DD), vehicle_class, vehicle_type_id.
export const getPaymentSubscribers = asyncHandler(async (req, res) =>
  ok(res, await getSubscriberReport({
    date: req.query?.date,
    vehicleClass: req.query?.vehicle_class,
    vehicleTypeId: req.query?.vehicle_type_id,
  })),
);

/// The invoice (rides) or receipt (everything else) for one payment, as a PDF.
export const getPaymentInvoice = asyncHandler(async (req, res) => {
  const payment = await getPayment(req.params.kind, req.params.id);
  if (!payment) {
    res.status(404).json({ success: false, message: 'Payment not found' });
    return;
  }
  const { buffer, filename } = await buildPaymentInvoicePdf(payment);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(buffer);
});

/// Driver Subscription Analytics: cards per vehicle class, trend, list,
/// renewals for a range of pass days (?from&to&vehicleClass&method&status&q).
export const getDriverSubscriptionAnalytics = asyncHandler(async (req, res) =>
  ok(res, await getSubscriptionAnalytics(req.query || {})),
);

export const uploadImage = asyncHandler(async (req, res) => {
  const { image } = req.body;
  if (!image) throw new ApiError(400, 'Image data is required');

  const result = await uploadDataUrl({
    dataUrl: image,
    publicIdPrefix: 'admin-upload',
  });

  return ok(res, { url: result.secureUrl });
});
