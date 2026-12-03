import { BadRequestException, Body, Controller, Delete, Get, Headers, Optional, Param, Patch, Post, Query } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { RequestUserService } from '../common/request-user.service';
import { ShipmentsService } from '../shipments/shipments.service';
import { SettingsService } from './settings.service';
import { USER_RATE_LIMITS, UserRateLimit } from '../common/decorators/user-rate-limit.decorator';

@Controller()
export class SettingsController {
  constructor(
    private readonly settingsService: SettingsService,
    private readonly requestUser: RequestUserService,
    // Optional so specs that build the controller by hand keep working.
    @Optional() private readonly shipments?: ShipmentsService,
  ) {}

  @Get('account/overview')
  async accountOverview(@Query('role') role = 'CUSTOMER', @Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, role as UserRole);
    return this.settingsService.accountOverview(role as 'CUSTOMER', user.sub, user.role);
  }

  @Get('account/profile')
  async profile(@Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'CUSTOMER');
    return this.settingsService.profile(user.sub);
  }

  @Patch('account/profile')
  async updateProfile(@Body() body: Record<string, unknown>, @Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'CUSTOMER');
    return this.settingsService.updateProfile(user.sub, body);
  }

  @Patch('account/profile/avatar')
  async updateProfilePicture(@Body() body: Record<string, unknown>, @Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'CUSTOMER');
    return this.settingsService.updateProfile(user.sub, { avatarUrl: body.avatarDataUrl });
  }

  @Delete('account/profile/avatar')
  async removeProfilePicture(@Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'CUSTOMER');
    return this.settingsService.updateProfile(user.sub, { avatarUrl: null });
  }

  @Post('account/deletion-request')
  async requestAccountDeletion(@Body() body: { reason?: string }, @Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'CUSTOMER');
    return this.settingsService.requestAccountDeletion(user.sub, body);
  }

  @Get('admin/deletion-requests')
  async pendingAccountDeletionRequests(@Headers('authorization') authorization?: string) {
    await this.requestUser.requireRole(authorization, ['ADMIN']);
    return this.settingsService.pendingAccountDeletionRequests();
  }

  @Post('admin/deletion-requests/:userId/review')
  async reviewAccountDeletionRequest(
    @Param('userId') userId: string,
    @Body() body: { decision?: string; note?: string },
    @Headers('authorization') authorization?: string,
  ) {
    const reviewer = await this.requestUser.requireRole(authorization, ['ADMIN']);
    return this.settingsService.reviewAccountDeletionRequest(userId, reviewer.sub, body);
  }

  @Get('admin/driver-documents')
  async pendingDriverDocuments(@Headers('authorization') authorization?: string) {
    await this.requestUser.requireRole(authorization, ['ADMIN', 'DISPATCHER']);
    return this.settingsService.pendingDriverDocuments();
  }

  @Post('admin/driver-documents/:documentId/review')
  async reviewDriverDocument(
    @Param('documentId') documentId: string,
    @Body() body: { decision?: string; note?: string },
    @Headers('authorization') authorization?: string,
  ) {
    const reviewer = await this.requestUser.requireRole(authorization, ['ADMIN', 'DISPATCHER']);
    return this.settingsService.reviewDriverDocument(documentId, reviewer.sub, body);
  }

  @Get('owner/vehicles/:vehicleId/documents')
  async vehicleDocuments(@Param('vehicleId') vehicleId: string, @Headers('authorization') authorization?: string) {
    const owner = await this.requestUser.fromAuthorizationHeader(authorization, 'TRUCK_OWNER');
    return this.settingsService.vehicleDocuments(vehicleId, owner.sub);
  }

  @UserRateLimit(USER_RATE_LIMITS.documentUpload)
  @Post('owner/vehicles/:vehicleId/documents/:type/upload-request')
  async uploadVehicleDocument(
    @Param('vehicleId') vehicleId: string,
    @Param('type') type: string,
    @Body() body: { fileUrl?: string; url?: string; number?: string; expires?: string },
    @Headers('authorization') authorization?: string,
  ) {
    const owner = await this.requestUser.fromAuthorizationHeader(authorization, 'TRUCK_OWNER');
    return this.settingsService.uploadVehicleDocument(vehicleId, owner.sub, type, body);
  }

  @Get('owner/loads/:shipmentId')
  async ownerLoadDetail(@Param('shipmentId') shipmentId: string, @Headers('authorization') authorization?: string) {
    const owner = await this.requestUser.requireRole(authorization, ['TRUCK_OWNER']);
    return this.settingsService.ownerLoadDetail(owner.sub, shipmentId);
  }

  @Get('owner/settlements/:shipmentId/receipt')
  async ownerSettlementReceipt(@Param('shipmentId') shipmentId: string, @Headers('authorization') authorization?: string) {
    const owner = await this.requestUser.requireRole(authorization, ['TRUCK_OWNER']);
    return this.settingsService.ownerSettlementReceipt(owner.sub, shipmentId);
  }

  @Get('owner/vehicle-income')
  async ownerVehicleIncome(@Headers('authorization') authorization?: string) {
    const owner = await this.requestUser.requireRole(authorization, ['TRUCK_OWNER']);
    return this.settingsService.ownerVehicleIncome(owner.sub);
  }

  @Get('owner/fleet-analytics')
  async ownerFleetAnalytics(@Query('month') month?: string, @Headers('authorization') authorization?: string) {
    const owner = await this.requestUser.requireRole(authorization, ['TRUCK_OWNER']);
    return this.settingsService.ownerFleetAnalytics(owner.sub, month);
  }

  @Get('owner/vehicles/:vehicleId/expenses')
  async vehicleExpenses(@Param('vehicleId') vehicleId: string, @Headers('authorization') authorization?: string) {
    const owner = await this.requestUser.requireRole(authorization, ['TRUCK_OWNER']);
    return this.settingsService.vehicleExpenses(vehicleId, owner.sub);
  }

  @Post('owner/vehicles/:vehicleId/expenses')
  async createVehicleExpense(
    @Param('vehicleId') vehicleId: string,
    @Body() body: { category?: string; amountKobo?: number; amount?: number; description?: string; serviceDate?: string; odometerKm?: number; receiptUrl?: string; nextServiceDate?: string },
    @Headers('authorization') authorization?: string,
  ) {
    const owner = await this.requestUser.requireRole(authorization, ['TRUCK_OWNER']);
    return this.settingsService.createVehicleExpense(vehicleId, owner.sub, body);
  }

  @Delete('owner/vehicles/:vehicleId/expenses/:expenseId')
  async deleteVehicleExpense(
    @Param('vehicleId') vehicleId: string,
    @Param('expenseId') expenseId: string,
    @Headers('authorization') authorization?: string,
  ) {
    const owner = await this.requestUser.requireRole(authorization, ['TRUCK_OWNER']);
    return this.settingsService.deleteVehicleExpense(vehicleId, expenseId, owner.sub);
  }

  @Get('admin/vehicle-documents')
  async pendingVehicleDocuments(@Headers('authorization') authorization?: string) {
    await this.requestUser.requireRole(authorization, ['ADMIN', 'DISPATCHER']);
    return this.settingsService.pendingVehicleDocuments();
  }

  @Post('admin/vehicle-documents/:documentId/review')
  async reviewVehicleDocument(
    @Param('documentId') documentId: string,
    @Body() body: { decision?: string; note?: string },
    @Headers('authorization') authorization?: string,
  ) {
    const reviewer = await this.requestUser.requireRole(authorization, ['ADMIN', 'DISPATCHER']);
    return this.settingsService.reviewVehicleDocument(documentId, reviewer.sub, body);
  }

  @Get('admin/fleet-assignments')
  async fleetAssignments(@Headers('authorization') authorization?: string) {
    await this.requestUser.requireRole(authorization, ['ADMIN', 'DISPATCHER']);
    return this.settingsService.fleetAssignments();
  }

  @Post('admin/fleet-assignments')
  async assignDriverToVehicle(
    @Body() body: { vehicleId?: string; driverId?: string },
    @Headers('authorization') authorization?: string,
  ) {
    await this.requestUser.requireRole(authorization, ['ADMIN', 'DISPATCHER']);
    if (!body?.vehicleId || !body?.driverId) throw new BadRequestException('A truck and a driver must both be selected.');
    return this.settingsService.assignDriverToVehicle(body.vehicleId, body.driverId);
  }

  @UserRateLimit(USER_RATE_LIMITS.fleetInvite)
  @Post('owner/fleet-assignments')
  async assignDriverToOwnedVehicle(
    @Body() body: { vehicleId?: string; driverId?: string },
    @Headers('authorization') authorization?: string,
  ) {
    const owner = await this.requestUser.requireRole(authorization, ['TRUCK_OWNER']);
    if (!body?.vehicleId || !body?.driverId) throw new BadRequestException('A truck and a driver must both be selected.');
    return this.settingsService.assignDriverToOwnedVehicle(body.vehicleId, body.driverId, owner.sub);
  }

  // An owner's fleet assignment is an invite: the driver accepts or declines it (3 Dec).
  @Get('owner/fleet-invites')
  async ownerFleetInvites(@Headers('authorization') authorization?: string) {
    const owner = await this.requestUser.requireRole(authorization, ['TRUCK_OWNER']);
    return this.settingsService.ownerFleetInvites(owner.sub);
  }

  @Delete('owner/fleet-invites/:inviteId')
  async cancelFleetInvite(@Param('inviteId') inviteId: string, @Headers('authorization') authorization?: string) {
    const owner = await this.requestUser.requireRole(authorization, ['TRUCK_OWNER']);
    return this.settingsService.cancelFleetInvite(inviteId, owner.sub);
  }

  @Get('driver/fleet-invites')
  async driverFleetInvites(@Headers('authorization') authorization?: string) {
    const driver = await this.requestUser.requireRole(authorization, ['DRIVER']);
    return this.settingsService.driverFleetInvites(driver.sub);
  }

  @Post('driver/fleet-invites/:inviteId/accept')
  async acceptFleetInvite(@Param('inviteId') inviteId: string, @Headers('authorization') authorization?: string) {
    const driver = await this.requestUser.requireRole(authorization, ['DRIVER']);
    return this.settingsService.respondToFleetInvite(inviteId, driver.sub, 'ACCEPT');
  }

  @Post('driver/fleet-invites/:inviteId/decline')
  async declineFleetInvite(@Param('inviteId') inviteId: string, @Headers('authorization') authorization?: string) {
    const driver = await this.requestUser.requireRole(authorization, ['DRIVER']);
    return this.settingsService.respondToFleetInvite(inviteId, driver.sub, 'DECLINE');
  }

  @Post('driver/vehicles/:vehicleId/leave')
  async leaveTruck(@Param('vehicleId') vehicleId: string, @Headers('authorization') authorization?: string) {
    const driver = await this.requestUser.requireRole(authorization, ['DRIVER']);
    return this.settingsService.leaveTruck(vehicleId, driver.sub);
  }

  @Patch('owner/vehicles/:vehicleId')
  async updateOwnedVehicle(
    @Param('vehicleId') vehicleId: string,
    @Body() body: Record<string, unknown>,
    @Headers('authorization') authorization?: string,
  ) {
    const owner = await this.requestUser.requireRole(authorization, ['TRUCK_OWNER']);
    return this.settingsService.updateOwnedVehicle(vehicleId, owner.sub, body ?? {});
  }

  @Delete('owner/vehicles/:vehicleId')
  async removeOwnedVehicle(@Param('vehicleId') vehicleId: string, @Headers('authorization') authorization?: string) {
    const owner = await this.requestUser.requireRole(authorization, ['TRUCK_OWNER']);
    return this.settingsService.removeOwnedVehicle(vehicleId, owner.sub);
  }

  @Post('owner/vehicles/:vehicleId/reactivate')
  async reactivateOwnedVehicle(@Param('vehicleId') vehicleId: string, @Headers('authorization') authorization?: string) {
    const owner = await this.requestUser.requireRole(authorization, ['TRUCK_OWNER']);
    return this.settingsService.reactivateOwnedVehicle(vehicleId, owner.sub);
  }

  @Delete('admin/fleet-assignments/:vehicleId')
  async unassignDriverFromVehicle(
    @Param('vehicleId') vehicleId: string,
    @Headers('authorization') authorization?: string,
  ) {
    await this.requestUser.requireRole(authorization, ['ADMIN', 'DISPATCHER']);
    return this.settingsService.unassignDriverFromVehicle(vehicleId);
  }

  @Delete('owner/fleet-assignments/:vehicleId')
  async unassignDriverFromOwnedVehicle(
    @Param('vehicleId') vehicleId: string,
    @Headers('authorization') authorization?: string,
  ) {
    const owner = await this.requestUser.requireRole(authorization, ['TRUCK_OWNER']);
    return this.settingsService.unassignDriverFromOwnedVehicle(vehicleId, owner.sub);
  }

  @Get('settings/notification-preferences')
  async notificationPreferences(@Query('role') role = 'CUSTOMER', @Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, role as UserRole);
    // Always the signed-in role: a role sent by the caller could be any text (a 500 from the
    // database cast) or another role's preferences.
    return this.settingsService.notificationPreferences(user.sub, user.role);
  }

  @Patch('settings/notification-preferences')
  async updateNotificationPreferences(
    @Body() body: { role?: UserRole; key?: never; value?: boolean },
    @Headers('authorization') authorization?: string,
  ) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, body.role ?? 'CUSTOMER');
    return this.settingsService.updateNotificationPreference(user.sub, user.role, body);
  }

  // Drives which language incoming message translations target for this user (see
  // CommunicationService.translateForRecipient) - separate from the app's own UI
  // language, which is purely on-device and never sent to the backend.
  @Patch('settings/language')
  async updateLanguagePreference(
    @Body() body: { language?: string },
    @Headers('authorization') authorization?: string,
  ) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization);
    return this.settingsService.updatePreferredLanguage(user.sub, body.language);
  }

  @Get('support')
  supportIndex() {
    return this.settingsService.supportIndex();
  }

  @Get('support/articles/:id')
  supportArticle(@Param('id') id: string) {
    return this.settingsService.supportArticle(id);
  }

  @Post('support/articles/:id/feedback')
  submitSupportFeedback() {
    return { saved: true };
  }

  @UserRateLimit(USER_RATE_LIMITS.supportRequest)
  @Post('support/contact')
  async createSupportContact(@Body() body: { channel?: string; role?: string; topic?: string; message?: string; shipmentId?: string }, @Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, (body.role as UserRole) ?? 'CUSTOMER');
    return this.settingsService.createSupportContact(user.sub, body, user.role);
  }

  @Post('support/emergency-alerts')
  async sendEmergencyAlert(
    @Body() body: { role?: UserRole; message?: string; shipmentId?: string; latitude?: number; longitude?: number },
    @Headers('authorization') authorization?: string,
  ) {
    const role = body.role ?? 'CUSTOMER';
    const user = await this.requestUser.fromAuthorizationHeader(authorization, role);
    return this.settingsService.sendEmergencyAlert(user.sub, user.role, body);
  }

  @Get('support/tickets')
  async supportTickets(@Headers('authorization') authorization?: string) {
    await this.requestUser.requireRole(authorization, ['ADMIN', 'DISPATCHER']);
    return this.settingsService.supportTickets();
  }

  @Post('support/tickets/:id/resolve')
  async resolveSupportTicket(
    @Param('id') id: string,
    @Body() body: { resolution?: string },
    @Headers('authorization') authorization?: string,
  ) {
    const user = await this.requestUser.requireRole(authorization, ['ADMIN', 'DISPATCHER']);
    return this.settingsService.resolveSupportTicket(id, user.sub, body);
  }

  @Get('legal-documents')
  legalDocuments() {
    return this.settingsService.legalDocumentSummaries();
  }

  @Get('legal-documents/:id')
  legalDocument(@Param('id') id: string) {
    return this.settingsService.legalDocument(id);
  }

  @Get('customer/addresses')
  async savedAddresses(@Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'CUSTOMER');
    return this.settingsService.savedAddresses(user.sub);
  }

  @Get('customer/addresses/:id')
  async savedAddress(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'CUSTOMER');
    return this.settingsService.savedAddress(id, user.sub);
  }

  @Post('customer/addresses')
  async createAddress(@Body() body: Record<string, unknown>, @Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'CUSTOMER');
    return this.settingsService.saveAddress(body, undefined, user.sub);
  }

  @Patch('customer/addresses/:id')
  async updateAddress(@Param('id') id: string, @Body() body: Record<string, unknown>, @Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'CUSTOMER');
    return this.settingsService.saveAddress(body, id, user.sub);
  }

  @Delete('customer/addresses/:id')
  async deleteAddress(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'CUSTOMER');
    return this.settingsService.deleteAddress(id, user.sub);
  }

  @Get('customer/payment-methods')
  async paymentMethods(@Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'CUSTOMER');
    return this.settingsService.paymentMethods(user.sub);
  }

  @Get('customer/payment-methods/:id')
  async paymentMethod(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'CUSTOMER');
    return this.settingsService.paymentMethod(id, user.sub);
  }

  @Post('customer/payment-methods/:id/default')
  async setDefaultPaymentMethod(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'CUSTOMER');
    return this.settingsService.setDefaultPaymentMethod(id, user.sub);
  }

  @Delete('customer/payment-methods/:id')
  async removePaymentMethod(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'CUSTOMER');
    return this.settingsService.removePaymentMethod(id, user.sub);
  }

  @Get('customer/billing-history')
  async billingHistory(
    @Query('paymentMethodId') paymentMethodId?: string,
    @Headers('authorization') authorization?: string,
  ) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'CUSTOMER');
    return this.settingsService.billingHistory(user.sub, paymentMethodId);
  }

  @Get('driver/payout-account')
  async bankAccount(@Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'DRIVER');
    return this.settingsService.bankAccount(user.sub);
  }

  @Get('driver/earnings')
  async driverEarnings(@Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'DRIVER');
    return this.settingsService.driverEarnings(user.sub);
  }

  @Get('driver/rating')
  async driverRating(@Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'DRIVER');
    return this.settingsService.driverRatingSummary(user.sub);
  }

  @Post('driver/withdrawals')
  async requestDriverWithdrawal(@Body() body: { amountKobo?: number; amount?: number; note?: string }, @Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'DRIVER');
    return this.settingsService.requestDriverWithdrawal(user.sub, body);
  }

  @Get('driver/payout-account/banks')
  async payoutBanks(@Headers('authorization') authorization?: string) {
    await this.requestUser.fromAuthorizationHeader(authorization, 'DRIVER');
    return this.settingsService.payoutBanks();
  }

  @Post('driver/payout-account/change-request')
  async createBankAccountChange(
    @Body() body: { bankCode?: string; bankName?: string; accountNumber?: string },
    @Headers('authorization') authorization?: string,
  ) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'DRIVER');
    return this.settingsService.setPayoutAccount(user.sub, body);
  }

  @Get('owner/payout-account')
  async ownerBankAccount(@Headers('authorization') authorization?: string) {
    const user = await this.requestUser.requireRole(authorization, ['TRUCK_OWNER']);
    return this.settingsService.bankAccount(user.sub);
  }

  @Get('owner/earnings')
  async ownerEarnings(@Headers('authorization') authorization?: string) {
    const user = await this.requestUser.requireRole(authorization, ['TRUCK_OWNER']);
    return this.settingsService.ownerEarnings(user.sub);
  }

  @Post('owner/withdrawals')
  async requestOwnerWithdrawal(@Body() body: { amountKobo?: number; amount?: number; note?: string }, @Headers('authorization') authorization?: string) {
    const user = await this.requestUser.requireRole(authorization, ['TRUCK_OWNER']);
    return this.settingsService.requestOwnerWithdrawal(user.sub, body);
  }

  @Get('owner/payout-account/banks')
  async ownerPayoutBanks(@Headers('authorization') authorization?: string) {
    await this.requestUser.requireRole(authorization, ['TRUCK_OWNER']);
    return this.settingsService.payoutBanks();
  }

  @Post('owner/payout-account/change-request')
  async createOwnerBankAccountChange(
    @Body() body: { bankCode?: string; bankName?: string; accountNumber?: string },
    @Headers('authorization') authorization?: string,
  ) {
    const user = await this.requestUser.requireRole(authorization, ['TRUCK_OWNER']);
    return this.settingsService.setPayoutAccount(user.sub, body);
  }

  @Get('driver/documents')
  async driverDocuments(@Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'DRIVER');
    return this.settingsService.driverDocuments(user.sub);
  }

  @Get('driver/documents/:id')
  async driverDocument(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'DRIVER');
    return this.settingsService.driverDocument(id, user.sub);
  }

  @UserRateLimit(USER_RATE_LIMITS.documentUpload)
  @Post('driver/documents/:id/upload-request')
  async createDocumentUpload(
    @Param('id') id: string,
    @Body() body: { fileUrl?: string; url?: string; number?: string; expires?: string; meta?: string },
    @Headers('authorization') authorization?: string,
  ) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'DRIVER');
    return this.settingsService.uploadDriverDocument(user.sub, id, body);
  }

  @Get('driver/safety-settings')
  async safetySettings(@Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'DRIVER');
    return this.settingsService.safetySettings(user.sub);
  }

  @Patch('driver/safety-settings')
  async updateSafetySettings(@Body() body: { key?: string; value?: boolean | string }, @Headers('authorization') authorization?: string) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'DRIVER');
    const saved = await this.settingsService.updateSafetySetting(body, user.sub);
    if (body.key === 'availableForAssignments' && saved.availableForAssignments) await this.matchWaitingShipments();
    return saved;
  }

  @Post('driver/availability/location')
  async updateDriverAvailabilityLocation(
    @Body() body: { latitude?: number; longitude?: number },
    @Headers('authorization') authorization?: string,
  ) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'DRIVER');
    const saved = await this.settingsService.updateDriverAvailabilityLocation(user.sub, body);
    if (saved?.availableForAssignments !== false) await this.matchWaitingShipments();
    return saved;
  }

  // An online driver with a fresh position may be the match a waiting shipment needs.
  // Matching problems are logged by ShipmentsService and never fail the driver's request.
  private async matchWaitingShipments() {
    await this.shipments?.matchWaitingShipmentsSoon().catch(() => null);
  }

  @Post('driver/safety-incidents')
  async reportSafetyIncident(
    @Body() body: { message?: string; shipmentId?: string; latitude?: number; longitude?: number },
    @Headers('authorization') authorization?: string,
  ) {
    const user = await this.requestUser.fromAuthorizationHeader(authorization, 'DRIVER');
    return this.settingsService.reportSafetyIncident(user.sub, body);
  }

  @Get('admin/platform-settings')
  async platformSettings(@Headers('authorization') authorization?: string) {
    await this.requestUser.requireRole(authorization, ['ADMIN']);
    return this.settingsService.platformSettings();
  }

  @Get('admin/platform-settings/:key')
  async platformSetting(@Param('key') key: string, @Headers('authorization') authorization?: string) {
    await this.requestUser.requireRole(authorization, ['ADMIN']);
    return this.settingsService.platformSetting(key);
  }

  @Patch('admin/platform-settings/:key')
  async updatePlatformSetting(@Param('key') key: string, @Body() body: { value?: unknown }, @Headers('authorization') authorization?: string) {
    const user = await this.requestUser.requireRole(authorization, ['ADMIN']);
    if (body.value === undefined) throw new BadRequestException('A value is required.');
    return this.settingsService.updatePlatformSetting(key, body.value, user.sub);
  }

  @Post('admin/users')
  async createUser(
    @Body() body: { fullName?: string; email?: string; phone?: string; role?: string },
    @Headers('authorization') authorization?: string,
  ) {
    const admin = await this.requestUser.requireRole(authorization, ['ADMIN']);
    return this.settingsService.createUserByAdmin(admin.sub, body);
  }

  @Delete('admin/users/:id')
  async deleteUser(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    const admin = await this.requestUser.requireRole(authorization, ['ADMIN']);
    return this.settingsService.deleteUserByAdmin(admin.sub, id);
  }

  @Get('admin/payout-requests')
  async payoutRequests(@Headers('authorization') authorization?: string) {
    await this.requestUser.requireRole(authorization, ['ADMIN', 'DISPATCHER']);
    return this.settingsService.adminPayoutRequests();
  }

  @Post('admin/payout-requests/:id/review')
  async reviewPayoutRequest(
    @Param('id') id: string,
    @Body() body: { decision?: string; note?: string; method?: string; reference?: string },
    @Headers('authorization') authorization?: string,
  ) {
    const user = await this.requestUser.requireRole(authorization, ['ADMIN']);
    return this.settingsService.reviewPayoutRequest(id, user.sub, body);
  }

  @Get('admin/audit-logs')
  async auditLogs(@Query('category') category?: string, @Headers('authorization') authorization?: string) {
    await this.requestUser.requireRole(authorization, ['ADMIN', 'DISPATCHER']);
    return this.settingsService.auditLogs(category);
  }

  @Get('admin/pricing-report')
  async pricingReport(@Headers('authorization') authorization?: string) {
    await this.requestUser.requireRole(authorization, ['ADMIN', 'DISPATCHER']);
    return this.settingsService.pricingReport();
  }

  @Get('admin/audit-logs/:id')
  async auditLog(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    await this.requestUser.requireRole(authorization, ['ADMIN', 'DISPATCHER']);
    return this.settingsService.auditLog(id);
  }
}
