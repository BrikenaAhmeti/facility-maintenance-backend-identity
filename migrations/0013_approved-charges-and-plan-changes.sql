CREATE TYPE "public"."invoice_kind" AS ENUM('initial', 'renewal', 'work_order', 'plan_change');--> statement-breakpoint
CREATE TYPE "public"."subscription_change_state" AS ENUM('quoted', 'awaiting_payment', 'scheduled', 'applied', 'blocked', 'superseded');--> statement-breakpoint
CREATE TYPE "public"."subscription_change_timing" AS ENUM('payment', 'renewal');--> statement-breakpoint
CREATE TABLE "layout_usage" (
	"client_id" uuid PRIMARY KEY NOT NULL,
	"snapshot" jsonb NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"event_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "work_order_charges" (
	"work_order_id" uuid PRIMARY KEY NOT NULL,
	"estimate_revision" integer NOT NULL,
	"approved_by" uuid NOT NULL,
	"invoice_id" uuid NOT NULL,
	"confirmed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "work_order_charges_invoice_id_unique" UNIQUE("invoice_id")
);
--> statement-breakpoint
CREATE TABLE "work_order_usage" (
	"client_id" uuid NOT NULL,
	"site_ref" uuid NOT NULL,
	"revision" bigint NOT NULL,
	"snapshot" jsonb NOT NULL,
	CONSTRAINT "work_order_usage_client_id_site_ref_pk" PRIMARY KEY("client_id","site_ref")
);
--> statement-breakpoint
CREATE TABLE "subscription_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subscription_id" uuid NOT NULL,
	"from_change_id" uuid,
	"plan_version_id" uuid NOT NULL,
	"selection" jsonb NOT NULL,
	"timing" "subscription_change_timing" NOT NULL,
	"state" "subscription_change_state" DEFAULT 'quoted' NOT NULL,
	"term_ends_at" timestamp with time zone NOT NULL,
	"proration" jsonb,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"applied_at" timestamp with time zone,
	"blocked_reason" text,
	CONSTRAINT "subscription_changes_expiry_check" CHECK ("subscription_changes"."expires_at" > "subscription_changes"."created_at"),
	CONSTRAINT "subscription_changes_proration_check" CHECK (("subscription_changes"."timing" = 'payment') = ("subscription_changes"."proration" is not null))
);
--> statement-breakpoint
ALTER TABLE "invoices" DROP CONSTRAINT "invoices_renewal_check";--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "kind" "invoice_kind" DEFAULT 'initial' NOT NULL;--> statement-breakpoint
UPDATE "invoices" SET "kind" = 'renewal' WHERE "renewal_on" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "plan_change_id" uuid;--> statement-breakpoint
ALTER TABLE "work_order_charges" ADD CONSTRAINT "work_order_charges_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_changes" ADD CONSTRAINT "subscription_changes_subscription_id_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."subscriptions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_changes" ADD CONSTRAINT "subscription_changes_plan_version_id_plan_versions_id_fk" FOREIGN KEY ("plan_version_id") REFERENCES "public"."plan_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_changes" ADD CONSTRAINT "subscription_changes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "subscription_changes_history_idx" ON "subscription_changes" USING btree ("subscription_id","state","applied_at");--> statement-breakpoint
CREATE UNIQUE INDEX "subscription_changes_one_pending" ON "subscription_changes" USING btree ("subscription_id") WHERE "subscription_changes"."state" in ('awaiting_payment', 'scheduled');--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_plan_change_id_subscription_changes_id_fk" FOREIGN KEY ("plan_change_id") REFERENCES "public"."subscription_changes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_plan_change_unique" ON "invoices" USING btree ("plan_change_id") WHERE "invoices"."kind" = 'plan_change';--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_initial_check" CHECK (("invoices"."sequence" = 1) = ("invoices"."kind" = 'initial'));--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_plan_change_check" CHECK (("invoices"."kind" <> 'plan_change' or "invoices"."plan_change_id" is not null)
      and ("invoices"."plan_change_id" is null or "invoices"."kind" in ('plan_change', 'renewal')));--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_renewal_check" CHECK (("invoices"."kind" = 'renewal') = ("invoices"."renewal_on" is not null));
