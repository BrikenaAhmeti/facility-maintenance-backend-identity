CREATE TYPE "public"."renewal_reminder_kind" AS ENUM('missed', 'warning', 'suspended', 'restored');--> statement-breakpoint
CREATE TABLE "renewal_recovery_links" (
	"subscription_id" uuid PRIMARY KEY NOT NULL,
	"id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"renewal_on" date NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "renewal_recovery_links_id_unique" UNIQUE("id"),
	CONSTRAINT "renewal_recovery_links_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "renewal_reminders" (
	"subscription_id" uuid NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"kind" "renewal_reminder_kind" NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	CONSTRAINT "renewal_reminders_subscription_id_due_at_kind_pk" PRIMARY KEY("subscription_id","due_at","kind")
);
--> statement-breakpoint
CREATE TABLE "client_access_revisions" (
	"organization_id" uuid PRIMARY KEY NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "owner_id" uuid;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "anchor_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "demo" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "billing_suspended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "renewal_recovery_links" ADD CONSTRAINT "renewal_recovery_links_subscription_id_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."subscriptions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "renewal_recovery_links" ADD CONSTRAINT "renewal_recovery_links_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "renewal_reminders" ADD CONSTRAINT "renewal_reminders_subscription_id_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."subscriptions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_access_revisions" ADD CONSTRAINT "client_access_revisions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "subscriptions_owner_idx" ON "subscriptions" USING btree ("owner_id");--> statement-breakpoint
UPDATE "subscriptions" AS subscription
SET "owner_id" = owner."id"
FROM "registration_requests" AS registration
JOIN "users" AS owner ON lower(owner."email") = lower(registration."email")
WHERE subscription."registration_request_id" = registration."id"
  AND owner."organization_id" = subscription."organization_id"
  AND owner."role" = 'client_admin';--> statement-breakpoint
UPDATE "subscriptions" AS subscription
SET "anchor_at" = term."starts_at"
FROM "invoices" AS invoice
JOIN "subscription_terms" AS term ON term."invoice_id" = invoice."id"
WHERE invoice."subscription_id" = subscription."id" AND invoice."sequence" = 1;
