// The name of the access-token claim that carries the company the person chose when
// they connected. It is namespaced, as RFC 9068 asks for custom claims. It lives in its
// own tiny file so the code that writes it (auth-options.ts) and the code that reads it
// (identity.ts) share one spelling without importing each other.
export const ORG_ID_CLAIM = "https://stockroom.example/org_id";
