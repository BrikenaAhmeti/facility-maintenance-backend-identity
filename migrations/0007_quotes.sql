CREATE TABLE "quotes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"buyer_email" text NOT NULL,
	"plan_version_id" uuid NOT NULL,
	"snapshot" jsonb NOT NULL,
	"monthly_total_cents" integer NOT NULL,
	"annual_total_cents" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "quotes_monthly_total_check" CHECK ("quotes"."monthly_total_cents" >= 0),
	CONSTRAINT "quotes_annual_total_check" CHECK ("quotes"."annual_total_cents" = "quotes"."monthly_total_cents"::bigint * 10),
	CONSTRAINT "quotes_lifetime_check" CHECK ("quotes"."expires_at" = "quotes"."created_at" + interval '30 minutes')
);
--> statement-breakpoint
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_plan_version_id_plan_versions_id_fk" FOREIGN KEY ("plan_version_id") REFERENCES "public"."plan_versions"("id") ON DELETE restrict ON UPDATE no action;