import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "fs";
import path from "path";
import { createCipheriv, createDecipheriv, randomBytes } from "crypto";

// 仅在用户选择记住时落盘。桌面由系统密钥保护，Android 的数据密钥由 Keystore 解封。
export function driveVault(directory, storage, name = "drive115.bin") {
  const file = path.join(directory, name);
  return {
    available: () => Boolean(storage?.isEncryptionAvailable()),
    read() {
      if (!existsSync(file)) return null;
      if (!this.available()) throw new Error("设备安全存储尚未就绪");
      return storage.decryptString(readFileSync(file));
    },
    write(cookie) {
      if (!cookie) {
        if (existsSync(file)) unlinkSync(file);
        return;
      }
      if (!this.available()) throw new Error("当前设备无法加密保存登录");
      const tmp = file + ".tmp";
      try {
        writeFileSync(tmp, storage.encryptString(cookie), { mode: 0o600 });
        renameSync(tmp, file);
      } finally {
        if (existsSync(tmp)) unlinkSync(tmp);
      }
    },
  };
}

export function mobileStorage(channel) {
  let key;
  channel.on("subtitle-finder:vault", value => {
    const bytes = Buffer.from(value, "base64");
    if (bytes.length === 32) key = bytes;
  });
  return {
    isEncryptionAvailable: () => Boolean(key),
    encryptString(text) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },
    decryptString(bytes) {
      const decipher = createDecipheriv("aes-256-gcm", key, bytes.slice(0, 12));
      decipher.setAuthTag(bytes.slice(12, 28));
      return Buffer.concat([decipher.update(bytes.slice(28)), decipher.final()]).toString("utf8");
    },
  };
}
