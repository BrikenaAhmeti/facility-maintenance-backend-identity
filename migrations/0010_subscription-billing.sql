CREATE TYPE "public"."payment_method" AS ENUM('test', 'cash');--> statement-breakpoint
CREATE TABLE "cash_corrections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"invoice_id" uuid NOT NULL,
	"recorded_by" uuid NOT NULL,
	"delta_cents" integer NOT NULL,
	"reason" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cash_corrections_delta_check" CHECK ("cash_corrections"."delta_cents" <> 0),
	CONSTRAINT "cash_corrections_reason_check" CHECK (length(trim("cash_corrections"."reason")) > 0)
);
--> statement-breakpoint
CREATE TABLE "cash_payments" (
	"invoice_id" uuid PRIMARY KEY NOT NULL,
	"collector_id" uuid NOT NULL,
	"amount_cents" integer NOT NULL,
	"reference" text NOT NULL,
	"collected_on" date NOT NULL,
	"paid_through" date NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cash_payments_amount_check" CHECK ("cash_payments"."amount_cents" > 0)
);
--> statement-breakpoint
CREATE TABLE "cash_recording_permissions" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"granted" boolean NOT NULL,
	"changed_by" uuid NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "client_access_grants" (
	"organization_id" uuid PRIMARY KEY NOT NULL,
	"granted_by" uuid NOT NULL,
	"reason" text NOT NULL,
	"granted_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "client_access_grants_term_check" CHECK ("client_access_grants"."expires_at" > "client_access_grants"."granted_at"),
	CONSTRAINT "client_access_grants_reason_check" CHECK (length(trim("client_access_grants"."reason")) > 0)
);
--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "renewal_on" date;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "periods" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN "method" "payment_method" DEFAULT 'test' NOT NULL;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "cancel_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "cash_corrections" ADD CONSTRAINT "cash_corrections_invoice_id_cash_payments_invoice_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."cash_payments"("invoice_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cash_corrections" ADD CONSTRAINT "cash_corrections_recorded_by_users_id_fk" FOREIGN KEY ("recorded_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cash_payments" ADD CONSTRAINT "cash_payments_invoice_id_receipts_invoice_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."receipts"("invoice_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cash_payments" ADD CONSTRAINT "cash_payments_collector_id_users_id_fk" FOREIGN KEY ("collector_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cash_recording_permissions" ADD CONSTRAINT "cash_recording_permissions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cash_recording_permissions" ADD CONSTRAINT "cash_recording_permissions_changed_by_users_id_fk" FOREIGN KEY ("changed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_access_grants" ADD CONSTRAINT "client_access_grants_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_access_grants" ADD CONSTRAINT "client_access_grants_granted_by_users_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cash_corrections_invoice_idx" ON "cash_corrections" USING btree ("invoice_id");--> statement-breakpoint
CREATE UNIQUE INDEX "cash_payments_reference_unique" ON "cash_payments" USING btree (lower("reference"));--> statement-breakpoint
CREATE INDEX "subscriptions_organization_idx" ON "subscriptions" USING btree ("organization_id");--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_subscription_renewal_unique" UNIQUE("subscription_id","renewal_on");--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_periods_check" CHECK ("invoices"."periods" between 1 and 12);--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_renewal_check" CHECK (("invoices"."sequence" = 1) = ("invoices"."renewal_on" is null));