/**
 * Minimal, readable diff formatting for raw-byte golden comparisons.
 */

function hasInvisibleOrBinaryBytes(buf) {
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 0x0d || b === 0x00 || (b < 0x20 && b !== 0x0a && b !== 0x09) || b === 0x7f) {
      return true;
    }
  }
  const str = buf.toString('utf8');
  if (!Buffer.from(str, 'utf8').equals(buf)) return true; // invalid UTF-8
  if (str.includes('\uFEFF') || str.includes('\u00A0')) return true;
  return false;
}

export function formatEscapedBytes(buf, maxLen = 400) {
  let out = '';
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 0x0a) out += '\\n';
    else if (b === 0x0d) out += '\\r';
    else if (b === 0x09) out += '\\t';
    else if (b === 0x5c) out += '\\\\';
    else if (b >= 0x20 && b <= 0x7e) out += String.fromCharCode(b);
    else out += `\\x${b.toString(16).padStart(2, '0')}`;
    if (out.length >= maxLen) {
      out += `... (${buf.length} bytes total)`;
      break;
    }
  }
  return out;
}

export function formatBufferDiff(label, expectedBuf, actualBuf) {
  const lines = [`  [${label}] mismatch (expected ${expectedBuf.length} bytes, actual ${actualBuf.length} bytes):`];
  if (hasInvisibleOrBinaryBytes(expectedBuf) || hasInvisibleOrBinaryBytes(actualBuf)) {
    lines.push(`    - expected: ${formatEscapedBytes(expectedBuf)}`);
    lines.push(`    + actual:   ${formatEscapedBytes(actualBuf)}`);
    return lines.join('\n');
  }

  const expLines = expectedBuf.toString('utf8').split('\n');
  const actLines = actualBuf.toString('utf8').split('\n');
  const maxLines = Math.max(expLines.length, actLines.length);
  let shown = 0;
  for (let i = 0; i < maxLines; i++) {
    const e = expLines[i];
    const a = actLines[i];
    if (e === a) continue;
    if (shown >= 20) {
      lines.push('    ... (diff truncated)');
      break;
    }
    if (e !== undefined) lines.push(`    - L${i + 1}: ${e}`);
    if (a !== undefined) lines.push(`    + L${i + 1}: ${a}`);
    shown++;
  }
  return lines.join('\n');
}
