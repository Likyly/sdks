/**
 * Signs a user id for the browser - run it on YOUR SERVER, never in a page: it needs the secret key.
 *
 * The public key is in every page of a site, so a call made with it that names a `userId` could
 * otherwise be made for any of your customers. Put the result next to the id you print in the page
 * (`userToken`); LIKYLY then answers for that customer only. Works in Node 18+, Deno, Bun, edge
 * runtimes (Web Crypto).
 *
 *   userToken = HMAC-SHA256(key = SHA-256 hex of the secret key, message = userId), in hex
 *
 * @example
 * const userToken = await signUserId(process.env.LIKYLY_SECRET_KEY!, String(user.id));
 */
export async function signUserId(secretKey: string, userId: string): Promise<string> {
  if (!secretKey || secretKey.startsWith("pk_") || secretKey.startsWith("lk_")) {
    throw new TypeError("signUserId needs your secret key (sk_...) - on your server, never in the browser");
  }
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new TypeError("signUserId needs Web Crypto (Node 18+, or a browser-like runtime)");
  const encoder = new TextEncoder();
  const keyHash = hex(await subtle.digest("SHA-256", encoder.encode(secretKey)));
  const key = await subtle.importKey("raw", encoder.encode(keyHash), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await subtle.sign("HMAC", key, encoder.encode(String(userId))));
}

function hex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, "0")).join("");
}
