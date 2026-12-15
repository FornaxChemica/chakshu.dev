/**
 * Production client identity for terminal rate limiting.
 * Uses Cloudflare's CF-Connecting-IP only — never X-Forwarded-For / X-Real-IP.
 */

export const MISSING_CLIENT_IP_SENTINEL = "missing-cf-connecting-ip";

export type ClientIpResolution = {
  /** Raw IP or sentinel when the header is absent. Never log this value. */
  material: string;
  /** True when CF-Connecting-IP was present and non-empty. */
  fromCfConnectingIp: boolean;
};

export function resolveProductionClientIp(
  headers: Headers | { get(name: string): string | null }
): ClientIpResolution {
  const cf = headers.get("cf-connecting-ip")?.trim();
  if (cf) {
    return { material: cf, fromCfConnectingIp: true };
  }
  return { material: MISSING_CLIENT_IP_SENTINEL, fromCfConnectingIp: false };
}

function bytesToHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** HMAC-SHA256 hex digest used as Durable Object name. Do not log the result. */
export async function hashClientIdentity(
  material: string,
  secret: string
): Promise<string> {
  if (!secret) {
    throw new Error("missing_hash_secret");
  }
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(material)
  );
  return bytesToHex(signature);
}
