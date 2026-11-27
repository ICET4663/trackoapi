import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RateLimitService } from '../../auth/rate-limit.service';
import { USER_RATE_LIMIT_KEY, type UserRateLimitRule } from '../decorators/user-rate-limit.decorator';
import type { AuthUser } from '../types/auth-user';

// Registered after JwtAuthGuard and RolesGuard, so request.user is already set. Counts live
// in the shared RateLimitBucket table (one bucket per rule and user), and the store being
// unreachable lets the request through, the same as the sign-in limits.
@Injectable()
export class UserRateLimitGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly rateLimit: RateLimitService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const rule = this.reflector.getAllAndOverride<UserRateLimitRule | undefined>(USER_RATE_LIMIT_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!rule) return true;

    const request = context.switchToHttp().getRequest<{ user?: AuthUser }>();
    const userId = request.user?.sub;
    if (!userId) return true;

    await this.rateLimit.assertAllowed(`user:${rule.name}:${userId}`, {
      limit: rule.limit,
      windowMs: rule.windowMs,
      label: rule.label,
    });
    return true;
  }
}
