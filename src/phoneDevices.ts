import { createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, KeyObject } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fingerprint } from "./phoneProtocol";

/** 同一台电脑的各窗口共享设备密钥和授权记录，按账号隔离。 */
export class PhoneDevices {
  readonly desktop: string;
  private readonly key: KeyObject;
  private readonly dir: string;

  constructor(account: string, root = path.join(os.homedir(), ".claude-bridge", "mobile-v2")) {
    this.dir = path.join(root, fingerprint(account));
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = path.join(this.dir, "desktop.pk8");
    if (!fs.existsSync(file)) {
      const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const bytes = pair.privateKey.export({ type: "pkcs8", format: "der" });
      // 多窗口同时首次启动时只保留第一个创建的密钥。
      try { fs.writeFileSync(file, bytes, { flag: "wx", mode: 0o600 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    this.key = createPrivateKey({ key: fs.readFileSync(file), type: "pkcs8", format: "der" });
    this.desktop = createPublicKey(this.key).export({ type: "spki", format: "der" }).toString("base64");
  }

  /** 只有持有对应手机私钥的客户端才能收发该设备的消息。 */
  sessionKey(phone: string, accountKey: string): Buffer {
    const publicKey = createPublicKey({ key: Buffer.from(phone, "base64"), type: "spki", format: "der" });
    if (publicKey.asymmetricKeyDetails?.namedCurve !== "prime256v1" ||
        publicKey.export({ type: "spki", format: "der" }).toString("base64") !== phone) {
      throw new Error("手机公钥无效");
    }
    const secret = diffieHellman({ privateKey: this.key, publicKey }).toString("hex");
    return Buffer.from(fingerprint(["ddn-link", accountKey, secret, phone, this.desktop].join(":")), "hex");
  }

  allowed(phone: string): boolean {
    return fs.existsSync(path.join(this.dir, fingerprint(phone) + ".phone"));
  }

  approve(phone: string, name: string): void {
    fs.writeFileSync(path.join(this.dir, fingerprint(phone) + ".phone"), name, { mode: 0o600 });
  }

  hasPhones(): boolean {
    return fs.readdirSync(this.dir).some(file => file.endsWith(".phone"));
  }

  list(): { id: string; name: string }[] {
    return fs.readdirSync(this.dir).filter(file => /^[a-f0-9]{64}\.phone$/.test(file))
      .map(file => ({ id: file.slice(0, 64), name: fs.readFileSync(path.join(this.dir, file), "utf8") }));
  }

  revoke(id: string): void {
    if (/^[a-f0-9]{64}$/.test(id)) fs.rmSync(path.join(this.dir, id + ".phone"), { force: true });
  }
}
