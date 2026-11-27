import { ExecutionContext, HttpException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RateLimitService } from '../../auth/rate-limit.service';
import { USER_RATE_LIMIT_KEY, USER_RATE_LIMITS } from '../decorators/user-rate-limit.decorator';
import { UserRateLimitGuard } from './user-rate-limit.guard';
import { CommunicationController } from '../../communication/communication.controller';
import { ShipmentsController } from '../../shipments/shipments.controller';
import { SettingsController } from '../../settings/settings.controller';
import { TrackingController } from '../../tracking/tracking.controller';

// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
function contextFor(handler: Function, user?: { sub: string; role: string }) {
  return {
    getHandler: () => handler,
    getClass: () => class Anything {},
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext;
}

describe('UserRateLimitGuard (27 Nov)', () => {
  const reflector = new Reflector();

  it('counts one bucket per rule and user', async () => {
    const assertAllowed = jest.fn().mockResolvedValue(undefined);
    const guard = new UserRateLimitGuard(reflector, { assertAllowed } as unknown as RateLimitService);

    await expect(guard.canActivate(contextFor(CommunicationController.prototype.sendMessage, { sub: 'user-1', role: 'CUSTOMER' }))).resolves.toBe(true);

    expect(assertAllowed).toHaveBeenCalledWith('user:chat-message:user-1', { limit: 60, windowMs: 5 * 60 * 1000, label: 'Message' });
  });

  it('passes the 429 from the rate-limit store to the caller', async () => {
    const assertAllowed = jest.fn().mockRejectedValue(new HttpException('Message rate limit reached. Try again later.', 429));
    const guard = new UserRateLimitGuard(reflector, { assertAllowed } as unknown as RateLimitService);

    await expect(guard.canActivate(contextFor(CommunicationController.prototype.sendMessage, { sub: 'user-1', role: 'DRIVER' }))).rejects.toThrow('rate limit reached');
  });

  it('does nothing on a route without a limit, or without a signed-in user', async () => {
    const assertAllowed = jest.fn();
    const guard = new UserRateLimitGuard(reflector, { assertAllowed } as unknown as RateLimitService);

    await expect(guard.canActivate(contextFor(function unlimited() {}, { sub: 'user-1', role: 'CUSTOMER' }))).resolves.toBe(true);
    await expect(guard.canActivate(contextFor(CommunicationController.prototype.sendMessage))).resolves.toBe(true);
    expect(assertAllowed).not.toHaveBeenCalled();
  });

  it('limits bookings and uploads, but never emergency alerts, safety incidents or trip GPS', () => {
    const ruleOf = (handler: unknown) => reflector.get(USER_RATE_LIMIT_KEY, handler as () => unknown);

    expect(ruleOf(ShipmentsController.prototype.create)).toEqual(USER_RATE_LIMITS.shipmentCreate);
    expect(ruleOf(CommunicationController.prototype.uploadMedia)).toEqual(USER_RATE_LIMITS.mediaUpload);
    for (const name of Object.getOwnPropertyNames(SettingsController.prototype)) {
      if (/emergency|safety/i.test(name)) expect(ruleOf((SettingsController.prototype as unknown as Record<string, unknown>)[name])).toBeUndefined();
    }
    for (const name of Object.getOwnPropertyNames(TrackingController.prototype)) {
      expect(ruleOf((TrackingController.prototype as unknown as Record<string, unknown>)[name])).toBeUndefined();
    }
  });
});
