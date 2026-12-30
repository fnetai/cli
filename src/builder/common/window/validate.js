/**
 * Pre-Cargo validation helpers for `fnet window` and `fnet window:compile`.
 */
import fs from 'node:fs';
import path from 'node:path';

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

const IDENTIFIER_RE = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function validateWindowIdentifier(identifier) {
  const s = String(identifier ?? '').trim();
  if (!IDENTIFIER_RE.test(s) || s === 'com.tauri.dev') {
    throw new Error(
      `Invalid window identifier "${s}". Use reverse-DNS notation with letters, digits, hyphens (-), and dots (.) only (for example "com.example.app").`,
    );
  }
  return s;
}

export function validateWindowVersion(version) {
  const s = String(version ?? '').trim();
  if (!SEMVER_RE.test(s)) {
    throw new Error(
      `Invalid window version "${s}". Tauri requires strict SemVer (MAJOR.MINOR.PATCH, e.g. "0.1.0" or "1.2.3").`,
    );
  }
  return s;
}

export function validateWindowIconPng(buf, iconLabel = 'icon.png') {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    const isJpeg = Buffer.isBuffer(buf) && buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    throw new Error(
      isJpeg
        ? `Window icon "${iconLabel}" is a JPEG file, not a PNG. Provide an RGBA PNG icon.`
        : `Window icon "${iconLabel}" is not a valid PNG file. Provide an RGBA PNG icon.`,
    );
  }
  const ihdrLen = buf.readUInt32BE(8);
  const ihdrType = buf.subarray(12, 16).toString('ascii');
  if (ihdrLen !== 13 || ihdrType !== 'IHDR') {
    throw new Error(`Window icon "${iconLabel}" has a corrupted PNG IHDR header.`);
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf.readUInt8(24);
  const colorType = buf.readUInt8(25);
  if (width === 0 || height === 0) {
    throw new Error(`Window icon "${iconLabel}" has invalid dimensions (${width}x${height}).`);
  }
  if (colorType !== 6) {
    const desc = colorType === 2 ? 'RGB without an alpha channel (color type 2)' : `color type ${colorType}`;
    throw new Error(
      `Window icon "${iconLabel}" must be an RGBA PNG (color type 6 with an alpha channel), got ${desc}.`,
    );
  }
  return { width, height, bitDepth, colorType };
}

/**
 * Wrap a validated RGBA PNG buffer inside a 22-byte single-entry PNG-in-ICO container.
 */
export function wrapPngInIco(pngBuf, width, height) {
  const header = Buffer.alloc(22);
  // ICONDIR (6 bytes)
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: 1 = icon
  header.writeUInt16LE(1, 4); // count: 1 image
  // ICONDIRENTRY (16 bytes)
  header.writeUInt8(width >= 256 ? 0 : width, 6);
  header.writeUInt8(height >= 256 ? 0 : height, 7);
  header.writeUInt8(0, 8); // color palette count
  header.writeUInt8(0, 9); // reserved
  header.writeUInt16LE(1, 10); // color planes
  header.writeUInt16LE(32, 12); // bits per pixel
  header.writeUInt32LE(pngBuf.length, 14); // image byte size
  header.writeUInt32LE(22, 18); // byte offset to PNG data
  return Buffer.concat([header, pngBuf]);
}

export function loadValidatedWindowIcon(doc, projectRoot) {
  const cliApp = doc?.features?.cli?.app;
  const iconRel = cliApp && typeof cliApp === 'object' && cliApp.window && typeof cliApp.window === 'object'
    ? cliApp.window.icon
    : null;
  if (!iconRel) return null;

  const iconSrc = path.resolve(projectRoot, iconRel);
  if (!fs.existsSync(iconSrc) || !fs.statSync(iconSrc).isFile()) {
    throw new Error(`Window icon not found: ${iconRel} (resolved to ${iconSrc}).`);
  }
  const pngBuf = fs.readFileSync(iconSrc);
  const meta = validateWindowIconPng(pngBuf, iconRel);
  const icoBuf = wrapPngInIco(pngBuf, meta.width, meta.height);
  return { iconRel, pngBuf, icoBuf, ...meta };
}
