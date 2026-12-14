/** 手机与当前 VS Code 窗口交换的加密消息。中转层只接收密文。 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function seal(key: Buffer, value: object): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const body = cipher.update(JSON.stringify(value), "utf8");
  return Buffer.concat([nonce, body, cipher.final(), cipher.getAuthTag()]).toString("base64");
}

export function openEnvelope(key: Buffer, body: string): Record<string, unknown> | undefined {
  if (typeof body !== "string" || body.length > 100_000) return;
  try {
    const bytes = Buffer.from(body, "base64");
    const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(-16));
    const plain = Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]);
    return JSON.parse(plain.toString("utf8"));
  } catch {
    return;
  }
}
