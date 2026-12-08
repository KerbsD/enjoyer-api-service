CREATE TABLE "checkout_attempts" (
	"table_session_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"submission_hash" text,
	"receipt" jsonb,
	CONSTRAINT "checkout_attempts_table_session_id_request_id_pk" PRIMARY KEY("table_session_id","request_id"),
	CONSTRAINT "checkout_attempts_receipt_check" CHECK (("checkout_attempts"."submission_hash" is null and "checkout_attempts"."receipt" is null)
        or ("checkout_attempts"."submission_hash" is not null and "checkout_attempts"."submission_hash" ~ '^[0-9a-f]{64}$'
          and "checkout_attempts"."receipt" is not null and jsonb_typeof("checkout_attempts"."receipt") = 'object'))
);
--> statement-breakpoint
ALTER TABLE "checkout_attempts" ADD CONSTRAINT "checkout_attempts_table_session_id_table_sessions_id_fk" FOREIGN KEY ("table_session_id") REFERENCES "public"."table_sessions"("id") ON DELETE cascade ON UPDATE no action;