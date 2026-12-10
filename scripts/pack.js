"use strict";

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const ROOT = path.resolve(__dirname, "..");
const PLUGIN_DIR = path.join(ROOT, "plugin");
const DIST_DIR = path.join(ROOT, "dist");

// Precompute standard IEEE 802.3 CRC-32 table
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function collectFiles(baseDir, relPrefix) {
  const out = [];
  const entries = fs.readdirSync(baseDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const fullPath = path.join(baseDir, entry.name);
    const relPath = relPrefix ? relPrefix + "/" + entry.name : entry.name;
    if (entry.isDirectory()) {
      out.push(...collectFiles(fullPath, relPath));
    } else if (entry.isFile()) {
      out.push({ fullPath, relPath });
    }
  }
  return out;
}

function validateManifest(pluginDir) {
  const manifestPath = path.join(pluginDir, "komari-plugin.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error("Missing komari-plugin.json in " + pluginDir);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (!manifest.short || !/^[a-zA-Z0-9_-]+$/.test(manifest.short)) {
    throw new Error("Invalid plugin short: " + manifest.short);
  }
  const entry = manifest.entry || "script.js";
  if (!fs.existsSync(path.join(pluginDir, entry))) {
    throw new Error("Missing entry script: " + entry);
  }
  if (manifest.icon && !fs.existsSync(path.join(pluginDir, manifest.icon))) {
    throw new Error("Missing icon file: " + manifest.icon);
  }
  for (const page of manifest.pages || []) {
    if (page.type === "iframe" || !page.type) {
      if (!page.file || !fs.existsSync(path.join(pluginDir, page.file))) {
        throw new Error("Missing page file: " + page.file);
      }
    }
  }
  if (manifest.version) {
    const adminHtmlPath = path.join(pluginDir, "admin", "index.html");
    if (fs.existsSync(adminHtmlPath)) {
      const html = fs.readFileSync(adminHtmlPath, "utf8");
      const synced = html
        .replace(/(\.\/style\.css)(?:\?v=[^"']*)?/g, `$1?v=${manifest.version}`)
        .replace(/(\.\/app\.js)(?:\?v=[^"']*)?/g, `$1?v=${manifest.version}`);
      if (synced !== html) {
        fs.writeFileSync(adminHtmlPath, synced, "utf8");
      }
    }
  }
  return manifest;
}

/**
 * Build a standard ZIP archive with POSIX forward-slash paths and DEFLATE compression.
 */
function createZipBuffer(files) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const file of files) {
    const raw = fs.readFileSync(file.fullPath);
    const compressed = zlib.deflateRawSync(raw, { level: 9 });
    const nameBuf = Buffer.from(file.relPath, "utf8");
    const checksum = crc32(raw);

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // deflate
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0, 12); // mod date
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localChunks.push(localHeader, nameBuf, compressed);

    // Central directory header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(8, 10); // deflate
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDir, eocd]);
}

function main() {
  const manifest = validateManifest(PLUGIN_DIR);
  const files = collectFiles(PLUGIN_DIR, "");
  fs.mkdirSync(DIST_DIR, { recursive: true });
  for (const name of fs.readdirSync(DIST_DIR)) {
    if (name.endsWith(".zip")) {
      fs.rmSync(path.join(DIST_DIR, name), { force: true });
    }
  }
  const zipName = `${manifest.short}-v${manifest.version}.zip`;
  const zipPath = path.join(DIST_DIR, zipName);
  const latestPath = path.join(DIST_DIR, `${manifest.short}.zip`);
  const zipBuf = createZipBuffer(files);
  fs.writeFileSync(zipPath, zipBuf);
  fs.writeFileSync(latestPath, zipBuf);

  console.log(`Packed ${files.length} files into:`);
  console.log(`  - ${zipPath} (${zipBuf.length} bytes)`);
  console.log(`  - ${latestPath}`);
  for (const f of files) {
    console.log(`    * ${f.relPath}`);
  }
}

if (require.main === module) {
  main();
}

module.exports = { collectFiles, validateManifest, createZipBuffer };
