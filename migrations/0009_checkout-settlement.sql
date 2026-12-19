CREATE TYPE "public"."payment_outcome" AS ENUM('success', 'decline', 'cancel');--> statement-breakpoint
ALTER TYPE "public"."payment_attempt_status" ADD VALUE 'cancelled';--> statement-breakpoint
CREATE TABLE "payment_results" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"payment_attempt_id" uuid NOT NULL,
	"outcome" "payment_outcome" NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "subscription_terms" (
	"invoice_id" uuid PRIMARY KEY NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	CONSTRAINT "subscription_terms_dates_check" CHECK ("subscription_terms"."ends_at" > "subscription_terms"."starts_at")
);
--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "organization_id" uuid;--> statement-breakpoint
ALTER TABLE "payment_results" ADD CONSTRAINT "payment_results_payment_attempt_id_payment_attempts_id_fk" FOREIGN KEY ("payment_attempt_id") REFERENCES "public"."payment_attempts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_terms" ADD CONSTRAINT "subscription_terms_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;