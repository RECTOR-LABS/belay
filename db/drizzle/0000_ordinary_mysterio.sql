CREATE TABLE "cursors" (
	"stream" text NOT NULL,
	"entity" text NOT NULL,
	"last_slot" bigint NOT NULL,
	"last_seq" bigint NOT NULL,
	"network" text NOT NULL,
	"slot" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cursors_stream_entity_pk" PRIMARY KEY("stream","entity")
);
--> statement-breakpoint
CREATE TABLE "deliveries" (
	"channel" text NOT NULL,
	"message_id" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"state" text NOT NULL,
	"sent_at" timestamp with time zone,
	"acknowledged_at" timestamp with time zone,
	"network" text NOT NULL,
	"slot" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "deliveries_dedupe_key_unique" UNIQUE("dedupe_key")
);
--> statement-breakpoint
CREATE TABLE "events" (
	"event_id" text PRIMARY KEY NOT NULL,
	"signature" text NOT NULL,
	"ix_index" integer NOT NULL,
	"policy_pda" text NOT NULL,
	"kind" text NOT NULL,
	"payload_json" jsonb NOT NULL,
	"digest_sha256" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"network" text NOT NULL,
	"slot" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "order_records" (
	"signature" text PRIMARY KEY NOT NULL,
	"policy_pda" text NOT NULL,
	"agent_key" text NOT NULL,
	"market" text NOT NULL,
	"side" text NOT NULL,
	"notional_usd_cents" bigint NOT NULL,
	"risk_class" text NOT NULL,
	"outcome" text NOT NULL,
	"landed_slot" bigint,
	"network" text NOT NULL,
	"slot" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "policies" (
	"policy_pda" text PRIMARY KEY NOT NULL,
	"owner_wallet" text NOT NULL,
	"delegate_state" text NOT NULL,
	"max_leverage" integer NOT NULL,
	"max_notional_per_market_bp" integer NOT NULL,
	"max_notional_total_bp" integer NOT NULL,
	"daily_loss_limit_usd" bigint NOT NULL,
	"max_slippage_bp" integer NOT NULL,
	"auto_close_enabled" boolean DEFAULT false NOT NULL,
	"trip_state" text NOT NULL,
	"markets_allowlist" text[] NOT NULL,
	"agents_allowlist" text[] NOT NULL,
	"updated_slot" bigint NOT NULL,
	"network" text NOT NULL,
	"slot" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "refusals" (
	"id" text PRIMARY KEY NOT NULL,
	"signature" text NOT NULL,
	"policy_pda" text NOT NULL,
	"agent_key" text NOT NULL,
	"reason" text NOT NULL,
	"details_json" jsonb,
	"network" text NOT NULL,
	"slot" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "snapshots" (
	"policy_pda" text NOT NULL,
	"equity_usd_cents" bigint NOT NULL,
	"taken_at" timestamp with time zone NOT NULL,
	"writer" text NOT NULL,
	"signature" text NOT NULL,
	"network" text NOT NULL,
	"slot" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
