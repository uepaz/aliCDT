"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { Buffer } = require("buffer");
const { concatBytes } = require("./compat");

const KEY_FILE = ".master.key";
const ENCRYPTED_PREFIX = "enc:v1:";

/**
 * Manages a 32-byte AES-256-GCM master key stored in __storageDir__/.master.key
 * to encrypt AccessKey Secrets at rest.
 */
class SecretBox {
  constructor(storageDir) {
    this.storageDir = storageDir;
    this.keyPath = path.join(storageDir, KEY_FILE);
    this._key = null;
  }

  _ensureKey() {
    if (this._key) return this._key;
    fs.mkdirSync(this.storageDir, { recursive: true });
    if (fs.existsSync(this.keyPath)) {
      const hex = fs.readFileSync(this.keyPath, "utf8").trim();
      const buf = Buffer.from(hex, "hex");
      if (buf.length === 32) {
        this._key = buf;
        return this._key;
      }
    }
    const key = crypto.randomBytes(32);
    fs.writeFileSync(this.keyPath, key.toString("hex"), { mode: 0o600 });
    this._key = key;
    return this._key;
  }

  encrypt(plaintext) {
    const text = String(plaintext || "");
    if (!text) return "";
    const key = this._ensureKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const part1 = cipher.update(Buffer.from(text, "utf8"));
    const part2 = cipher.final();
    const ciphertext = concatBytes([part1, part2]);
    const tag = cipher.getAuthTag();
    return (
      ENCRYPTED_PREFIX +
      iv.toString("base64") +
      ":" +
      tag.toString("base64") +
      ":" +
      ciphertext.toString("base64")
    );
  }

  decrypt(payload) {
    if (!payload || typeof payload !== "string") return "";
    if (!payload.startsWith(ENCRYPTED_PREFIX)) {
      // Plaintext fallback for legacy or hand-edited files
      return payload;
    }
    const body = payload.slice(ENCRYPTED_PREFIX.length);
    const parts = body.split(":");
    if (parts.length !== 3) {
      throw new Error("Invalid encrypted secret format");
    }
    const key = this._ensureKey();
    const iv = Buffer.from(parts[0], "base64");
    const tag = Buffer.from(parts[1], "base64");
    const ciphertext = Buffer.from(parts[2], "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const part1 = decipher.update(ciphertext);
    const part2 = decipher.final();
    return concatBytes([part1, part2]).toString("utf8");
  }
}

module.exports = { SecretBox, ENCRYPTED_PREFIX };
