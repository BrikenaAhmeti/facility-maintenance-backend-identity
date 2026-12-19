import { Module } from '@nestjs/common';
import { AccessTokenSigner } from './auth/access-token';
import {
  ActivateHandler,
  ForgotPasswordHandler,
  ResetPasswordHandler,
} from './auth/account-commands';
import { LoginHandler, LogoutHandler, RefreshHandler } from './auth/auth-commands';
import { AuthController } from './auth/auth-controller';
import { AuthKeys } from './auth/auth-keys';
import { AuthRateLimit, LoginIpGuard } from './auth/auth-rate-limit';
import { AuthSessions } from './auth/auth-sessions';
import { IdentityEvents } from './auth/identity-events';
import { StartCheckoutHandler } from './checkout/checkout-commands';
import { CheckoutController } from './checkout/checkout-controller';
import { GetCheckoutHandler } from './checkout/checkout-queries';
import { SettlePaymentHandler } from './checkout/payment-settlement';
import { TestPaymentAdapter } from './checkout/test-payment-adapter';
import { CreateClientHandler, UpdateClientHandler } from './clients/client-commands';
import { ClientController } from './clients/client-controller';
import { GetClientHandler, ListClientsHandler } from './clients/client-queries';
import { Database } from './database/database';
import { HealthController } from './health/health-controller';
import { EditCatalogHandler, ListCatalogHandler } from './plans/catalog-commands';
import { CatalogController } from './plans/catalog-controller';
import { ChangePlanHandler } from './plans/plan-commands';
import { PlanController } from './plans/plan-controller';
import { ListPlansHandler, ListPlanVersionsHandler } from './plans/plan-queries';
import { CreateQuoteHandler } from './quotes/quote-command';
import { QuoteController } from './quotes/quote-controller';
import {
  ResendVerificationHandler,
  SubmitRegistrationHandler,
  VerifyRegistrationHandler,
} from './registration/registration-commands';
import { RegistrationController } from './registration/registration-controller';
import {
  GetRegistrationHandler,
  ListRegistrationsHandler,
} from './registration/registration-queries';
import { ReviewRegistrationHandler } from './registration/registration-review';
import { SharedModule } from './shared/shared-module';
import {
  ChangePasswordHandler,
  GetProfileHandler,
  UpdateProfileHandler,
} from './users/profile-commands';
import { ProfileController } from './users/profile-controller';
import {
  InviteUserHandler,
  ResendInvitationHandler,
  UpdateUserHandler,
  UpdateUserStatusHandler,
} from './users/user-management-commands';
import { UserManagementController } from './users/user-management-controller';
import { ListUsersHandler } from './users/user-management-queries';

@Module({
  imports: [SharedModule.forService('identity')],
  controllers: [
    HealthController,
    AuthController,
    ProfileController,
    RegistrationController,
    UserManagementController,
    ClientController,
    CatalogController,
    PlanController,
    QuoteController,
    CheckoutController,
  ],
  providers: [
    Database,
    AuthKeys,
    AccessTokenSigner,
    AuthSessions,
    AuthRateLimit,
    LoginIpGuard,
    IdentityEvents,
    LoginHandler,
    RefreshHandler,
    LogoutHandler,
    ActivateHandler,
    ForgotPasswordHandler,
    ResetPasswordHandler,
    GetProfileHandler,
    UpdateProfileHandler,
    ChangePasswordHandler,
    SubmitRegistrationHandler,
    VerifyRegistrationHandler,
    ResendVerificationHandler,
    ListRegistrationsHandler,
    GetRegistrationHandler,
    ReviewRegistrationHandler,
    InviteUserHandler,
    ListUsersHandler,
    UpdateUserHandler,
    UpdateUserStatusHandler,
    ResendInvitationHandler,
    CreateClientHandler,
    UpdateClientHandler,
    ListClientsHandler,
    GetClientHandler,
    EditCatalogHandler,
    ListCatalogHandler,
    ChangePlanHandler,
    ListPlansHandler,
    ListPlanVersionsHandler,
    CreateQuoteHandler,
    StartCheckoutHandler,
    GetCheckoutHandler,
    TestPaymentAdapter,
    SettlePaymentHandler,
  ],
})
export class AppModule {}
