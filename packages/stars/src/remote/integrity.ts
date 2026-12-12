function toBytes(input: string | Uint8Array): Uint8Array {
  if (input instanceof Uint8Array) return input;
  return new TextEncoder().encode(input);
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof btoa === 'function') {
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }
  const BufferCtor = (globalThis as { Buffer?: { from(b: Uint8Array): { toString(enc: string): string } } }).Buffer;
  if (BufferCtor) {
    return BufferCtor.from(bytes).toString('base64');
  }
  throw new Error('当前环境不支持 Base64 编码，无法计算 SRI 摘要');
}

/**
 * 使用浏览器/Node 标准 Web Crypto 计算子资源完整性摘要（格式 `sha256-<base64>`）。
 */
export async function computeSha256Integrity(content: string | Uint8Array): Promise<string> {
  if (typeof crypto === 'undefined' || !crypto.subtle?.digest) {
    throw new Error('当前运行环境缺少 Web Crypto (crypto.subtle.digest)，无法执行 SHA-256 完整性校验');
  }
  const bytes = toBytes(content);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return `sha256-${bytesToBase64(new Uint8Array(digest))}`;
}

/**
 * 校验内容是否匹配预期的 SRI 摘要（支持单值 `sha256-...` 或空格分隔多摘要列表，至少匹配一项）。
 */
export async function verifyIntegrity(
  content: string | Uint8Array,
  expected: string,
  resourceLabel = '远端资源',
): Promise<string> {
  const tokens = expected
    .trim()
    .split(/\s+/)
    .filter((t) => t.startsWith('sha256-'));
  if (tokens.length === 0) {
    throw new Error(`${resourceLabel} 的 integrity 格式非法（必须包含 sha256-<base64>）`);
  }
  const actual = await computeSha256Integrity(content);
  if (!tokens.includes(actual)) {
    throw new Error(
      `完整性校验失败（${resourceLabel} 可能被篡改）：预期 ${tokens[0]}，实际 ${actual}`,
    );
  }
  return actual;
}
