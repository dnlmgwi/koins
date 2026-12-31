CREATE TABLE "approvers" (
	"id" text PRIMARY KEY NOT NULL,
	"application" text NOT NULL,
	"name" text NOT NULL,
	"public_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
DROP INDEX "holds_tenant_created_index";--> statement-breakpoint
ALTER TABLE "holds" ADD COLUMN "spent" bigint;--> statement-breakpoint
CREATE INDEX "holds_tenant_created_spent_index" ON "holds" USING btree ("tenant","created","spent") WHERE "holds"."spent" IS NOT NULL;