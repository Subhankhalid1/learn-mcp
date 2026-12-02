import { env } from "cloudflare:workers";
import { parseApprovedIdps, type ApprovedIdp } from "./sso-policy";

// The identity providers Stockroom has approved, from the SSO_APPROVED_IDPS setting. Read once
// per value and remembered. A badly written setting is reported and treated as "none approved",
// so a typo switches single sign-on OFF instead of widening it.
let cached: { raw: string | undefined; idps: ApprovedIdp[]; error?: string } | undefined;

export function ssoConfig(): { idps: ApprovedIdp[]; error?: string } {
  const raw = env.SSO_APPROVED_IDPS;
  if (!cached || cached.raw !== raw) {
    try {
      cached = { raw, idps: parseApprovedIdps(raw) };
    } catch (error) {
      console.error("single sign-on is switched off:", error instanceof Error ? error.message : error);
      cached = { raw, idps: [], error: error instanceof Error ? error.message : "SSO_APPROVED_IDPS is not valid." };
    }
  }
  return cached;
}
