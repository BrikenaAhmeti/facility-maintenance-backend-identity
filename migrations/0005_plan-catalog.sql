CREATE TABLE "customer_segments" (
	"code" text PRIMARY KEY NOT NULL,
	"organization_type" "organization_type" NOT NULL,
	"name_en" text NOT NULL,
	"name_sq" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "plan_add_ons" (
	"plan_version_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name_en" text NOT NULL,
	"name_sq" text NOT NULL,
	"price_cents" integer NOT NULL,
	CONSTRAINT "plan_add_ons_plan_version_id_code_pk" PRIMARY KEY("plan_version_id","code"),
	CONSTRAINT "plan_add_ons_price_check" CHECK ("plan_add_ons"."price_cents" >= 0)
);
--> statement-breakpoint
CREATE TABLE "plan_category_coverage" (
	"plan_version_id" uuid NOT NULL,
	"category_code" text NOT NULL,
	"covered" boolean NOT NULL,
	CONSTRAINT "plan_category_coverage_plan_version_id_category_code_pk" PRIMARY KEY("plan_version_id","category_code")
);
--> statement-breakpoint
CREATE TABLE "plan_item_coverage" (
	"plan_version_id" uuid NOT NULL,
	"item_type_id" text NOT NULL,
	"covered" boolean NOT NULL,
	CONSTRAINT "plan_item_coverage_plan_version_id_item_type_id_pk" PRIMARY KEY("plan_version_id","item_type_id")
);
--> statement-breakpoint
CREATE TABLE "plan_limits" (
	"plan_version_id" uuid PRIMARY KEY NOT NULL,
	"max_nodes" integer NOT NULL,
	"max_technicians" integer NOT NULL,
	CONSTRAINT "plan_limits_max_nodes_check" CHECK ("plan_limits"."max_nodes" >= 0),
	CONSTRAINT "plan_limits_max_technicians_check" CHECK ("plan_limits"."max_technicians" >= 0)
);
--> statement-breakpoint
CREATE TABLE "plan_service_hours" (
	"plan_version_id" uuid NOT NULL,
	"iso_weekday" integer NOT NULL,
	"opens_at" time NOT NULL,
	"closes_at" time NOT NULL,
	"time_zone" text NOT NULL,
	CONSTRAINT "plan_service_hours_plan_version_id_iso_weekday_opens_at_pk" PRIMARY KEY("plan_version_id","iso_weekday","opens_at"),
	CONSTRAINT "plan_service_hours_weekday_check" CHECK ("plan_service_hours"."iso_weekday" between 1 and 7),
	CONSTRAINT "plan_service_hours_window_check" CHECK ("plan_service_hours"."opens_at" < "plan_service_hours"."closes_at")
);
--> statement-breakpoint
CREATE TABLE "plan_site_pricing" (
	"plan_version_id" uuid PRIMARY KEY NOT NULL,
	"included_sites" integer NOT NULL,
	"extra_site_price_cents" integer NOT NULL,
	CONSTRAINT "plan_site_pricing_included_sites_check" CHECK ("plan_site_pricing"."included_sites" >= 0),
	CONSTRAINT "plan_site_pricing_extra_site_price_check" CHECK ("plan_site_pricing"."extra_site_price_cents" >= 0)
);
--> statement-breakpoint
CREATE TABLE "plan_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"version" integer NOT NULL,
	"maintenance_mode" "maintenance_mode" NOT NULL,
	"billing_interval_months" integer NOT NULL,
	"base_price_cents" integer NOT NULL,
	CONSTRAINT "plan_versions_version_check" CHECK ("plan_versions"."version" > 0),
	CONSTRAINT "plan_versions_billing_interval_check" CHECK ("plan_versions"."billing_interval_months" > 0),
	CONSTRAINT "plan_versions_base_price_check" CHECK ("plan_versions"."base_price_cents" >= 0)
);
--> statement-breakpoint
ALTER TABLE "plan_add_ons" ADD CONSTRAINT "plan_add_ons_plan_version_id_plan_versions_id_fk" FOREIGN KEY ("plan_version_id") REFERENCES "public"."plan_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_category_coverage" ADD CONSTRAINT "plan_category_coverage_plan_version_id_plan_versions_id_fk" FOREIGN KEY ("plan_version_id") REFERENCES "public"."plan_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_item_coverage" ADD CONSTRAINT "plan_item_coverage_plan_version_id_plan_versions_id_fk" FOREIGN KEY ("plan_version_id") REFERENCES "public"."plan_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_limits" ADD CONSTRAINT "plan_limits_plan_version_id_plan_versions_id_fk" FOREIGN KEY ("plan_version_id") REFERENCES "public"."plan_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_service_hours" ADD CONSTRAINT "plan_service_hours_plan_version_id_plan_versions_id_fk" FOREIGN KEY ("plan_version_id") REFERENCES "public"."plan_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_site_pricing" ADD CONSTRAINT "plan_site_pricing_plan_version_id_plan_versions_id_fk" FOREIGN KEY ("plan_version_id") REFERENCES "public"."plan_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "plan_versions_code_version_unique" ON "plan_versions" USING btree ("code","version");