-- One row per company identity provider (single sign-on). Registered through the guarded
-- /sso/register route (see src/sso-policy.ts), never typed in by hand.
-- Note: oidcConfig holds the provider's client secret as part of its JSON.
create table "ssoProvider" ("id" text not null primary key, "issuer" text not null, "oidcConfig" text, "samlConfig" text, "userId" text not null references "user" ("id") on delete cascade, "providerId" text not null unique, "organizationId" text, "domain" text not null);
