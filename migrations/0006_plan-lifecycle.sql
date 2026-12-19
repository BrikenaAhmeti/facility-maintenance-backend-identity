CREATE TYPE "public"."plan_version_status" AS ENUM('draft', 'published', 'archived');--> statement-breakpoint
CREATE TABLE "cities" (
	"code" text PRIMARY KEY NOT NULL,
	"name_en" text NOT NULL,
	"name_sq" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "plan_segments" (
	"plan_version_id" uuid NOT NULL,
	"segment_code" text NOT NULL,
	CONSTRAINT "plan_segments_plan_version_id_segment_code_pk" PRIMARY KEY("plan_version_id","segment_code")
);
--> statement-breakpoint
ALTER TABLE "plan_add_ons" ALTER COLUMN "price_cents" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "plan_limits" ALTER COLUMN "max_nodes" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "plan_limits" ALTER COLUMN "max_technicians" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "plan_add_ons" ADD COLUMN "required_category_code" text;--> statement-breakpoint
ALTER TABLE "plan_add_ons" ADD COLUMN "segment_codes" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "plan_add_ons" ADD COLUMN "extends_hours_24x7" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "plan_category_coverage" ADD COLUMN "emergency_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "plan_item_coverage" ADD COLUMN "emergency_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "plan_limits" ADD COLUMN "max_nodes_per_site" integer;--> statement-breakpoint
ALTER TABLE "plan_limits" ADD COLUMN "visits_per_site_per_year" integer;--> statement-breakpoint
ALTER TABLE "plan_limits" ADD COLUMN "registered_ac_units_per_site" integer;--> statement-breakpoint
ALTER TABLE "plan_limits" ADD COLUMN "ac_cleanings_per_site_per_year" integer;--> statement-breakpoint
ALTER TABLE "plan_versions" ADD COLUMN "status" "plan_version_status" DEFAULT 'draft' NOT NULL;--> statement-breakpoint
ALTER TABLE "plan_versions" ADD COLUMN "published_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "plan_segments" ADD CONSTRAINT "plan_segments_plan_version_id_plan_versions_id_fk" FOREIGN KEY ("plan_version_id") REFERENCES "public"."plan_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_segments" ADD CONSTRAINT "plan_segments_segment_code_customer_segments_code_fk" FOREIGN KEY ("segment_code") REFERENCES "public"."customer_segments"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
UPDATE "plan_versions" AS "offer"
SET "status" = CASE
	WHEN "offer"."version" = "latest"."version" THEN 'published'::"plan_version_status"
	ELSE 'archived'::"plan_version_status"
END
FROM (SELECT "code", max("version") AS "version" FROM "plan_versions" GROUP BY "code") AS "latest"
WHERE "offer"."code" = "latest"."code";--> statement-breakpoint
INSERT INTO "plan_segments" ("plan_version_id", "segment_code")
SELECT "plan_versions"."id", "customer_segments"."code"
FROM "plan_versions" CROSS JOIN "customer_segments";--> statement-breakpoint
CREATE UNIQUE INDEX "plan_versions_published_code_unique" ON "plan_versions" USING btree ("code") WHERE "plan_versions"."status" = 'published';--> statement-breakpoint
ALTER TABLE "plan_category_coverage" ADD CONSTRAINT "plan_category_coverage_emergency_check" CHECK (not "plan_category_coverage"."emergency_only" or "plan_category_coverage"."covered");--> statement-breakpoint
ALTER TABLE "plan_item_coverage" ADD CONSTRAINT "plan_item_coverage_emergency_check" CHECK (not "plan_item_coverage"."emergency_only" or "plan_item_coverage"."covered");--> statement-breakpoint
ALTER TABLE "plan_limits" ADD CONSTRAINT "plan_limits_max_nodes_per_site_check" CHECK ("plan_limits"."max_nodes_per_site" >= 0);--> statement-breakpoint
ALTER TABLE "plan_limits" ADD CONSTRAINT "plan_limits_visits_check" CHECK ("plan_limits"."visits_per_site_per_year" >= 0);--> statement-breakpoint
ALTER TABLE "plan_limits" ADD CONSTRAINT "plan_limits_registered_ac_units_check" CHECK ("plan_limits"."registered_ac_units_per_site" >= 0);--> statement-breakpoint
ALTER TABLE "plan_limits" ADD CONSTRAINT "plan_limits_ac_cleanings_check" CHECK ("plan_limits"."ac_cleanings_per_site_per_year" >= 0);
