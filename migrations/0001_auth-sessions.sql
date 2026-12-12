CREATE TYPE "public"."auth_client" AS ENUM('web', 'mobile');--> statement-breakpoint
ALTER TABLE "refresh_tokens" ADD COLUMN "session_id" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "refresh_tokens" ADD COLUMN "client" "auth_client" DEFAULT 'web' NOT NULL;