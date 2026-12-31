CREATE TABLE "attempts" (
	"key" text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TABLE "balances" (
	"account" text PRIMARY KEY NOT NULL,
	"tenant" text NOT NULL,
	"minor" bigint NOT NULL,
	CONSTRAINT "wallets_not_negative" CHECK ("balances"."minor" >= 0 OR "balances"."account" NOT LIKE '["wallet"%')
);
--> statement-breakpoint
CREATE TABLE "effects" (
	"key" text PRIMARY KEY NOT NULL,
	"doc" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "holds" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "holds_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"tenant" text NOT NULL,
	"operation" text NOT NULL,
	"plan" text NOT NULL,
	"connection" text NOT NULL,
	"open" boolean NOT NULL,
	"doc" text NOT NULL,
	CONSTRAINT "holds_tenant_operation_plan_connection_unique" UNIQUE("tenant","operation","plan","connection")
);
--> statement-breakpoint
CREATE TABLE "journals" (
	"seq" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "journals_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text NOT NULL,
	"tenant" text NOT NULL,
	"doc" text NOT NULL,
	CONSTRAINT "journals_id_unique" UNIQUE("id")
);
--> statement-breakpoint
CREATE TABLE "operations" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant" text NOT NULL,
	"status" text NOT NULL,
	"revision" integer NOT NULL,
	"next_at" bigint,
	"attempts" text[] NOT NULL,
	"doc" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "wallets" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "wallets_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"tenant" text NOT NULL,
	"id" text NOT NULL,
	"key" text NOT NULL,
	"doc" text NOT NULL,
	CONSTRAINT "wallets_tenant_id_pk" PRIMARY KEY("tenant","id"),
	CONSTRAINT "wallets_tenant_key_unique" UNIQUE("tenant","key")
);
--> statement-breakpoint
CREATE INDEX "balances_tenant_index" ON "balances" USING btree ("tenant");--> statement-breakpoint
CREATE INDEX "holds_connection_index" ON "holds" USING btree ("connection") WHERE "holds"."open";--> statement-breakpoint
CREATE INDEX "holds_tenant_index" ON "holds" USING btree ("tenant") WHERE "holds"."open";--> statement-breakpoint
CREATE INDEX "journals_tenant_seq_index" ON "journals" USING btree ("tenant","seq");--> statement-breakpoint
CREATE INDEX "operations_next_at_index" ON "operations" USING btree ("next_at");--> statement-breakpoint
CREATE INDEX "operations_attempts_index" ON "operations" USING gin ("attempts");