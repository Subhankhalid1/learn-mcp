Live MCP URL: https://learn-mcp-step-04.mcp-forall.workers.dev/mcp

Project defence recording: https://www.loom.com/share/82a79d45ba2f4f0fbb1da5a74e75e6b4

# Step 04 notes: Authorization with Better Auth and D1

Status after instruction 9 (single sign-on, which is optional, deployed, and switched off until a company is approved): Better Auth runs in the Worker on D1, **`/mcp` requires a valid access token**, every tool knows who is calling, **each person sees only their own notes**, an admin-only tool lists a company's members, and a company can bring its own identity provider so its staff sign in with their company accounts.

## How a connection works

1. A client calls `/mcp` with no token and gets a `401` whose `WWW-Authenticate` header points to the discovery documents.
2. `/.well-known/oauth-protected-resource` names the protected resource (`<BETTER_AUTH_URL>/mcp`) and its authorization server.
3. `/.well-known/oauth-authorization-server/api/auth` says where to sign in, where to exchange codes, where the keys are, and how clients may identify themselves.
4. The client identifies itself (CIMD or DCR, below), then sends the person to `/api/auth/oauth2/authorize`.
5. Better Auth sends the browser through our pages: `/sign-in`, then `/select-organization` (which carries straight on if the person has one company), then `/consent`.
6. The client exchanges the code at `/api/auth/oauth2/token` and gets a signed token. Its audience is our `/mcp` address, and a claim carries the company the person chose.

## Which client registration Claude and ChatGPT use

| | How the client identifies itself |
|---|---|
| **Claude** | Uses a Client ID Metadata Document (CIMD) at `https://claude.ai/oauth/mcp-oauth-client-metadata` **only if** our metadata advertises both `client_id_metadata_document_supported: true` and `"none"` in `token_endpoint_auth_methods_supported`. Otherwise it falls back to Dynamic Client Registration (DCR). Its callback is `https://claude.ai/api/mcp/auth_callback`. |
| **ChatGPT** | Uses fixed credentials if you give them. Otherwise it can use CIMD (`https://chatgpt.com/oauth/client.json`, callback `https://chatgpt.com/connector_platform_oauth_redirect`) when our metadata advertises it **and the person creating the plugin chooses CIMD**, or DCR if that is configured. It prefers CIMD when both are available. |

This server supports **CIMD first** and keeps **DCR only as an off-by-default fallback**. Our metadata advertises both of Claude's conditions (checked in `test/auth.test.ts`).

**What I verified against a local Worker, using the real documents:** Claude's document is fetched, accepted, and the sign-in flow carries on. A client ID on a host that is not on the allowlist, a plain-`http` client ID, and Claude's client ID with a redirect address it did not declare are all refused (`scripts/e2e-cimd.mjs`).

**ChatGPT and CIMD: a local-only problem, not a deployed one.** When a Worker running on my computer (`wrangler dev`) fetched `https://chatgpt.com/oauth/client.json`, chatgpt.com answered **403** (Cloudflare's bot protection), whatever headers I sent, while `curl` got 200. **On the deployed Worker the same document is fetched and accepted**: the live database holds a `ChatGPT` client created from it (token method `private_key_jwt`, redirect `https://chatgpt.com/connector_platform_oauth_redirect`), next to the `Claude` one (token method `none`, redirect `https://claude.ai/api/mcp/auth_callback`). What I have **not** been able to test is ChatGPT's later step: with `private_key_jwt` it proves who it is with a signed assertion, and the server must fetch ChatGPT's public keys from `https://chatgpt.com/oauth/jwks.json`. That host is on the allowlist and shares the document's origin, so my guard allows it, but only a real ChatGPT connection will show whether that fetch succeeds. If ChatGPT fails to connect, that is the first place to look, and the fallbacks are DCR (set `ALLOW_DYNAMIC_CLIENT_REGISTRATION` to `"true"`, with the risk above) or fixed client credentials.

## What each Better Auth setting does

All of these are in `src/auth-options.ts`.

| Setting | What it does and why |
|---|---|
| `database: env.DB` | Stores users, sessions, companies and OAuth records in D1. |
| `secret` | Signs and encrypts cookies and tokens. At least 32 random characters. Set with `wrangler secret put BETTER_AUTH_SECRET`, and in `.dev.vars` locally. |
| `baseURL` | The public address of the Worker. Every sign-in and OAuth address is built from it, and it is the token issuer. From the `BETTER_AUTH_URL` setting. |
| `emailAndPassword: { enabled: true }` | People sign in with an email and a password (at least 8 characters). Better Auth hashes the password. |
| `disabledPaths: ["/token"]` | Turns off Better Auth's own `/token`. Clients use the OAuth `/oauth2/token`. |
| `rateLimit: { enabled: true, storage: "database" }` | Turns on Better Auth's rate limits (3 sign-ins or sign-ups per 10 seconds from one address, 100 requests per 10 seconds elsewhere). Better Auth only switches them on when it detects production, which a Worker never does, so they were **off** until the security review. The counts are in the `rateLimit` table, because each Worker copy has its own memory. |
| `advanced.ipAddress.ipAddressHeaders: ["cf-connecting-ip"]` | Workers don't get `X-Forwarded-For`, which Better Auth reads for rate limiting. Cloudflare puts the caller's address in this header. |
| `jwt({ disableSettingJwtHeader: true })` | Signs the access tokens (EdDSA) and publishes the public keys at `/api/auth/jwks`, so `/mcp` can verify them. Required by the MCP plugin. |
| `organization({ creatorRole: "admin", allowUserToCreateOrganization: false })` | Companies, members and roles. The person who creates a company is its `admin`, and people added later are `member`. Signed-in users can't create extra companies, so only our sign-up hook makes them. The plugin also has an `owner` role, which nobody is given. |
| `databaseHooks.user.create.after` | On first sign-up, creates the person's personal company, with them as `admin`. |
| `databaseHooks.session.create.before` | Starts each new session in the person's company. |
| `mcp({ loginPage, consentPage, resource })` | Makes Better Auth the OAuth server for MCP clients. `resource` is our `/mcp` address, and becomes the token's audience. The pages are ours. |
| `mcp({ postLogin })` | After sign-in and before consent, asks which company the connection is for (skipped for a person with one). The choice is stored with the consent. |
| `mcp({ customAccessTokenClaims })` | Copies that company into the token as `https://stockroom.example/org_id`, which is where `/mcp` will read it. The **role is deliberately not in the token**: it is looked up in D1 on every request, so a demotion takes effect at once. |
| `mcp({ allowDynamicClientRegistration, allowUnauthenticatedClientRegistration })` | The DCR fallback, both set from `ALLOW_DYNAMIC_CLIENT_REGISTRATION`. **Off by default.** When on, anyone on the internet can register a client with a name of their choosing, so turn it on only if a client cannot connect another way. |
| `trustedOrigins` (a function) | Which websites may send requests and be redirected to: this server, and on the three single sign-on routes only, the identity providers Stockroom approved. Better Auth also fetches a provider's published settings only from these origins, which keeps a registrant from pointing the server at an internal address. |
| `sso({ providersLimit: 3 })` | At most three providers per person. Who may register one is decided by the company-admin check and the registration guard (see "Single sign-on"). |
| `sso({ organizationProvisioning: { defaultRole: "member" } })` | Someone who signs in through a company's provider joins THAT company as a plain `member`. There is deliberately no `getRole`: a group or role claim at the provider must never be able to make someone an admin here. |
| `sso({ trustEmailVerified: false })` and `defaultOverrideUserInfo: false` | The provider's "email verified" claim is not believed, so an SSO sign-in is never linked to an existing account by email, and the provider cannot overwrite a person's name or email on later sign-ins. |
| `databaseHooks.user.create.before` | A NEW person arriving through a provider must have an email at the domain Stockroom approved for it. |
| `cimd({ metadataProfile: "mcp-2026-07-28" })` | Lets clients identify themselves with a URL. The profile adds the fields MCP requires. |
| `cimd({ isMetadataDocumentUrlAllowed })` | Only `https://claude.ai/...` and `https://chatgpt.com/...` addresses may supply a client document. |
| `cimd({ fetchClientMetadataResource })` | Our own fetch in `src/cimd-fetch.ts` (below). |

## Why CIMD uses an allowlist

Better Auth's CIMD docs ask for a transport that resolves the hostname once, rejects private addresses and connects to the address it checked. **Workers can't do that:** `fetch()` gives no control over the address it connects to, and Better Auth warns that checking DNS and then calling `fetch` is open to DNS rebinding. So `src/cimd-fetch.ts` uses a different guard. It fetches only from the two hosts we trust, over `https`, with no username, password or custom port, never follows a redirect, and gives up after five seconds. This is not what the docs ask for, and it relies on `claude.ai` and `chatgpt.com` being trustworthy. A client on any other host can't use CIMD. Better Auth also refuses a `jwks_uri` that isn't on the same origin as the client ID.

## Protecting `/mcp`, and who is calling

Every request to `/mcp` goes through `requireMcpAuth` (from `@better-auth/mcp`) before the MCP handler sees it. It checks the token's **signature** (against the keys Better Auth holds), its **issuer**, its **audience** (it must have been issued for this server's `/mcp` address) and its **expiry**. It rejects opaque tokens, which have no audience.

| Situation | Answer |
|---|---|
| No token, a malformed one, a changed one, one signed with the wrong kind of key, one for another server, or an expired one | **401**, with `WWW-Authenticate: Bearer resource_metadata="<address>/.well-known/oauth-protected-resource/mcp"` and a JSON-RPC error body. The header is readable by browser-based clients. |
| A genuine token, but the person is not (or no longer) a member of the company it was issued for | **403**, an ordinary one with no scope challenge, because signing in again or asking for more scopes would not help. |
| A browser's CORS preflight (`OPTIONS`) | Answered without a token, because a preflight never carries one. A preflight from a website the MCP library does not recognise is refused with 403. |
| A valid token for a current member | The request reaches the tools. |

**Who is calling** is worked out in `src/identity.ts`, once per request:

- **User ID** comes from the token's `sub`, and **company** from its `https://stockroom.example/org_id` claim, which Better Auth wrote from the choice the person made when they connected.
- **Role** is looked up in the `member` table **on every request**. It is not in the token, so a demotion or a removal applies to a token that was already issued, with no need to sign in again. `owner` is never given out, but would count as `admin`, and `admin,member` counts as `admin`.
- The identity travels to the tools inside the request's auth info, and the bearer token itself is **not** passed on. `createServer(identity)` builds the tools with it, and refuses to build a server at all if there is none, so no tool can run without knowing who is calling.
- Nothing a tool is given can change it: no tool takes a user or company argument. `whoami` takes no input, and the tests pass it `userId`, `companyId` and `role` arguments to confirm they are ignored.

I added one tool you did not ask for, **`whoami`** (read-only). It reports the user, company and role the server believes it is talking to, which is the simplest way to see this working from Claude or ChatGPT. Remove it from `src/server.ts` if you do not want it.

## Per-user notes

Every note is stored under a key that starts with who owns it:

```
org:<companyId>:user:<userId>:note:<noteId>
```

`src/notes.ts` is the only place keys are built. `noteKey` and `notePrefix` take the caller's **identity** (from the verified token, never a tool argument), so every get, put, delete and list can only reach keys that start with the caller's own company and user ID. `list_notes` lists exactly that prefix, so another person's notes are never even read. The resources (`resources/list` and `resources/read`) use the same functions.

- **Per person, not per company.** Two people in the same company don't see each other's notes, and neither does the company's admin. If you want company-wide notes later, that is a different key shape and a different rule.
- **Someone else's note looks like a missing one.** `get_note`, `delete_note` and `resources/read` give the same "not found" answer for a note that belongs to someone else and one that doesn't exist, so a caller can't tell a note is there.
- **A company or user ID containing a colon is refused** when building a key, because it could be made to look like a different company or user. Better Auth's IDs are letters and digits, so this never trips for real people.
- **Old notes are not visible.** Notes saved by Steps 02 and 03 use the old `note:<id>` keys. Nothing here reads that shape, so they stay in the namespace, invisible. A fresh KV namespace for this step (`npx wrangler kv namespace create NOTES`) would keep it tidy. I did not create one.

## `list_company_members` (admins only)

Lists the people in the caller's company: name, email, role and user ID, with a `limit` (1 to 100, default 50) and the total. Everyone can see the tool, but the role is checked from the database on this request:

- An **admin** gets the list.
- A **member** gets `403 Forbidden: listing the people in a company needs the admin role, and you are a member of this company. Ask a company admin to do this, or to change your role.` as a tool error, with no member details in it.
- It takes **no company argument**. It lists the company the caller's connection was made for, and extra arguments such as `companyId` are ignored.
- A demotion takes effect on the next call with the same token, and a promotion too.

## No list-changed notifications any more

Step 03 told listening clients when a note was created or deleted. With several people sharing one server that is no longer safe: the notification can't be limited to the person whose notes changed, so every listener would learn about other people's activity, even in other companies. So the server no longer sends them, no longer claims it can (`resources.listChanged` is `false`), and `src/notify.ts` is gone. Clients list again when they need to. If you want live updates back, they need a notification channel per person, which Durable Objects (Step 11) can provide.

## The pages

`src/pages.ts` has three small HTML pages (`/sign-in`, `/select-organization`, `/consent`). They send JSON to Better Auth's endpoints on the same address, passing the signed `oauth_query` back so the connection resumes. Every page has a random nonce and a content security policy (`default-src 'none'`, no inline scripts except ours, `frame-ancestors 'none'`), is never cached, and sends no referrer. The consent page checks Better Auth's signature on the link, shows the app's name, the host it is identified by and the host the answer goes to (all escaped), and refuses a tampered link.

## Run locally

```bash
cp .dev.vars.example .dev.vars      # then put a real random value in BETTER_AUTH_SECRET: openssl rand -base64 32
npm run db:migrate:local            # creates the tables in a local D1
npm run dev                         # http://localhost:8787
```

`.dev.vars` is ignored by git. The two scripts need a running local Worker:

```bash
node scripts/e2e-cimd.mjs           # real Claude and ChatGPT client documents, and the refusals
# For the full flow, set ALLOW_DYNAMIC_CLIENT_REGISTRATION=true in .dev.vars, restart, then:
node scripts/e2e-oauth.mjs          # register, sign up, authorize, consent, token, refresh
```

`e2e-oauth.mjs` checks 24 things, including that the token verifies against the published keys, its audience is `/mcp`, it names the chosen company, and it carries **no role**. Set DCR back to `false` afterwards.

## Things I found while building this

- **Claude failed to connect on the live server: the token-signing key could not be decrypted.** Better Auth keeps its signing key in the `jwks` table, encrypted with `BETTER_AUTH_SECRET`. On the first deploy the secret did not exist yet, because a Worker has to exist before a secret can be added to it. Right after I set it, a request reached a Cloudflare server that did not have the secret yet. The code then (before the `assertUsableSecret` check existed) used Better Auth's built-in default secret and created the key with that. Every later request, with the real secret, got `Failed to decrypt private key` and a `500` on `POST /api/auth/oauth2/token`, so sign-in and consent worked but Claude's token exchange failed. It showed as "Couldn't connect". **Fix:** delete the unusable row (`delete from "jwks" where ...`) and request `/api/auth/jwks`, which creates a fresh key with the real secret. No token had ever been signed with the old one. **It cannot recur in the same way**, since the server now refuses to build the auth instance without a valid secret. **If you ever change `BETTER_AUTH_SECRET`, the stored key stops decrypting**, so delete the `jwks` rows then too (every signed-in session and unexpired token is lost).

- **Better Auth rejects a `localhost` redirect for a web client.** Registering a client with `http://localhost:…/callback` fails ("web clients require https redirect URIs on non-loopback hosts"). Real clients use `https` addresses, so this only matters for local testing, where the scripts use `http://127.0.0.1` with `application_type: "native"`.
- **Unknown browser origins are refused on `/mcp`.** The MCP library validates the `Origin` header, so a web page on another site cannot drive a visitor's browser to call this server. A browser-based client on a custom domain would need `allowedHostnames` and `allowedOriginHostnames` set on the handler.
- **Keeping the default `legacy` setting.** Better Auth's docs show `legacy: "reject"`. I kept the handler's default, because I could not confirm that Claude and ChatGPT already speak the 2026-07-28 protocol, and rejecting could stop them connecting. Revisit this after testing from both.

- **The Worker would not start: `ZodLazy is not a constructor`.** Better Auth pulls zod in a way that makes the bundler set it up lazily, and the MCP library builds schemas the moment it loads, before zod was ready. `src/zod-first.ts` runs a zod function, and `src/index.ts` imports it first. A bare `import "zod"` isn't enough, because the bundler drops it. Don't remove that import.
- **Better Auth must be built on the first request, not at load.** It reads the database as it starts, and Workers don't allow that while loading, which logged an error. `getAuth()` in `src/auth.ts` builds it once on first use.
- **Secrets and types.** `wrangler types` only knows `BETTER_AUTH_SECRET` when a `.dev.vars` exists, so `src/env.d.ts` declares it, and a fresh clone type-checks.
- **A new sign-up's first session has no active company.** The company is created just after the session, so the sign-in page signs up and then signs in, and the second session starts in the company. A person who arrives without one is sent to `/select-organization`, which picks their only company automatically.
- **The `ws` advisory** (high, memory exhaustion from automatic pongs) is still in a local development dependency of `wrangler`, with no upstream fix. It isn't in the deployed Worker.
- **Bundle size:** about 3.7 MB, 650 KiB compressed, because Better Auth is large.

## Single sign-on (SSO), optional step 9

**Built and tested against a mock identity provider. Deployed, but switched off** (no identity provider is approved, so nothing can be registered). **Not tried with a real Okta or Entra ID account**, which I do not have. The code is in `src/sso-policy.ts`, `src/sso-config.ts`, and the SSO parts of `src/auth-options.ts`, `src/http-security.ts`, `src/index.ts` and `src/pages.ts`.

### How SSO and the connector's sign-in fit together

They do different jobs in the same flow. **SSO proves who the person is. This server still decides what they may do.**

| Part | Its job |
|---|---|
| The company's identity provider (IdP), such as Okta or Entra ID | Checks the person's company login, including any multi-factor step |
| Better Auth's `sso()` plugin | Takes that proof and turns it into a Better Auth user, and adds them to the company |
| Better Auth's `mcp()` plugin | Makes the access token that lets Claude or ChatGPT act for that person |
| `/mcp`, `identity.ts` and the tools | Check the token, then work out the person's company and role from OUR database |

A company employee connecting from Claude goes through the same steps as anyone else, with one different click:

1. Claude calls `/mcp`, gets a `401`, finds the discovery documents, and opens our sign-in page with a signed request.
2. The employee types the company's **sign-in ID** under "Sign in with your company" instead of an email and password.
3. The page sends only that ID (plus the signed request) to `POST /api/auth/sign-in/sso`, and the server answers with the IdP's login address, with PKCE and a one-time state.
4. The employee logs in at their company's IdP. The IdP sends the browser back to `/api/auth/sso/callback/<id>`.
5. Better Auth exchanges the code at the IdP's token endpoint, checks the ID token (signature against the IdP's published keys, issuer, audience, expiry), creates or finds the user, and adds them to the company as a `member`.
6. The connection carries on: choose a company (they now have two: their personal one and the company's), consent, and a token for `/mcp` only.

**The company IdP's own token is never passed on.** It was made for our sign-in server, not for `/mcp`. The sign-in server always issues a separate token for the connector's address. `whoami`, `list_company_members` and the notes work exactly as before: an employee is a `member`, so `list_company_members` answers 403, and their notes are theirs alone.

### Onboarding a company

Registering an identity provider is a reviewed step, not a free-for-all, because a registered provider makes this server contact an address and trust what comes back.

1. **The customer** signs up, connects once and runs `whoami` to read their company ID. They tell Stockroom the company ID, their identity provider's address (for example `https://acme.okta.com`) and the email domains it speaks for.
2. **Stockroom reviews it**, then adds an entry to `SSO_APPROVED_IDPS` in `wrangler.jsonc` and redeploys: `[{"organizationId": "<the company id>", "origin": "https://acme.okta.com", "domains": ["acme.com"]}]`. A mistake in that value switches SSO off. It does not widen it.
3. **At the identity provider**, the customer's IdP admin creates an OpenID Connect web app with the redirect address `https://learn-mcp-step-04.mcp-forall.workers.dev/api/auth/sso/callback/<providerId>` and gets a client ID and secret.
4. **The company's admin** (signed in) registers the provider with `POST /api/auth/sso/register`: `providerId` (3 to 40 lowercase letters, digits or hyphens), `issuer`, `domain`, `organizationId` and `oidcConfig` (`clientId`, `clientSecret`). **There is no page for this yet**, only the API.
5. **Employees** open the sign-in page and enter the provider ID.

### What stops a company from harming anyone else

| Risk | What answers it |
|---|---|
| Registering an IdP at any address, so the server fetches from it (reaching internal services) | Only IdPs on the operator's approved list can be registered, and Better Auth fetches the IdP's settings only from approved origins. It never follows redirects. |
| Using an IdP that was approved for a **different** company | Each approval names the company it is for. |
| Claiming someone else's email domain, to capture their staff's logins or take their addresses | Each approval names the email domains the IdP may speak for. Registration accepts only those, and a **new** person arriving through the provider is refused unless their email is at that exact domain. |
| Routing a company's staff to an attacker's login page by registering their domain | A sign-in must name the **provider ID**. Routing by email, domain or company name is refused. |
| Taking over an existing account by presenting its email | An SSO identity is matched by (provider, `sub`), never by email. Because no email is verified here and the provider's "verified" claim is not trusted, an SSO sign-in is never linked to an existing account: it fails, and the existing account is untouched. |
| An IdP claim making someone an admin | Roles never come from the IdP. SSO people join as `member`, and roles change only in our database. Claim mapping is refused at registration. |
| A registrant weakening the setup | Only `providerId`, `issuer`, `domain`, `organizationId` and a short list of `oidcConfig` fields are accepted. PKCE cannot be turned off, SAML cannot be registered, endpoints cannot be typed in, and nothing is silently ignored: an unknown field is a 400. |
| Anyone registering, or a member registering | Better Auth requires the caller to be an admin of that company, and refuses anyone else. A company's own member, or an admin of a different company, gets a 403. |
| Another website starting a sign-in or a registration in someone's browser | Both routes refuse a request whose `Origin` is not this server's, and Better Auth refuses it too when a cookie is present. |
| A forged or replayed sign-in | An ID token for another audience, an expired one, one from another issuer, one signed with another key, a wrong or missing state, a reused callback, a state from another provider, and a callback for an unknown provider are all refused, and create no user. |
| Reaching the rest of the plugin | Only register, company sign-in and the callback are reachable. Listing, updating or deleting providers, SAML and domain verification answer 404. |

### What I checked, and how

`test/sso-policy.test.ts` (21 tests) pins the rules. `test/sso.test.ts` (35 tests) runs the whole flow against `test/mock-idp.ts`, a pretend IdP that serves a discovery document and public keys and signs real ID tokens, with the attacks above. I also undid each protection in turn and confirmed the tests fail without it: the email-domain check, trusting the "verified" claim, the registration guard, the origin check, and the company binding of approvals.

One protection is only covered by layering: trusting a role claim from the IdP is blocked by there being no `getRole` AND by claim mapping being refused, so undoing `getRole` alone changes nothing.

### Not tested, and limits

- **A real identity provider.** Real ones differ in ways the mock does not. From general knowledge, and not tested here: Okta's issuer can include an authorization-server path, Entra ID's issuer includes the tenant and its tokens may carry the address in `preferred_username` and not `email` (which would need a claim mapping, and that is refused today), and groups are not mapped. The first real company should be tried on a test deployment.
- **SAML is not offered.** Better Auth's SAML sign-in does not resume a connection anyway, and SAML adds a large XML and signature attack surface. The plugin still brings those libraries in, so the bundle grew by about **1.8 MB (about 375 KB compressed, to about 1.03 MB)** even though none of it is used.
- **`resolveUser` and `guardProviderMutation` cannot be used.** Better Auth runs them inside a database transaction, and D1 has no interactive transactions. The same rules are enforced by the email-domain hook and the registration guard instead.
- **No nonce.** Better Auth sends none on this sign-in. The protection is the authorization-code flow: a one-time state, PKCE, and an ID token that only arrives from the IdP's token endpoint over https in answer to our request.
- **The IdP's client secret is stored in the database** as part of the provider's settings, and not encrypted by Better Auth. Anyone with access to the D1 database can read it. Limit access to the database, and use a client secret that can be rotated.
- **Domain ownership is checked by a person, not by DNS.** Better Auth can verify a domain with a DNS record, but that needs the customer to publish one. Stockroom's review of the approval replaces it, which is only as good as that review.
- **There is no page to register a provider, and no way for a company to edit or remove one.** An operator does it in the database, for now.
- **Every SSO employee also gets a personal company**, like anyone else who signs up, so they are asked which company a connection is for. Nothing in it is visible to the company.
- **An existing email-and-password account blocks that person's company sign-in.** An employee who already created an account with their work address will see the company sign-in fail, and has to keep using the password. Linking them would need a verified email or a verified domain.

### To switch it on for a real company

The code is deployed and migration `0003` is applied, so the only step left is to approve the company:

```bash
# add the company's entry to SSO_APPROVED_IDPS in wrangler.jsonc, then:
npm run deploy
```

Do not do this until a real identity provider has been tried on a test deployment.

## Enterprise-Managed Authorization (EMA) is not the same as SSO

**Better Auth does not support it, so I did not build it**, as the step instructs. What would be needed is below.

### How it differs from SSO

| | SSO (built above) | Enterprise-Managed Authorization |
|---|---|---|
| **Who talks to the company's IdP** | Our sign-in server, which sends the person's browser to the IdP | The **AI app** (Claude or ChatGPT), which signs the person in at the IdP itself |
| **What the IdP produces** | Proof that the person logged in, for our sign-in server | An **Identity Assertion JWT Authorization Grant (ID-JAG)**: a short-lived signed token that says "this person may use this MCP server", aimed at our authorization server |
| **Who decides whether the person may connect at all** | The person, on our consent screen (and our own rules after that) | The company's **IdP policy** (group, role, conditional access). Nobody sees a consent screen. |
| **What reaches our server** | A browser redirect to our callback | The AI app calls our token endpoint directly with `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer` and the ID-JAG. **No browser, no authorize step.** |
| **Offboarding** | Remove the person at the IdP, but their existing sessions and tokens on our side stay until they expire | The IdP stops issuing ID-JAGs the moment access is withdrawn. Existing tokens still last until they expire. |
| **Needs support from** | Only our server | Our server, the AI app **and** the company's IdP |

In both, **our server still issues its own token for `/mcp` and still decides what each person may do.** Neither lets the IdP's token be forwarded to the connector.

Client support: the MCP client support matrix lists no entry for Enterprise Auth for Claude (web, Desktop or Code) or ChatGPT today. An empty cell is not proof of no support, but nothing documents it, and the extension is opt-in and tracked separately from the core authorization features.

### What our authorization server would need to accept an ID-JAG

(From the extension specification, `ext-auth/.../enterprise-managed-authorization`.) An ID-JAG has the header `typ: oauth-id-jag+jwt` and the claims `jti`, `iss`, `sub`, `email` (optional), `aud`, `resource`, `client_id`, `exp`, `iat` and `scope`.

1. **Advertise it.** Add `urn:ietf:params:oauth:grant-profile:id-jag` to `authorization_grant_profiles_supported` and the `jwt-bearer` grant to `grant_types_supported` in the authorization-server metadata.
2. **Accept the grant** at the token endpoint: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer` with an `assertion`, and authenticate the client as usual (the client must be registered with us, for example through CIMD).
3. **Validate the ID-JAG:**
   - the header `typ` is `oauth-id-jag+jwt`, and the algorithm is on an allowlist (never `none` or an HMAC),
   - the **signature**, checked against the IdP's **published keys** (its JWKS, found from its metadata, fetched only from an approved issuer and cached with key rotation in mind),
   - **`iss`** is an issuer Stockroom approved for a company (our `SSO_APPROVED_IDPS` list already ties an IdP to a company),
   - **`aud`** is our own authorization server's issuer, exactly,
   - **`exp`** and **`iat`** are valid, with a small clock allowance and a short maximum lifetime,
   - **`client_id`** matches the client that authenticated, and **`resource`** is our `/mcp` address,
   - **`jti`** has not been seen before (a replay store, which needs a table), and `scope` is within what we allow.
4. **Map the subject to a user and a company.** Use `(iss, sub)` as the identity, because `sub` is the stable identifier. Use `email` only to link to an account that already exists, and only under the same conditions as SSO above (an approved domain, and no linking to an unverified local account). The **company comes from the issuer**, through the approval list. The **role comes from our database**, never from the ID-JAG.
5. **Issue our own token:** audience `/mcp`, the company claim set from step 4, and a short lifetime, because the IdP can only stop **issuing** ID-JAGs, not recall a token we already issued.
6. **Keep our other rules:** per-request membership and role checks, per-user notes, audit logs.

### Does Better Auth support it?

No. It has no ID-JAG or `jwt-bearer` authorization grant. The only `jwt-bearer` it knows is the **client assertion** type used for `private_key_jwt` client authentication, which is something different. It does have a generic **extension grant** hook in the OAuth provider (`extendOAuthProvider({ grants, metadata, claims })`): a grant handler receives `provider.authenticateClient()` and `provider.issueTokens()`, and its documentation names RFC 8693 token exchange as something an extension can add. So steps 1 to 5 above could be written as a custom extension, roughly: a JWT check with the IdP's keys, a `jti` replay table (a new migration), the issuer-to-company lookup, and the metadata entries. I did not write it, and that is real security code that would need its own review, plus a client that sends ID-JAGs, which none of the clients I can test with is documented to do.

The MCP documentation's list of products that accept ID-JAGs includes Cloudflare's `workers-oauth-provider` (an experimental `enterpriseManagedAuthorization` option since 0.7.0), Auth0, Okta, Descope, Stytch, WorkOS and others, with their own release labels. Better Auth is not on it.

## Tables

`migrations/0001_better_auth.sql` creates 15 tables: `user`, `session`, `account`, `verification`, `jwks`, `organization`, `member`, `invitation` and seven `oauth…` tables. `migrations/0002_rate_limit.sql` adds `rateLimit`. `migrations/0003_sso_provider.sql` adds `ssoProvider`, for single sign-on. Never edit a migration that has been applied.

To change the tables (for example, adding a plugin): change `src/auth-options.ts`, run `npm run db:generate` (it writes the **full** current schema to `scripts/schema.generated.sql`), and put only the **difference** from the existing migrations in the next numbered file. The three migrations together are identical to the generated schema (39 statements, checked when `0003` was written). Apply with `npm run db:migrate:local` and `npm run db:migrate:remote`. After you change `database_id`, run the local migration again, because the local database is kept per ID.

## Security review

I reviewed token validation, redirect addresses, secrets and CORS by testing the **live** server and a local one, not only by reading the code. Everything below has a test in `test/security.test.ts`, and I confirmed each fix is needed by undoing it and watching those tests fail. 176 tests pass in all.

### Found and fixed

| # | Finding | Severity | Fix |
|---|---|---|---|
| 1 | **No rate limiting.** 25 wrong passwords in a row against the live server all got `401`, none was slowed down, so anyone could guess passwords or spam account creation without limit. Better Auth only enables its limits when it detects production, which a Worker never does, and its default store is per-process memory. | High | `rateLimit: { enabled: true, storage: "database" }` and a `rateLimit` table (migration `0002`). Now the 4th sign-in or sign-up inside 10 seconds from one address gets a `429` with `X-Retry-After`. Verified live. |
| 2 | **A member could read the whole member list**, with user IDs and emails, through Better Auth's own `GET /api/auth/organization/get-full-organization`. That walks around the rule that `list_company_members` is for admins only. Better Auth exposes many more routes than this server needs: invite, remove and promote members, change email or password, list and revoke sessions, delete a user. | High | An **allowlist** (`src/http-security.ts`): only the 17 routes (plus the per-provider SSO callback) that the pages, the OAuth flow, single sign-on and discovery use are reachable. Everything else answers `404`, with no variants by case, slash, encoding or method. Verified live. |
| 3 | **The first sign-in through the real sign-in page failed** with `401` even though it created the session. My company lookup identified the person from their cookie, and while a sign-in is being finished the new cookie is not on the request yet. Not a security hole, but it would have broken every new user, and my earlier tests missed it because they always signed in first. | High (functional) | The lookup now uses the user ID Better Auth hands over, in the database. Regression tests walk the connection exactly as the page does. Verified live with a throwaway account (since deleted). |
| 4 | **No security headers** on Better Auth's own responses, including its error page. | Low | `withSecurityHeaders` adds `nosniff`, `no-referrer`, `no-store` for `/api/auth/*`, `Strict-Transport-Security` on https answers, and `frame-ancestors 'none'` plus `X-Frame-Options: DENY` on HTML. It never overrides a header already set. |
| 5 | **A missing, short or placeholder `BETTER_AUTH_SECRET` would still start the server.** | Medium | `assertUsableSecret` refuses to build the auth instance if the secret is missing, under 32 characters, or looks like a placeholder (such as the one in `.dev.vars.example`). The message never contains the secret. |

### Checked and already sound

- **Token validation.** A changed payload, a damaged signature, `alg: none`, an HS256 token signed with the server's own secret, a token for another audience, an opaque token and malformed headers all get `401`. An ID token or a refresh token is not accepted as a bearer token. An access token does not become a browser session. The token has an audience of `/mcp`, the right issuer, no role and no email, and lasts an hour at most.
- **Redirect addresses.** Only the exact registered address is accepted. A trailing slash, an added query or fragment, another path, another host, a lookalike host, plain `http`, a capitalised host, an added port, a username trick and `javascript:` all go to **our own error page**, never to the attacker's address, and the error page does not echo injected text. PKCE is required with `S256`: `plain`, no challenge and unknown methods get an error sent to the registered address, with no code and with the issuer named.
- **Client IDs.** A host that is not on the allowlist, an `http` ID, a dot-segment ID and a lookalike host are refused.
- **The signed request** that travels through the pages: any change to the redirect address, state, scope or signature is rejected with `invalid_signature`. A made-up consent link is refused.
- **Open redirects and cross-site requests on sign-in.** `callbackURL` to another site is refused, a relative one is allowed. A sign-in from another website's origin or a `null` origin gets `403`.
- **Cookies.** On https the session cookie is `__Secure-better-auth.session_token` with `HttpOnly`, `Secure` and `SameSite=Lax`. Verified live.
- **CORS.** `/mcp` answers a browser only from its own address and from `localhost`, and refuses other websites, other `workers.dev` sites and `null`. The discovery documents are open to any site, since they are public and carry no cookies. The auth endpoints send no CORS headers.
- **Secrets.** `BETTER_AUTH_SECRET` is set with `wrangler secret put`, in no file, and was never displayed. `.dev.vars` is git-ignored, `.dev.vars.example` holds a placeholder, and the test secret is test-only. No response, error or key set the tests looked at contains the secret, a token or a password, and the published keys have no private parts.
- **Text a client supplies** (its name, a company name) is escaped on our pages, and only our one script, carrying a fresh random value, can run.
- **Sign-in answers** are the same for a wrong password on a real email and on a made-up one.

### Accepted for now, and why

- **Rate limiting is per address.** Many addresses can still try one account. Better Auth's limits are also shared by everyone behind one address (a class on one network could hit 3 sign-ins per 10 seconds together). For more, add a Cloudflare Rate Limiting rule on `/api/auth/sign-in/email` in the dashboard.
- **Anyone can create an account**, and there is no email check, because there is no way to send email. Someone can register an address that is not theirs. Nothing here acts on an email address yet.
- **Sign-up says "User already exists"** for an email that has an account, which reveals that it does. Sign-in does not.
- **Access tokens last an hour and cannot be revoked early.** They cannot outlive a removal from a company, because membership and role are checked on every request, but a stolen token works for that person's own notes until it expires.
- **CIMD relies on an allowlist, not on pinned addresses** (see above), so it trusts `claude.ai` and `chatgpt.com`.
- **No scopes are enforced per tool.** Any token for this server can call any tool, which is fine while every tool only touches the caller's own data.
- **Password rules are Better Auth's defaults** (8 to 128 characters, hashed). There is no breached-password check.
- **ChatGPT's key fetch is untested** (see above).

## Deployed

- **Worker:** `learn-mcp-step-04`, at `https://learn-mcp-step-04.mcp-forall.workers.dev`.
- **Database:** D1 `learn-mcp-auth`, with all three migrations applied (`npm run db:migrate:remote`): the 15 tables of `0001`, `rateLimit` from `0002` and `ssoProvider` from `0003`.
- **Secret:** `BETTER_AUTH_SECRET`, a fresh random value that I generated and piped straight into `wrangler secret put`. It is not in any file and was never displayed. The local `.dev.vars` has a different one.
- **Settings:** `BETTER_AUTH_URL` is the Worker's address above, `ALLOW_DYNAMIC_CLIENT_REGISTRATION` is `"false"`, and `SSO_APPROVED_IDPS` is `"[]"` (single sign-on is off).
- **Notes:** still the KV namespace from Steps 02 and 03. The old `note:<id>` keys in it are invisible to this step.

Checked on the live Worker: `/sign-in` is 200; both discovery documents are served; `/mcp` with no token is a 401 with the `WWW-Authenticate` header; `/api/auth/jwks` publishes keys; Claude's and ChatGPT's client documents are accepted at the authorize step; a client on another host (`example.com`) is refused. The Worker's startup time is about 480 ms now, up from about 75 ms before single sign-on, because of the larger bundle; Cloudflare's limit is one second. For about ten seconds after each deploy, some requests got a 404 while the new version spread, so wait a moment after deploying.

## Still to do

- Connect from claude.ai, Claude Desktop and ChatGPT, sign in, and call `whoami` (checklist in the chat that produced this step). Screenshots go in this folder as `claude.png` and `chatgpt.png`.
- Record the project defence and add its link here.
- Single sign-on: try it with a **real** identity provider on a test deployment. It has only been tested against a mock one.
