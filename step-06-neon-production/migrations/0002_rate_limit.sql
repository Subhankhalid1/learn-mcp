-- Counts for the rate limiter (see rateLimit in src/auth-options.ts). One row per caller
-- address and path, so that limits hold even when a different Worker copy answers.
create table "rateLimit" ("id" text not null primary key, "key" text not null unique, "count" integer not null, "lastRequest" bigint not null);
