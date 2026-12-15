export type HashAlgorithm = "sha1" | "sha256";

export const GIT_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export const EMPTY_BLOB_SHA1 = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

export const EMPTY_BLOB_SHA256 = "473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813";

export const isGitOid = (value: string): boolean => GIT_OID_RE.test(value);

export const hashAlgorithmOfOid = (oid: string): HashAlgorithm => (oid.length === 64 ? "sha256" : "sha1");

const oidLengthFor = (algo: HashAlgorithm): number => (algo === "sha256" ? 64 : 40);

export const isOidForAlgorithm = (value: string, algo: HashAlgorithm): boolean =>
  value.length === oidLengthFor(algo) && GIT_OID_RE.test(value);

export const isEmptyBlob = (sha: string): boolean => sha === EMPTY_BLOB_SHA1 || sha === EMPTY_BLOB_SHA256;

export const parseHashAlgorithm = (value: unknown): HashAlgorithm | undefined =>
  value === "sha1" || value === "sha256" ? value : undefined;

const EMPTY_SHA1 = "da39a3ee5e6b4b0d3255bfef95601890afd80709";

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const SUBTLE_INLINE_MAX_BYTES = 4 * 1024 * 1024;

const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const rol = (value: number, bits: number): number => (value << bits) | (value >>> (32 - bits));

const rotr = (value: number, bits: number): number => (value >>> bits) | (value << (32 - bits));

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function compressBlock(state: [number, number, number, number, number], words: Uint32Array, block: Uint8Array, offset: number): void {
  for (let i = 0; i < 16; i++) {
    const p = offset + i * 4;
    words[i] = ((block[p]! << 24) | (block[p + 1]! << 16) | (block[p + 2]! << 8) | block[p + 3]!) >>> 0;
  }
  for (let i = 16; i < 80; i++) {
    words[i] = rol(words[i - 3]! ^ words[i - 8]! ^ words[i - 14]! ^ words[i - 16]!, 1);
  }
  let [a, b, c, d, e] = state;
  for (let i = 0; i < 80; i++) {
    const f = i < 20 ? (b & c) | (~b & d) : i < 40 ? b ^ c ^ d : i < 60 ? (b & c) | (b & d) | (c & d) : b ^ c ^ d;
    const k = i < 20 ? 0x5a827999 : i < 40 ? 0x6ed9eba1 : i < 60 ? 0x8f1bbcdc : 0xca62c1d6;
    const next = (rol(a, 5) + f + e + k + words[i]!) | 0;
    e = d;
    d = c;
    c = rol(b, 30);
    b = a;
    a = next;
  }
  state[0] = (state[0] + a) | 0;
  state[1] = (state[1] + b) | 0;
  state[2] = (state[2] + c) | 0;
  state[3] = (state[3] + d) | 0;
  state[4] = (state[4] + e) | 0;
}

function compressSha256Block(state: Uint32Array, words: Uint32Array, block: Uint8Array, offset: number): void {
  for (let i = 0; i < 16; i++) {
    const p = offset + i * 4;
    words[i] = ((block[p]! << 24) | (block[p + 1]! << 16) | (block[p + 2]! << 8) | block[p + 3]!) >>> 0;
  }
  for (let i = 16; i < 64; i++) {
    const w15 = words[i - 15]!;
    const w2 = words[i - 2]!;
    const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
    const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
    words[i] = (words[i - 16]! + s0 + words[i - 7]! + s1) >>> 0;
  }
  let a = state[0]!;
  let b = state[1]!;
  let c = state[2]!;
  let d = state[3]!;
  let e = state[4]!;
  let f = state[5]!;
  let g = state[6]!;
  let h = state[7]!;
  for (let i = 0; i < 64; i++) {
    const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
    const ch = (e & f) ^ (~e & g);
    const temp1 = (h + s1 + ch + SHA256_K[i]! + words[i]!) >>> 0;
    const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const temp2 = (s0 + maj) >>> 0;
    h = g;
    g = f;
    f = e;
    e = (d + temp1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (temp1 + temp2) >>> 0;
  }
  state[0] = (state[0]! + a) >>> 0;
  state[1] = (state[1]! + b) >>> 0;
  state[2] = (state[2]! + c) >>> 0;
  state[3] = (state[3]! + d) >>> 0;
  state[4] = (state[4]! + e) >>> 0;
  state[5] = (state[5]! + f) >>> 0;
  state[6] = (state[6]! + g) >>> 0;
  state[7] = (state[7]! + h) >>> 0;
}

interface StreamingHasher {
  update(chunk: Uint8Array): this;
  digestHex(): string;
}

export class StreamingSha1 implements StreamingHasher {
  private readonly state: [number, number, number, number, number] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
  private readonly buf = new Uint8Array(64);
  private readonly words = new Uint32Array(80);
  private buffered = 0;
  private totalBytes = 0;

  update(chunk: Uint8Array): this {
    const len = chunk.length;
    if (len === 0) return this;
    this.totalBytes += len;
    let offset = 0;
    if (this.buffered > 0) {
      const take = Math.min(64 - this.buffered, len);
      this.buf.set(chunk.subarray(0, take), this.buffered);
      this.buffered += take;
      offset += take;
      if (this.buffered === 64) {
        compressBlock(this.state, this.words, this.buf, 0);
        this.buffered = 0;
      }
    }
    while (offset + 64 <= len) {
      compressBlock(this.state, this.words, chunk, offset);
      offset += 64;
    }
    if (offset < len) {
      this.buf.set(chunk.subarray(offset), 0);
      this.buffered = len - offset;
    }
    return this;
  }

  digestHex(): string {
    const state: [number, number, number, number, number] = [this.state[0], this.state[1], this.state[2], this.state[3], this.state[4]];
    const tail = new Uint8Array(64);
    tail.set(this.buf.subarray(0, this.buffered));
    tail[this.buffered] = 0x80;
    if (this.buffered >= 56) {
      compressBlock(state, this.words, tail, 0);
      tail.fill(0);
    }
    const view = new DataView(tail.buffer);
    view.setUint32(56, Math.floor(this.totalBytes / 0x20000000));
    view.setUint32(60, (this.totalBytes << 3) >>> 0);
    compressBlock(state, this.words, tail, 0);
    const out = new Uint8Array(20);
    const outView = new DataView(out.buffer);
    for (let i = 0; i < 5; i++) outView.setUint32(i * 4, state[i]! >>> 0);
    return hex(out);
  }
}

export class StreamingSha256 implements StreamingHasher {
  private readonly state = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  private readonly buf = new Uint8Array(64);
  private readonly words = new Uint32Array(64);
  private buffered = 0;
  private totalBytes = 0;

  update(chunk: Uint8Array): this {
    const len = chunk.length;
    if (len === 0) return this;
    this.totalBytes += len;
    let offset = 0;
    if (this.buffered > 0) {
      const take = Math.min(64 - this.buffered, len);
      this.buf.set(chunk.subarray(0, take), this.buffered);
      this.buffered += take;
      offset += take;
      if (this.buffered === 64) {
        compressSha256Block(this.state, this.words, this.buf, 0);
        this.buffered = 0;
      }
    }
    while (offset + 64 <= len) {
      compressSha256Block(this.state, this.words, chunk, offset);
      offset += 64;
    }
    if (offset < len) {
      this.buf.set(chunk.subarray(offset), 0);
      this.buffered = len - offset;
    }
    return this;
  }

  digestHex(): string {
    const state = new Uint32Array(this.state);
    const tail = new Uint8Array(64);
    tail.set(this.buf.subarray(0, this.buffered));
    tail[this.buffered] = 0x80;
    if (this.buffered >= 56) {
      compressSha256Block(state, this.words, tail, 0);
      tail.fill(0);
    }
    const view = new DataView(tail.buffer);
    view.setUint32(56, Math.floor(this.totalBytes / 0x20000000));
    view.setUint32(60, (this.totalBytes << 3) >>> 0);
    compressSha256Block(state, this.words, tail, 0);
    const out = new Uint8Array(32);
    const outView = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) outView.setUint32(i * 4, state[i]! >>> 0);
    return hex(out);
  }
}

const createStreamingHasher = (algo: HashAlgorithm = "sha1"): StreamingHasher =>
  algo === "sha256" ? new StreamingSha256() : new StreamingSha1();

export function sha1Plain(data: Uint8Array): string {
  return new StreamingSha1().update(data).digestHex();
}

function sha256Plain(data: Uint8Array): string {
  return new StreamingSha256().update(data).digestHex();
}

type DigestFn = (data: Uint8Array) => Promise<string>;

async function subtleDigest(webAlgo: "SHA-1" | "SHA-256", emptyHex: string): Promise<DigestFn | null> {
  try {
    const subtle = window.crypto?.subtle;
    if (!subtle) return null;
    const digest = async (data: Uint8Array): Promise<string> => hex(new Uint8Array(await subtle.digest(webAlgo, data as BufferSource)));
    return (await digest(new Uint8Array())) === emptyHex ? digest : null;
  } catch {
    return null;
  }
}

let chosenSha1: Promise<DigestFn> | null = null;
let chosenSha256: Promise<DigestFn> | null = null;

function sha1(): Promise<DigestFn> {
  chosenSha1 ??= subtleDigest("SHA-1", EMPTY_SHA1).then((subtle) => subtle ?? ((data) => Promise.resolve(sha1Plain(data))));
  return chosenSha1;
}

function sha256(): Promise<DigestFn> {
  chosenSha256 ??= subtleDigest("SHA-256", EMPTY_SHA256).then((subtle) => subtle ?? ((data) => Promise.resolve(sha256Plain(data))));
  return chosenSha256;
}

const digestFor = (algo: HashAlgorithm): Promise<DigestFn> => (algo === "sha256" ? sha256() : sha1());

export function gitBlobShaOfText(text: string, algo: HashAlgorithm = "sha1"): string {
  const body = new TextEncoder().encode(text);
  const head = new TextEncoder().encode(`blob ${body.length}\0`);
  return createStreamingHasher(algo).update(head).update(body).digestHex();
}

export async function gitBlobShaOfTextAsync(text: string, algo: HashAlgorithm = "sha1"): Promise<string> {
  const encoder = new TextEncoder();
  const body = encoder.encode(text);
  const head = encoder.encode(`blob ${body.length}\0`);
  const whole = new Uint8Array(head.length + body.length);
  whole.set(head);
  whole.set(body, head.length);
  return (await digestFor(algo))(whole);
}

export const isTextOfBytes = (text: string, sha: string): boolean => {
  const algo = hashAlgorithmOfOid(sha);
  return gitBlobShaOfText(text, algo) === sha || gitBlobShaOfText(`\uFEFF${text}`, algo) === sha;
};

export async function gitBlobSha(bytes: ArrayBuffer | Uint8Array, algo: HashAlgorithm = "sha1"): Promise<string> {
  const body = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const head = new TextEncoder().encode(`blob ${body.length}\0`);
  if (body.length > SUBTLE_INLINE_MAX_BYTES) return createStreamingHasher(algo).update(head).update(body).digestHex();
  const whole = new Uint8Array(head.length + body.length);
  whole.set(head);
  whole.set(body, head.length);
  return (await digestFor(algo))(whole);
}

export async function gitBlobShaOfStream(size: number, stream: ReadableStream<Uint8Array>, algo: HashAlgorithm = "sha1"): Promise<string> {
  if (!Number.isSafeInteger(size) || size < 0) {
    await stream.cancel().catch(() => undefined);
    throw new Error("Invalid blob size.");
  }
  const hasher = createStreamingHasher(algo).update(new TextEncoder().encode(`blob ${size}\0`));
  const reader = stream.getReader();
  let seen = 0;
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      seen += value.byteLength;
      if (seen > size) throw new Error("Blob stream exceeded expected size.");
      hasher.update(value);
    }
    if (seen !== size) throw new Error("Blob stream size mismatch.");
    return hasher.digestHex();
  } finally {
    if (!finished) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export type BoundedStreamRead = { ok: true; bytes: ArrayBuffer } | { ok: false; outage: boolean };

export async function readStreamBounded(stream: ReadableStream<Uint8Array>, maxBytes: number, expectedSize?: number): Promise<BoundedStreamRead> {
  if (expectedSize !== undefined && (!Number.isSafeInteger(expectedSize) || expectedSize < 0 || expectedSize > maxBytes)) {
    await stream.cancel().catch(() => undefined);
    return { ok: false, outage: false };
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let eof = false;
  try {
    for (;;) {
      let step: ReadableStreamReadResult<Uint8Array>;
      try {
        step = await reader.read();
      } catch {
        return { ok: false, outage: true };
      }
      if (step.done) {
        eof = true;
        break;
      }
      const { value } = step;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes || (expectedSize !== undefined && total > expectedSize)) return { ok: false, outage: false };
      chunks.push(value);
    }
    if (expectedSize !== undefined && total !== expectedSize) return { ok: false, outage: true };
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: true, bytes: out.buffer };
  } finally {
    if (!eof) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
