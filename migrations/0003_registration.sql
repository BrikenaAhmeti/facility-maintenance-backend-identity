ALTER TABLE "registration_requests" ALTER COLUMN "status" DROP DEFAULT;--> statement-breakpoint
ALTER TYPE "public"."registration_request_status" RENAME TO "registration_request_status_old";--> statement-breakpoint
CREATE TYPE "public"."registration_request_status" AS ENUM ('pending_verification', 'pending', 'approved', 'rejected');--> statement-breakpoint
ALTER TABLE "registration_requests" ALTER COLUMN "status" TYPE "public"."registration_request_status"
    USING "status"::text::"public"."registration_request_status";--> statement-breakpoint
ALTER TABLE "registration_requests" ALTER COLUMN "status" SET DEFAULT 'pending_verification';--> statement-breakpoint
DROP TYPE "public"."registration_request_status_old";--> statement-breakpoint
ALTER TABLE "email_verifications" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "registration_requests" ADD COLUMN "language" "user_language" DEFAULT 'en' NOT NULL;--> statement-breakpoint
ALTER TABLE "registration_requests" ADD COLUMN "reason" text;--> statement-breakpoint
CREATE INDEX "registration_requests_email_idx" ON "registration_requests" USING btree (lower("email"));
