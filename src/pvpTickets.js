import { createPrivateKey, randomUUID } from "node:crypto";
import { importPKCS8, SignJWT } from "jose";

export const ticketIssuer = "elevenward-api";
export const ticketLifetimeSeconds = 120;

export function createPvpTicketSigner(configuredKey) {
  if (typeof configuredKey !== "string" || !configuredKey) return null;
  let pem;
  try {
    const key = createPrivateKey(configuredKey.replaceAll("\\n", "\n"));
    if (key.asymmetricKeyType !== "ed25519") return null;
    pem = key.export({ type: "pkcs8", format: "pem" });
  } catch {
    return null;
  }
  const keyPromise = importPKCS8(pem, "EdDSA").catch(() => null);

  return async (region, claims, now = Date.now()) => {
    const key = await keyPromise;
    if (!key) return null;
    const issued = Math.floor(now / 1000);
    return new SignJWT(claims)
      .setProtectedHeader({ alg: "EdDSA", typ: "JWT" })
      .setIssuer(ticketIssuer)
      .setAudience(`elevenward-rt:${region}`)
      .setJti(randomUUID())
      .setIssuedAt(issued)
      .setExpirationTime(issued + ticketLifetimeSeconds)
      .sign(key);
  };
}
