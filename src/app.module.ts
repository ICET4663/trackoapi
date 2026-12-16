import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { StorageLinksInterceptor } from './common/storage-links.interceptor';
import { AuthModule } from './auth/auth.module';
import { CommunicationModule } from './communication/communication.module';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { RolesGuard } from './common/guards/roles.guard';
import { UserRateLimitGuard } from './common/guards/user-rate-limit.guard';
import { DeploymentConfigModule } from './config/deployment-config.module';
import { DataModule } from './data/data.module';
import { DemoBootstrapController } from './demo-bootstrap.controller';
import { DemoReadinessController } from './demo-readiness.controller';
import { HealthController } from './health.controller';
import { IntegrationsModule } from './integrations/integrations.module';
import { KycModule } from './kyc/kyc.module';
import { LegalModule } from './legal/legal.module';
import { NotificationsModule } from './notifications/notifications.module';
import { OperationsModule } from './operations/operations.module';
import { PortalModule } from './portal/portal.module';
import { PrismaModule } from './prisma/prisma.module';
import { SettingsModule } from './settings/settings.module';
import { ShipmentsModule } from './shipments/shipments.module';
import { TelemetryModule } from './telemetry/telemetry.module';
import { TrackingModule } from './tracking/tracking.module';
import { UsersModule } from './users/users.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    DeploymentConfigModule,
    PrismaModule,
    UsersModule,
    AuthModule,
    LegalModule,
    PortalModule,
    SettingsModule,
    KycModule,
    IntegrationsModule,
    DataModule,
    ShipmentsModule,
    NotificationsModule,
    OperationsModule,
    TrackingModule,
    CommunicationModule,
    TelemetryModule,
  ],
  controllers: [HealthController, DemoReadinessController, DemoBootstrapController],
  providers: [
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    // After the two above: needs the signed-in user.
    { provide: APP_GUARD, useClass: UserRateLimitGuard },
    // Replies carry expiring file links, never the permanent storage address.
    { provide: APP_INTERCEPTOR, useClass: StorageLinksInterceptor },
  ],
})
export class AppModule {}
