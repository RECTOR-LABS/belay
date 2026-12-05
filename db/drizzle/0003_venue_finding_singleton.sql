CREATE TABLE "venue_findings" (
	"network" text PRIMARY KEY NOT NULL,
	"oracle_age_slots" bigint NOT NULL,
	"venue_accepted_risk_increase" jsonb NOT NULL,
	"venue_accepted_reduce_only" jsonb NOT NULL,
	"signature" text NOT NULL,
	"slot" bigint NOT NULL,
	"measured_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
