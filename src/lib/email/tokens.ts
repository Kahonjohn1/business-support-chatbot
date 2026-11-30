import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { getEmailTokenEncryptionKey } from "./config.ts";

const FORMAT = "v1";

function keyBytes(key: string): Buffer {
  let decoded: Buffer;
  try {
    decoded = Buffer.from(key, "base64");
  } catch {
    throw new Error("EMAIL_TOKEN_ENCRYPTION_KEY must be base64-encoded.");
  }
  if (decoded.length !== 32) {
    throw new Error("EMAIL_TOKEN_ENCRYPTION_KEY must decode to exactly 32 bytes.");
  }
  return decoded;
}

export function encryptSecret(value: string, key: string = getEmailTokenEncryptionKey()): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyBytes(key), iv);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [FORMAT, iv.toString("base64url"), tag.toString("base64url"), ciphertext.toString("base64url")].join(":");
}

export function decryptSecret(payload: string, key: string = getEmailTokenEncryptionKey()): string {
  const parts = payload.split(":");
  if (parts.length !== 4 || parts[0] !== FORMAT) {
    throw new Error("Stored email token is invalid.");
  }
  const iv = Buffer.from(parts[1], "base64url");
  const tag = Buffer.from(parts[2], "base64url");
  const ciphertext = Buffer.from(parts[3], "base64url");
  if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
    throw new Error("Stored email token is invalid.");
  }

  const decipher = createDecipheriv("aes-256-gcm", keyBytes(key), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}
