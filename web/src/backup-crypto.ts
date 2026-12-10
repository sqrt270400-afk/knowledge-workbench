const magic = new TextEncoder().encode("ZHIXU-BACKUP-1\n");
const saltLength = 16;
const ivLength = 12;
const iterations = 600_000;
const headerLength = magic.length + saltLength + ivLength;

async function derive(password: string, salt: Uint8Array, action: KeyUsage) {
  const raw = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations, hash: "SHA-256" }, raw, { name: "AES-GCM", length: 256 }, false, [action]);
}

export async function encryptBackup(packageData: ArrayBuffer, password: string) {
  const header = new Uint8Array(headerLength);
  const salt = crypto.getRandomValues(new Uint8Array(saltLength));
  const iv = crypto.getRandomValues(new Uint8Array(ivLength));
  header.set(magic);
  header.set(salt, magic.length);
  header.set(iv, magic.length + saltLength);
  const key = await derive(password, salt, "encrypt");
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: header }, key, packageData);
  return new Blob([header, ciphertext], { type: "application/octet-stream" });
}

export async function isEncrypted(file: File) {
  const actual = new Uint8Array(await file.slice(0, magic.length).arrayBuffer());
  return actual.length === magic.length && magic.every((byte, index) => byte === actual[index]);
}

export async function decryptBackup(file: File, password: string) {
  if (file.size < headerLength + 16) throw new Error("加密备份已损坏。");
  if (!password) throw new Error("请输入备份密码。");
  const header = new Uint8Array(await file.slice(0, headerLength).arrayBuffer());
  const salt = header.slice(magic.length, magic.length + saltLength);
  const iv = header.slice(magic.length + saltLength);
  try {
    const key = await derive(password, salt, "decrypt");
    const ciphertext = await file.slice(headerLength).arrayBuffer();
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: header }, key, ciphertext);
    return new File([plain], "zhixu-restore.zip", { type: "application/zip" });
  } catch {
    throw new Error("密码错误或加密备份已损坏。");
  }
}
