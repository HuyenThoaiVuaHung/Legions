import { gcm } from '@noble/ciphers/aes.js';

const cryptoKeyCache = new Map<string, Promise<CryptoKey>>();

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function importSubtleKey(keyB64: string): Promise<CryptoKey> {
  let cached = cryptoKeyCache.get(keyB64);
  if (!cached) {
    const raw = base64ToBytes(keyB64);
    cached = globalThis.crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['decrypt']);
    if (cryptoKeyCache.size > 256) cryptoKeyCache.clear();
    cryptoKeyCache.set(keyB64, cached);
  }
  return cached;
}

/**
 * Decrypt AES-256-GCM `[ciphertext || 16-byte tag]` bytes.
 *
 * Uses hardware-accelerated Web Crypto (`crypto.subtle`) in secure contexts
 * (HTTPS, localhost) and falls back cleanly to `@noble/ciphers` on plain-HTTP
 * local LAN deployments where `crypto.subtle` is unavailable.
 */
export async function decryptAes256Gcm(
  ciphertextWithTag: Uint8Array<ArrayBuffer>,
  keyB64: string,
  ivB64: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const iv = base64ToBytes(ivB64);
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const key = await importSubtleKey(keyB64);
    const plainBuf = await subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertextWithTag);
    return new Uint8Array(plainBuf);
  }
  const keyBytes = base64ToBytes(keyB64);
  const plain = gcm(keyBytes, iv).decrypt(ciphertextWithTag);
  const copy = new Uint8Array(new ArrayBuffer(plain.byteLength));
  copy.set(plain);
  return copy;
}
