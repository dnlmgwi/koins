CREATE TABLE "api_keys" (
	"id" text PRIMARY KEY NOT NULL,
	"application" text NOT NULL,
	"name" text NOT NULL,
	"merchants" text[],
	"permissions" text[] NOT NULL,
	"hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "beneficiaries" (
	"tenant" text NOT NULL,
	"id" text NOT NULL,
	"phone" text NOT NULL,
	"network" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "beneficiaries_tenant_id_pk" PRIMARY KEY("tenant","id")
);
--> statement-breakpoint
CREATE TABLE "installation" (
	"one" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"environment" text NOT NULL,
	CONSTRAINT "installation_one_row" CHECK ("installation"."one")
);
