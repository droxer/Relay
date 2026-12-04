// Pure, zero-dependency ZIP archive reader using the platform's native
// DecompressionStream("deflate-raw") (supported in Chrome 80+, Safari 16.4+,
// Firefox 113+, and Node.js 22+).

export interface ZipEntry {
  path: string;
  isDirectory: boolean;
  compressedBytes: number;
  uncompressedBytes: number;
  method: number;
  readBytes: () => Promise<Uint8Array>;
  readText: () => Promise<string>;
}

const EOCD_SIGNATURE = 0x06054b50;
const CD_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const MAX_ENTRIES = 2000;
const MAX_DECOMPRESSED_BYTES = 10 * 1024 * 1024;

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

async function inflateRaw(data: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  if (typeof DecompressionStream !== "function") {
    throw new Error("Deflate decompression is unavailable in this environment.");
  }
  const stream = new DecompressionStream("deflate-raw");
  const writer = stream.writable.getWriter();
  const writeCopy = new Uint8Array(data.byteLength);
  writeCopy.set(data);
  const writePromise = writer.write(writeCopy).then(() => writer.close());

  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          throw new Error("Archive entry exceeds the preview size limit.");
        }
        chunks.push(value);
      }
    }
  } finally {
    await writePromise.catch(() => undefined);
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function findEocdOffset(view: DataView): number {
  const minOffset = Math.max(0, view.byteLength - 65557);
  for (let offset = view.byteLength - 22; offset >= minOffset; offset -= 1) {
    if (view.getUint32(offset, true) === EOCD_SIGNATURE) {
      const commentLength = view.getUint16(offset + 20, true);
      if (offset + 22 + commentLength === view.byteLength) {
        return offset;
      }
    }
  }
  return -1;
}

/** Parse a ZIP buffer's central directory and return lazy-readable entries. */
export function readZipEntries(bytes: Uint8Array): ZipEntry[] {
  if (bytes.byteLength < 22) {
    throw new Error("Archive is incomplete or truncated.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEocdOffset(view);
  if (eocdOffset < 0) {
    throw new Error("Could not locate ZIP directory (file may be truncated or invalid).");
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (cdOffset + cdSize > bytes.byteLength) {
    throw new Error("ZIP central directory extends past end of file.");
  }

  const entries: ZipEntry[] = [];
  let cursor = cdOffset;
  const limit = Math.min(totalEntries, MAX_ENTRIES);

  for (let i = 0; i < limit && cursor + 46 <= cdOffset + cdSize; i += 1) {
    if (view.getUint32(cursor, true) !== CD_SIGNATURE) break;
    const method = view.getUint16(cursor + 10, true);
    const compressedBytes = view.getUint32(cursor + 20, true);
    const uncompressedBytes = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > bytes.byteLength) break;
    const path = utf8Decoder.decode(bytes.subarray(nameStart, nameEnd));
    cursor = nameEnd + extraLen + commentLen;

    const isDirectory = path.endsWith("/");
    const readBytes = async (): Promise<Uint8Array> => {
      if (isDirectory) return new Uint8Array(0);
      if (uncompressedBytes > MAX_DECOMPRESSED_BYTES) {
        throw new Error("Archive entry exceeds the preview size limit.");
      }
      if (localHeaderOffset + 30 > bytes.byteLength) {
        throw new Error("Archive entry header is out of bounds.");
      }
      if (view.getUint32(localHeaderOffset, true) !== LOCAL_HEADER_SIGNATURE) {
        throw new Error("Invalid ZIP local file header.");
      }
      const localNameLen = view.getUint16(localHeaderOffset + 26, true);
      const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      const dataEnd = dataStart + compressedBytes;
      if (dataEnd > bytes.byteLength) {
        throw new Error("Archive entry data is truncated.");
      }
      const compressed = bytes.subarray(dataStart, dataEnd);
      if (method === 0) return compressed;
      if (method === 8) return inflateRaw(compressed, MAX_DECOMPRESSED_BYTES);
      throw new Error(`Unsupported ZIP compression method (${method}).`);
    };

    entries.push({
      path,
      isDirectory,
      compressedBytes,
      uncompressedBytes,
      method,
      readBytes,
      readText: async () => utf8Decoder.decode(await readBytes()),
    });
  }

  return entries;
}
