CREATE TABLE "limits" (
	"tenant" text NOT NULL,
	"version" integer NOT NULL,
	"doc" text NOT NULL,
	CONSTRAINT "limits_tenant_version_pk" PRIMARY KEY("tenant","version")
);
--> statement-breakpoint
ALTER TABLE "holds" ADD COLUMN "created" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "holds_tenant_created_index" ON "holds" USING btree ("tenant","created");