import { BadRequestException, Injectable, InternalServerErrorException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { internalError, optionalText } from '../common/input-rules';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { OtpPurpose, Prisma, UserRole } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { createHash, randomInt, randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { signupProfileFields, UsersService } from '../users/users.service';
import { LoginDto } from './dto/login.dto';
import { DeleteAccountDto } from './dto/delete-account.dto';
import { RegisterDto } from './dto/register.dto';
import { RegisterRequestDto } from './dto/register-request.dto';
import { RateLimitService } from './rate-limit.service';
import { isStoreReviewerAccount } from '../common/store-reviewer';
import { accountDeletionBlockers, closeLooseEndsOfDeletedAccount } from './account-deletion-guards';

const PUBLIC_ROLES: UserRole[] = ['CUSTOMER', 'DRIVER', 'TRUCK_OWNER'];

@Injectable()
export class AuthService {
  constructor(
    private readonly config: ConfigService,
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
    private readonly rateLimit: RateLimitService,
    private readonly users: UsersService,
  ) {}

  async requestRegistrationCode(dto: RegisterRequestDto) {
    if (!PUBLIC_ROLES.includes(dto.role)) {
      throw new BadRequestException('This role cannot self-register.');
    }
    this.assertNotSandboxEmail(dto.email);
    await this.assertRegistrationsNotPaused();

    const code = this.generateOtpCode();
    const codeHash = await bcrypt.hash(code, 10);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    const email = dto.email.trim().toLowerCase();
    const phone = dto.phone.trim();
    await this.rateLimit.assertAllowed(`register-otp:${email}:${dto.role}`, {
      limit: Number(this.config.get<string>('AUTH_OTP_RATE_LIMIT') ?? 5),
      label: 'Registration OTP',
    });

    // This used to swallow a genuine OTP-row insert failure with only a comment about
    // "preview mode" (a leftover from before the OTP system was real), then proceed to
    // claim `sent: true` and email out a code anyway. Unlike requestPasswordReset() below
    // - where masking a failure is a deliberate choice to avoid revealing whether an
    // account exists - there's no such privacy reason here: registration is inherently
    // for a brand-new account. A real DB failure left new users with no valid OTP row to
    // verify against, stuck unable to register at all, with a false "sent: true" and no
    // error telling them why.
    try {
      await this.prisma.otpCode.create({
        data: {
          email,
          phone,
          codeHash,
          expiresAt,
          purpose: OtpPurpose.REGISTER,
        },
      });
    } catch (error) {
      throw internalError(`Could not start registration.`, error);
    }
    // audit() already never throws on its own failure - safe to await plainly.
    await this.audit('REGISTRATION_OTP_REQUESTED', 'OtpCode', undefined, {
      email,
      phone,
      role: dto.role,
    });

    const delivery = await this.sendOtpEmail({
      to: email,
      code,
      purpose: 'registration',
      role: dto.role,
      expiresAt,
    });

    // The code is returned only when EXPOSE_DEV_OTP is on (local development). It used
    // to be returned whenever the email failed to send, a stop-gap from before the
    // email domain was verified - but a send failure can be provoked (for example by
    // exhausting the provider's rate limit), which let anyone register an address they
    // do not own. Delivery works in production since 14 October; a failed send now
    // reports `delivery.sent: false` and the app asks the user to try again.
    const includeCode = this.exposeDevOtp();

    return {
      sent: true,
      expiresAt: expiresAt.toISOString(),
      delivery,
      ...(includeCode ? { devCode: code } : {}),
    };
  }

  async requestPasswordReset(identifier: string) {
    const code = this.generateOtpCode();
    const normalized = typeof identifier === 'string' ? identifier.trim().toLowerCase() : '';
    if (!normalized || normalized.length > 254) throw new BadRequestException('Enter your email address or phone number.');
    await this.rateLimit.assertAllowed(`password-reset:${normalized}`, {
      limit: Number(this.config.get<string>('AUTH_OTP_RATE_LIMIT') ?? 5),
      label: 'Password reset OTP',
    });
    const codeHash = await bcrypt.hash(code, 10);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    try {
      const user = await this.users.findByEmailOrPhone(normalized);
      if (!user) throw new UnauthorizedException('Account not found.');
      await this.prisma.otpCode.create({
        data: {
          userId: user.id,
          email: user.email,
          phone: user.phone,
          codeHash,
          expiresAt,
          purpose: OtpPurpose.PASSWORD_RESET,
        },
      });
    } catch {
      // Do not reveal whether an account exists. The response remains generic.
    }

    const delivery = await this.sendOtpEmail({
      to: normalized,
      code,
      purpose: 'password reset',
      expiresAt,
    });

    return {
      sent: true,
      identifier,
      expiresAt: expiresAt.toISOString(),
      delivery,
      ...(this.exposeDevOtp() ? { devCode: code } : {}),
    };
  }

  async confirmPasswordReset(body: { identifier?: string; code?: string; password?: string }) {
    // Non-text fields used to crash here with a 500 instead of a 400.
    const identifier = typeof body.identifier === 'string' ? body.identifier.trim().toLowerCase() : '';
    if (!identifier || typeof body.code !== 'string' || !body.code || typeof body.password !== 'string' || body.password.length < 6) {
      throw new BadRequestException('Identifier, OTP code, and a new password are required.');
    }
    // Same limit as sign-up (27 Nov); checked before the code is used.
    if (body.password.length > 128) {
      throw new BadRequestException('Use a password of 128 characters or fewer.');
    }

    // Same brute-force gap as verifyOtp() - this path has its own inline verification
    // rather than sharing that method, so it needs the same guess-side rate limit
    // independently. Keyed by identifier before the user lookup so an attacker can't
    // dodge it by not knowing whether the identifier resolves to a real account.
    await this.rateLimit.assertAllowed(`otp-verify:password-reset:${identifier}`, {
      limit: Number(this.config.get<string>('AUTH_OTP_VERIFY_RATE_LIMIT') ?? 8),
      label: 'OTP verification',
    });

    const user = await this.users.findByEmailOrPhone(identifier);
    if (!user) throw new BadRequestException('OTP code is invalid or expired.');
    const otp = await this.prisma.otpCode.findFirst({
      where: {
        userId: user.id,
        purpose: OtpPurpose.PASSWORD_RESET,
        usedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!otp) throw new BadRequestException('OTP code is invalid or expired.');

    const codeOk = await bcrypt.compare(body.code, otp.codeHash);
    if (!codeOk) throw new BadRequestException('OTP code is invalid or expired.');

    const passwordHash = await bcrypt.hash(body.password, 12);
    await this.prisma.$transaction([
      this.prisma.user.update({ where: { id: user.id }, data: { passwordHash } }),
      this.prisma.otpCode.update({ where: { id: otp.id }, data: { usedAt: new Date() } }),
      this.prisma.refreshToken.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    ]);

    try {
      await this.prisma.auditLog.create({
        data: {
          actorId: user.id,
          action: 'PASSWORD_RESET_CONFIRMED',
          entity: 'User',
          entityId: user.id,
        },
      });
    } catch {
      // Audit logging should not block a successful password reset in preview.
    }

    return {
      reset: true,
      identifier,
      updatedAt: new Date().toISOString(),
    };
  }

  async register(dto: RegisterDto) {
    if (!PUBLIC_ROLES.includes(dto.role)) {
      throw new BadRequestException('This role cannot self-register.');
    }
    // Also gated here, not just in requestRegistrationCode() - a code requested before
    // registrations were paused would otherwise still let the account get created.
    this.assertNotSandboxEmail(dto.email);
    await this.assertRegistrationsNotPaused();

    // Checked before the code is used up, so a too-long address does not cost the user their code.
    signupProfileFields(dto.profile);
    await this.verifyOtp(dto.email, dto.phone, dto.code, OtpPurpose.REGISTER);
    const passwordHash = await bcrypt.hash(dto.password, 12);
    const user = await this.users.create({
      email: dto.email,
      phone: dto.phone,
      fullName: dto.fullName,
      passwordHash,
      role: dto.role,
      profile: dto.profile,
    });

    return this.createSession(user.id);
  }

  // Review and closed-test addresses pay with the Paystack test key, so only the account
  // scripts may create them; the registration code can go to a phone, which does not prove
  // the email is the caller's.
  private assertNotSandboxEmail(email: string) {
    if (isStoreReviewerAccount(email?.trim())) {
      throw new BadRequestException('This email address is reserved. Please use your own email address.');
    }
  }

  private static readonly ADMIN_CREATABLE_ROLES: UserRole[] = ['CUSTOMER', 'DRIVER', 'TRUCK_OWNER', 'DISPATCHER', 'ADMIN'];
  private static readonly STAFF_ROLES: UserRole[] = ['DISPATCHER', 'ADMIN'];

  // Admin-only account creation. Unlike self-registration this needs no OTP: the
  // caller is a trusted admin. The new account gets a throwaway random password
  // and is emailed a password-reset code so the user sets their own - the plain
  // password is never returned or stored anywhere readable. Staff roles
  // (DISPATCHER/ADMIN) start VERIFIED; CUSTOMER/DRIVER still go through KYC.
  async createUserByAdmin(
    actorId: string,
    input: { fullName?: string; email?: string; phone?: string; role?: string },
  ) {
    // A number or object here used to fail on .trim() with a 500; lengths match sign-up.
    const fullName = optionalText(input.fullName, { label: 'Full name', max: 120 }) ?? undefined;
    const email = optionalText(input.email, { label: 'Email', max: 254 })?.toLowerCase();
    const phone = optionalText(input.phone, { label: 'Phone number', max: 32 }) ?? undefined;
    const role = String(input.role ?? '').toUpperCase() as UserRole;

    if (!fullName || fullName.length < 2) throw new BadRequestException('A full name is required.');
    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new BadRequestException('A valid email is required.');
    if (!phone || phone.replace(/\D/g, '').length < 7) throw new BadRequestException('A valid phone number is required.');
    if (!AuthService.ADMIN_CREATABLE_ROLES.includes(role)) {
      throw new BadRequestException('Role must be one of CUSTOMER, DRIVER, TRUCK_OWNER, DISPATCHER, ADMIN.');
    }

    const passwordHash = await bcrypt.hash(`${randomUUID()}${randomUUID()}`, 12);
    const user = await this.users.create({
      email,
      phone,
      fullName,
      passwordHash,
      role,
      verificationStatus: AuthService.STAFF_ROLES.includes(role) ? 'VERIFIED' : undefined,
    });

    // Best-effort: send the new user a code to set their own password. Never let
    // an email hiccup roll back an account that was already created.
    let passwordSetup: { sent: boolean; expiresAt?: string; devCode?: string } = { sent: false };
    try {
      const reset = await this.requestPasswordReset(email);
      passwordSetup = {
        sent: Boolean(reset.delivery?.sent),
        expiresAt: reset.expiresAt,
        ...(('devCode' in reset && reset.devCode) ? { devCode: reset.devCode as string } : {}),
      };
    } catch {
      // passwordSetup stays { sent: false } - the admin is told to help the user
      // through "Forgot password" manually.
    }

    await this.prisma.auditLog.create({
      data: {
        actorId,
        action: 'ADMIN_USER_CREATED',
        entity: 'User',
        entityId: user.id,
        metadata: { email, role, staff: AuthService.STAFF_ROLES.includes(role) },
      },
    }).catch(() => null);

    return {
      id: user.id,
      fullName,
      email,
      phone,
      role,
      verificationStatus: user.verificationStatus,
      passwordSetup,
    };
  }

  // Admin-only account removal. Hard-deletes an account that never transacted
  // (the User FKs on Shipment/Vehicle/DriverAssignment/Review have no cascade,
  // so Prisma throws P2003 for anyone with history); otherwise it deactivates
  // (isActive=false, SUSPENDED) so trip/escrow history stays intact. Refuses to
  // remove yourself or the last remaining admin.
  async deleteUserByAdmin(actorId: string, userId: string) {
    if (actorId === userId) {
      throw new BadRequestException('You cannot remove your own account from here. Use account settings.');
    }
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, role: true, isActive: true },
    });
    if (!user) throw new NotFoundException('User not found.');

    if (user.role === 'ADMIN') {
      const activeAdmins = await this.prisma.user.count({ where: { role: 'ADMIN', isActive: true } });
      if (activeAdmins <= 1) {
        throw new BadRequestException('Cannot remove the last active administrator.');
      }
    }

    // The same rule as account deletion: never while a load, a payment, a payout or a
    // dispute of theirs is still in progress (this route used to skip that check).
    const blockers = await accountDeletionBlockers(this.prisma, userId);
    if (blockers.length) {
      throw new BadRequestException(`This account can't be removed yet. Finish these first: ${blockers.join(' ')}`);
    }

    let outcome: 'DELETED' | 'DEACTIVATED';
    try {
      await this.prisma.user.delete({ where: { id: userId } });
      outcome = 'DELETED';
    } catch (error) {
      // P2003 = foreign key violation: the account has shipments / vehicles /
      // assignments / reviews we must not orphan. Deactivate instead.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') {
        await this.prisma.user.update({
          where: { id: userId },
          data: { isActive: false, verificationStatus: 'SUSPENDED' },
        });
        await closeLooseEndsOfDeletedAccount(this.prisma, userId, new Date());
        outcome = 'DEACTIVATED';
      } else {
        throw new InternalServerErrorException('Could not remove this account. Please try again.');
      }
    }

    await this.prisma.auditLog.create({
      data: {
        actorId,
        action: outcome === 'DELETED' ? 'ADMIN_USER_DELETED' : 'ADMIN_USER_DEACTIVATED',
        entity: 'User',
        entityId: userId,
        metadata: { email: user.email, role: user.role, outcome },
      },
    }).catch(() => null);

    return {
      id: userId,
      email: user.email,
      role: user.role,
      outcome,
      message: outcome === 'DELETED'
        ? 'Account removed.'
        : 'Account has trip or payment history, so it was deactivated rather than deleted.',
    };
  }

  async login(dto: LoginDto) {
    await this.rateLimit.assertAllowed(`login:${dto.identifier.trim().toLowerCase()}`, {
      limit: Number(this.config.get<string>('AUTH_LOGIN_RATE_LIMIT') ?? 10),
      label: 'Login',
    });

    const user = await this.users.findByEmailOrPhone(dto.identifier);
    if (!user || !user.isActive) throw new UnauthorizedException('Invalid login credentials.');

    const passwordOk = await bcrypt.compare(dto.password, user.passwordHash);
    if (!passwordOk) throw new UnauthorizedException('Invalid login credentials.');

    const availableRoles = this.rolesForUser(user);
    if (dto.role && !availableRoles.includes(dto.role)) {
      throw new UnauthorizedException('This account does not have access to the requested role.');
    }

    return this.createSession(user.id, dto.role);
  }

  async getLoginPortals(dto: LoginDto) {
    await this.rateLimit.assertAllowed(`login-portals:${dto.identifier.trim().toLowerCase()}`, {
      limit: Number(this.config.get<string>('AUTH_LOGIN_RATE_LIMIT') ?? 10),
      label: 'Login',
    });

    const user = await this.users.findByEmailOrPhone(dto.identifier);
    if (!user || !user.isActive) throw new UnauthorizedException('Invalid login credentials.');

    const passwordOk = await bcrypt.compare(dto.password, user.passwordHash);
    if (!passwordOk) throw new UnauthorizedException('Invalid login credentials.');

    return this.rolesForUser(user);
  }

  async refresh(refreshToken: string, role?: UserRole) {
    // Every refresh previously just minted a new session without ever revoking the token
    // that was presented - refresh tokens were never rotated, so a stolen one (XSS,
    // insecure device storage, a leaked log line) stayed valid for its full 30-day
    // lifetime no matter how many times the legitimate user also refreshed, with no way
    // to detect that a second party was using it too.
    const tokenHash = await this.hashToken(refreshToken);
    const stored = await this.prisma.refreshToken.findFirst({ where: { tokenHash } });
    if (!stored) throw new UnauthorizedException('Refresh token is invalid or expired.');

    if (stored.revokedAt) {
      // This exact token was already redeemed once (rotated below) - a second
      // presentation means it leaked, since the legitimate client would only ever
      // hold whichever token was issued most recently. Treat every other active
      // session for this user as compromised rather than trusting any of them.
      await this.prisma.refreshToken.updateMany({
        where: { userId: stored.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await this.audit('REFRESH_TOKEN_REUSE_DETECTED', 'RefreshToken', stored.id, { userId: stored.userId });
      throw new UnauthorizedException('Refresh token is invalid or expired.');
    }

    if (stored.expiresAt <= new Date()) throw new UnauthorizedException('Refresh token is invalid or expired.');

    // A deactivated (or deleted) account must not get a new session. Every request made
    // with one is refused by the JWT strategy anyway, so issuing it only kept a dead
    // session rotating; end all of that user's sessions instead.
    // Only "not found" means the account is gone; a database hiccup must not end sessions.
    const user = await this.users.findById(stored.userId).catch((error: unknown) => {
      if (error instanceof NotFoundException) return null;
      throw error;
    });
    if (!user || user.isActive === false || user.verificationStatus === 'SUSPENDED') {
      await this.prisma.refreshToken.updateMany({
        where: { userId: stored.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      throw new UnauthorizedException('This account is no longer active.');
    }

    await this.prisma.refreshToken.update({ where: { id: stored.id }, data: { revokedAt: new Date() } });
    // Keep the portal the person signed in to. Without this a refresh always returned the
    // account's first role, so someone working in their second role (a driver who is also
    // a truck owner) was moved to the other dashboard when the access token ran out.
    const keepRole = role && this.rolesForUser(user).includes(role) ? role : undefined;
    return this.createSession(stored.userId, keepRole);
  }

  async logout(refreshToken: string) {
    const tokenHash = await this.hashToken(refreshToken);
    await this.prisma.refreshToken.updateMany({
      where: { tokenHash, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return { ok: true };
  }

  async me(userId: string) {
    const user = await this.users.findById(userId);
    return this.toPublicUser(user);
  }

  async deleteAccount(userId: string, dto: DeleteAccountDto) {
    const user = await this.users.findById(userId);
    const passwordOk = await bcrypt.compare(dto.password, user.passwordHash);
    if (!passwordOk) throw new UnauthorizedException('Password confirmation is incorrect.');

    const deletedAt = await this.anonymizeAccount(userId, {
      actorId: userId,
      action: 'ACCOUNT_DELETION_REQUESTED',
      metadata: { reason: dto.reason ?? null, selfService: true },
    });

    return {
      deleted: true,
      requestedAt: deletedAt.toISOString(),
      retainedData:
        'Operational records may be retained where required for safety, fraud prevention, dispute resolution, or legal compliance.',
    };
  }

  // Executes a deletion request that a user submitted for review (SettingsService.
  // requestAccountDeletion / POST /v1/account/deletion-request) - that flow only ever
  // wrote an audit-log entry and notified staff; nothing anywhere actually called this
  // method, so every "reviewed" deletion request went into a black hole no admin action
  // could ever resolve. No password check here - the account owner isn't the caller, an
  // admin who has already reviewed the request is, which is exactly what the ADMIN-only
  // route this backs requires.
  async adminExecuteAccountDeletion(userId: string, reviewerId: string, note?: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('Account not found.');
    if (!user.isActive) throw new BadRequestException('This account has already been deleted.');

    const deletedAt = await this.anonymizeAccount(userId, {
      actorId: reviewerId,
      action: 'ACCOUNT_DELETION_APPROVED',
      metadata: { reviewedUserId: userId, note: note ?? null },
    });

    return { deleted: true, executedAt: deletedAt.toISOString() };
  }

  private async anonymizeAccount(
    userId: string,
    auditEntry: { actorId: string; action: string; metadata: Record<string, unknown> },
  ) {
    // Never while a load, a payment or a payout of theirs is still in progress.
    const blockers = await accountDeletionBlockers(this.prisma, userId);
    if (blockers.length) {
      throw new BadRequestException(`This account can't be deleted yet. Finish these first: ${blockers.join(' ')}`);
    }

    const deletedAt = new Date();
    const deletedMarker = `deleted_${userId}`;
    const randomPasswordHash = await bcrypt.hash(randomUUID(), 12);

    await this.prisma.$transaction([
      this.prisma.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: deletedAt },
      }),
      this.prisma.otpCode.deleteMany({ where: { userId } }),
      this.prisma.profile.deleteMany({ where: { userId } }),
      this.prisma.auditLog.create({
        data: {
          actorId: auditEntry.actorId,
          action: auditEntry.action,
          entity: 'User',
          entityId: userId,
          metadata: auditEntry.metadata as Prisma.InputJsonValue,
        },
      }),
      this.prisma.user.update({
        where: { id: userId },
        data: {
          email: `${deletedMarker}@deleted.tracko.local`,
          phone: deletedMarker,
          passwordHash: randomPasswordHash,
          isActive: false,
          availableRoles: [],
        },
      }),
    ]);
    await closeLooseEndsOfDeletedAccount(this.prisma, userId, deletedAt);

    return deletedAt;
  }

  private async createSession(userId: string, requestedRole?: UserRole) {
    const user = await this.users.findById(userId);
    const role = requestedRole ?? user.role;
    const payload = {
      sub: user.id,
      email: user.email,
      role,
      verificationStatus: user.verificationStatus,
    };
    const accessToken = await this.jwt.signAsync(payload);
    const refreshToken = randomUUID();
    const tokenHash = await this.hashToken(refreshToken);
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    // This used to swallow a failed refresh-token insert and still return the
    // refreshToken value to the client as if it were durable - the login/refresh call
    // itself "succeeded" (a real, working accessToken), but that refreshToken didn't
    // exist in the database. The very next refresh attempt (refresh()'s own lookup
    // above) would reject it as "invalid or expired" with no warning at the time the
    // session was created - reachable from login(), register(), AND refresh() itself
    // (which revokes the old token before minting this one, so a failure here can leave
    // the caller with no valid refresh token at all). A session that can't actually
    // persist must fail loudly, not claim a working long-lived session that isn't one.
    try {
      await this.prisma.refreshToken.create({
        data: { userId: user.id, tokenHash, expiresAt },
      });
    } catch (error) {
      await this.audit('REFRESH_TOKEN_CREATE_FAILED', 'RefreshToken', undefined, {
        userId: user.id,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new InternalServerErrorException('Could not start your session. Please try again.');
    }

    return {
      accessToken,
      refreshToken,
      user: this.toPublicUser(user, role),
    };
  }

  private async verifyOtp(email: string, phone: string, code: string, purpose: OtpPurpose) {
    // The request side (requestRegistrationCode/requestPasswordReset) was already rate-
    // limited, but the guess side never was - now that codes are genuinely random 6-digit
    // values (900,000 possibilities) instead of a static one, unlimited guesses against a
    // single issued code is the residual brute-force path worth closing too.
    await this.rateLimit.assertAllowed(`otp-verify:${purpose}:${email.trim().toLowerCase()}`, {
      limit: Number(this.config.get<string>('AUTH_OTP_VERIFY_RATE_LIMIT') ?? 8),
      label: 'OTP verification',
    });

    const otp = await this.prisma.otpCode.findFirst({
      where: {
        purpose,
        usedAt: null,
        expiresAt: { gt: new Date() },
        OR: [{ email: email.trim().toLowerCase() }, { phone: phone.trim() }],
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!otp) throw new BadRequestException('OTP code is invalid or expired.');

    const codeOk = await bcrypt.compare(code, otp.codeHash);
    if (!codeOk) throw new BadRequestException('OTP code is invalid or expired.');

    await this.prisma.otpCode.update({ where: { id: otp.id }, data: { usedAt: new Date() } });
  }

  private hashToken(token: string) {
    return createHash('sha256').update(token).digest('hex');
  }

  private async sendOtpEmail(input: {
    to: string;
    code: string;
    purpose: string;
    role?: UserRole;
    expiresAt: Date;
  }) {
    const provider = this.config.get<string>('EMAIL_PROVIDER') ?? 'mock';
    const resendKey = this.config.get<string>('RESEND_API_KEY');
    const from = this.config.get<string>('EMAIL_FROM') ?? 'Trako <onboarding@resend.dev>';
    // Gmail and Outlook score a bare "code + ISO timestamp" body as likely spam, so the
    // message reads like a normal transactional email: a code-first subject, a readable
    // expiry, a line on why it was sent, and a matching plain-text part.
    const minutes = Math.max(1, Math.round((input.expiresAt.getTime() - Date.now()) / 60_000));
    const roleLine = input.role ? ` as a ${input.role.replace('_', ' ').toLowerCase()}` : '';
    const subject = `${input.code} is your Trako ${input.purpose} code`;
    const text = [
      'Hello,',
      '',
      `Your Trako ${input.purpose} code is ${input.code}. It expires in ${minutes} minutes.`,
      '',
      `You are getting this email because this address was used for ${input.purpose} on Trako${roleLine}. If that wasn't you, you can ignore it; nothing changes without the code.`,
      '',
      'Never share this code. Trako staff will never ask for it.',
      '',
      'Trako - freight transport across Nigeria',
      'https://www.trako.com.ng',
    ].join('\n');
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#111827">
<p style="font-size:18px;font-weight:bold;color:#6D28D9;margin:0 0 16px">Trako</p>
<p>Hello,</p>
<p>Your Trako ${input.purpose} code is:</p>
<p style="font-size:32px;font-weight:bold;letter-spacing:6px;margin:8px 0">${input.code}</p>
<p>It expires in ${minutes} minutes.</p>
<p style="color:#4B5563;font-size:14px">You are getting this email because this address was used for ${input.purpose} on Trako${roleLine}. If that wasn't you, you can ignore it; nothing changes without the code.</p>
<p style="color:#4B5563;font-size:14px">Never share this code. Trako staff will never ask for it.</p>
<p style="color:#6B7280;font-size:12px;margin-top:24px">Trako - freight transport across Nigeria<br><a href="https://www.trako.com.ng" style="color:#6D28D9">www.trako.com.ng</a></p>
</div>`;

    if (provider !== 'resend' || !resendKey) {
      return {
        provider,
        mode: 'mock',
        sent: false,
        message: 'Email provider is not configured. OTP is available only in preview response/logs.',
      };
    }

    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendKey}`,
          'Content-Type': 'application/json',
          'User-Agent': 'tracko-api/0.1.0',
        },
        body: JSON.stringify({
          from,
          to: [input.to],
          subject,
          text,
          html,
        }),
      });
      const payload = (await response.json().catch(() => ({}))) as { id?: string; message?: string };
      await this.audit('OTP_EMAIL_DELIVERY_ATTEMPTED', 'Email', payload.id, {
        to: input.to,
        provider,
        ok: response.ok,
        payload,
      });
      return {
        provider,
        mode: 'configured',
        sent: response.ok,
        messageId: payload.id,
        message: response.ok ? 'OTP email sent.' : payload.message ?? 'OTP email failed.',
      };
    } catch (error) {
      await this.audit('OTP_EMAIL_DELIVERY_FAILED', 'Email', undefined, {
        to: input.to,
        provider,
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        provider,
        mode: 'configured',
        sent: false,
        message: 'OTP email provider request failed.',
      };
    }
  }

  // Deliberately requires the explicit flag only - never falls back to "NODE_ENV isn't
  // production", since that would leak real OTP codes (including password-reset codes for
  // accounts the caller doesn't own) to any environment where NODE_ENV is merely unset.
  private exposeDevOtp() {
    return this.config.get<string>('EXPOSE_DEV_OTP') === 'true';
  }

  // The "Pause new registrations" platform setting used to be pure copy - an admin could
  // flip it during an incident (fraud wave, abuse spike) and nothing would actually stop
  // new accounts from being created, which is exactly the moment a silently-fake control
  // is most dangerous. Fails open (unpaused) on a read error rather than blocking every
  // signup because of an unrelated DB hiccup.
  private async assertRegistrationsNotPaused() {
    let setting: { value: string } | null = null;
    try {
      setting = await this.prisma.platformSetting.findUnique({ where: { key: 'pauseRegistrations' } });
    } catch {
      // Read failure (including a misconfigured/mocked client) - fail open, see above.
    }
    if (setting?.value === 'true') {
      throw new BadRequestException('New registrations are temporarily paused. Please try again later.');
    }
  }

  // Was `this.config.get('MOCK_OTP_CODE') ?? '123456'`, unconditionally, for both
  // registration and password-reset - meaning every OTP in the system was the same
  // static value (the literal string '123456' whenever MOCK_OTP_CODE was unset).
  // verifyOtp() only ever checks the submitted code against that hash, with no proof of
  // owning the email/phone otherwise - so this was a full password-reset account-takeover
  // path for any account whose email is known, including admin@tracko.ng. A real random
  // code only skips generation when the same explicit, non-NODE_ENV-dependent flag that
  // gates exposeDevOtp() is on, for local/dev convenience.
  private generateOtpCode() {
    if (this.exposeDevOtp()) {
      const override = this.config.get<string>('MOCK_OTP_CODE');
      if (override) return override;
    }
    return String(randomInt(100000, 1000000));
  }

  private async audit(action: string, entity: string, entityId?: string, metadata?: Record<string, unknown>) {
    try {
      await this.prisma.auditLog.create({
        data: {
          action,
          entity,
          entityId,
          metadata: metadata ? JSON.parse(JSON.stringify(metadata)) : undefined,
        },
      });
    } catch {
      // Audit logging should never block auth flows.
    }
  }

  private toPublicUser(user: Awaited<ReturnType<UsersService['findById']>>, role = user.role) {
    return {
      id: user.id,
      fullName: user.profile?.fullName ?? '',
      email: user.email,
      phone: user.phone,
      role,
      availableRoles: this.rolesForUser(user),
      verificationStatus: user.verificationStatus,
    };
  }

  private rolesForUser(user: { role: UserRole; availableRoles?: UserRole[] | null }) {
    return Array.isArray(user.availableRoles) && user.availableRoles.length > 0 ? user.availableRoles : [user.role];
  }
}
