// Minimal dependency-free ZIP reader for .srt/.vtt subtitle archives.
// Uses the central directory (offset 0x02014b50) and DecompressionStream("deflate-raw").
export const MAX_ZIP_BYTES = 5 * 1024 * 1024;
export const MAX_ZIP_ENTRY_BYTES = 2 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 50;

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

function u16(view, offset) {
  return view.getUint16(offset, true);
}

function u32(view, offset) {
  return view.getUint32(offset, true);
}

async function inflateRaw(compressed) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('This browser cannot decompress ZIP files.');
  }
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function findEndOfCentralDirectory(view, length) {
  const min = Math.max(0, length - 22 - 65535);
  for (let offset = length - 22; offset >= min; offset -= 1) {
    if (u32(view, offset) === EOCD_SIGNATURE) return offset;
  }
  return -1;
}

export async function extractSubtitleZip(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength > MAX_ZIP_BYTES) {
    throw new Error('ZIP files must be 5 MB or smaller.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = findEndOfCentralDirectory(view, bytes.byteLength);
  if (eocd < 0) throw new Error('This is not a valid ZIP archive.');
  if (u16(view, eocd + 4) !== 0 || u16(view, eocd + 6) !== 0) {
    throw new Error('Multi-disk ZIP archives are not supported.');
  }

  const totalEntries = u16(view, eocd + 10);
  const centralSize = u32(view, eocd + 12);
  const centralOffset = u32(view, eocd + 16);
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error('ZIP archives with more than 50 entries are not supported.');
  }
  if (centralOffset + centralSize > bytes.byteLength) {
    throw new Error('This ZIP archive is incomplete or unsupported.');
  }

  const entries = [];
  let offset = centralOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (offset + 46 > bytes.byteLength || u32(view, offset) !== CENTRAL_SIGNATURE) {
      throw new Error('This ZIP archive has an invalid central directory.');
    }
    const flags = u16(view, offset + 8);
    const method = u16(view, offset + 10);
    const compressedSize = u32(view, offset + 20);
    const uncompressedSize = u32(view, offset + 24);
    const nameLength = u16(view, offset + 28);
    const extraLength = u16(view, offset + 30);
    const commentLength = u16(view, offset + 32);
    const localOffset = u32(view, offset + 42);
    const headerEnd = offset + 46 + nameLength + extraLength + commentLength;
    if (headerEnd > bytes.byteLength) {
      throw new Error('This ZIP archive has an invalid central directory.');
    }
    const name = new TextDecoder('utf-8').decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    offset = headerEnd;

    if (name.endsWith('/') || !/\.(srt|vtt)$/i.test(name)) continue;
    if (uncompressedSize > MAX_ZIP_ENTRY_BYTES) {
      throw new Error('ZIP entries must be 2 MB or smaller.');
    }
    if (flags & 1) throw new Error('Encrypted ZIP archives are not supported.');
    if (method !== 0 && method !== 8) {
      throw new Error('Unsupported ZIP compression. Use a ZIP with Store or Deflate compression.');
    }
    if (localOffset + 30 > bytes.byteLength || u32(view, localOffset) !== LOCAL_SIGNATURE) {
      throw new Error('This ZIP archive has an invalid local file header.');
    }
    const localNameLength = u16(view, localOffset + 26);
    const localExtraLength = u16(view, localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.byteLength) throw new Error('This ZIP archive is truncated.');
    const compressed = bytes.subarray(dataStart, dataEnd);
    const content = method === 8
      ? await inflateRaw(compressed)
      : new Uint8Array(compressed);
    if (content.byteLength > MAX_ZIP_ENTRY_BYTES) {
      throw new Error('ZIP entries must be 2 MB or smaller.');
    }
    entries.push({ name: name.replace(/\\/g, '/'), bytes: content });
  }

  if (entries.length === 0) {
    throw new Error('No .srt or .vtt files were found in the ZIP archive.');
  }
  return entries;
}
