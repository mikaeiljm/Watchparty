import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import fs from 'node:fs';

import { extractSubtitleZip, MAX_ZIP_BYTES } from '../pb_public/js/zip.js';

async function loadFormat() {
  const src = fs.readFileSync(new URL('../pb_public/js/subtitle-format.js', import.meta.url), 'utf8');
  const url = 'data:text/javascript;base64,' + Buffer.from(src + `\n// ${Math.random()}-${Date.now()}`).toString('base64');
  return import(url);
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function concat(chunks) {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function buildZip(entries, { method = 0, extraCentralSize = 0, flags = 0x0800 } = {}) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const raw = typeof entry.content === 'string' ? encoder.encode(entry.content) : entry.content;
    const compressed = method === 8 ? new Uint8Array(zlib.deflateRawSync(raw)) : raw;
    const declaredSize = entry.declaredUncompressedSize ?? raw.length;

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, crc32(raw), true);
    lv.setUint32(18, compressed.length, true);
    lv.setUint32(22, declaredSize, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    localParts.push(local, compressed);

    const central = new Uint8Array(46 + nameBytes.length + extraCentralSize);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, crc32(raw), true);
    cv.setUint32(20, compressed.length, true);
    cv.setUint32(24, declaredSize, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);
    offset += local.length + compressed.length;
  }

  const cdSize = centralParts.reduce((sum, chunk) => sum + chunk.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  return concat([...localParts, ...centralParts, eocd]);
}

const SRT = [
  '\uFEFF1',
  '00:00:01,000 --> 00:00:03,500',
  'سلام <b>دنیا</b>',
].join('\r\n');

test('extractSubtitleZip lists .srt/.vtt entries from stored and deflated archives', async () => {
  for (const method of [0, 8]) {
    const zip = buildZip([
      { name: 'readme.txt', content: 'ignore me' },
      { name: 'dir/', content: '' },
      { name: 'subs/persian.srt', content: SRT },
      { name: 'Subs/English.VTT', content: 'WEBVTT\n\n00:01.000 --> 00:02.000\nHello\n' },
    ], { method });
    const entries = await extractSubtitleZip(zip);
    assert.deepEqual(entries.map((entry) => entry.name), ['subs/persian.srt', 'Subs/English.VTT']);
    assert.equal(new TextDecoder('utf-8').decode(entries[0].bytes), SRT.replace(/^\uFEFF/, ''));
    assert.match(new TextDecoder('utf-8').decode(entries[1].bytes), /Hello/);
  }
});

test('extractSubtitleZip rejects oversized archives, entries, entry counts, and invalid zips', async () => {
  const { srtToVtt } = await loadFormat();

  await assert.rejects(
    () => extractSubtitleZip(new Uint8Array(MAX_ZIP_BYTES + 1)),
    /5 MB or smaller/,
  );
  await assert.rejects(
    () => extractSubtitleZip(buildZip(Array.from({ length: 51 }, (_, i) => ({ name: `a${i}.srt`, content: 'x' })))),
    /more than 50 entries/,
  );
  await assert.rejects(
    () => extractSubtitleZip(buildZip([{ name: 'big.srt', content: 'a', declaredUncompressedSize: 2 * 1024 * 1024 + 1 }])),
    /2 MB or smaller/,
  );
  await assert.rejects(
    () => extractSubtitleZip(buildZip([{ name: 'a.vtt', content: 'WEBVTT' }], { flags: 0x0801 })),
    /Encrypted ZIP archives are not supported/,
  );
  await assert.rejects(
    () => extractSubtitleZip(buildZip([{ name: 'readme.txt', content: 'nothing here' }])),
    /No \.srt or \.vtt files/,
  );
  await assert.rejects(() => extractSubtitleZip(new Uint8Array([1, 2, 3])), /not a valid ZIP archive/);
  await assert.rejects(
    () => extractSubtitleZip(buildZip([{ name: 'a.srt', content: 'x' }]).slice(0, -5)),
    /not a valid ZIP archive/,
  );
  const badOffset = buildZip([{ name: 'a.srt', content: 'x' }]);
  new DataView(badOffset.buffer).setUint32(badOffset.length - 6, 0x7fffffff, true);
  await assert.rejects(
    () => extractSubtitleZip(badOffset),
    /incomplete or unsupported/,
  );

  // Central directory extra fields are skipped correctly.
  const withExtra = await extractSubtitleZip(buildZip(
    [{ name: 'a.srt', content: SRT }],
    { extraCentralSize: 12 },
  ));
  assert.equal(withExtra.length, 1);
  assert.ok(srtToVtt(new TextDecoder('utf-8').decode(withExtra[0].bytes)).startsWith('WEBVTT'));
});

test('windows-1256 fallback and BOM stripping decode Persian subtitle files', async () => {
  const { decodeSubtitleBytes, vttFromSubtitle } = await loadFormat();
  const bytes = Uint8Array.from([0xd3, 0xe1, 0xc7, 0xe3, 0x20, 0xcf, 0xe4, 0xed, 0xc7]);
  const decoded = decodeSubtitleBytes(bytes);
  assert.equal(decoded.encoding, 'windows-1256');
  assert.equal(decoded.text, 'سلام دنيا');

  const bom = Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('WEBVTT\n\n00:01.000 --> 00:02.000\nسلام\n')]);
  const utf8 = decodeSubtitleBytes(bom);
  assert.equal(utf8.encoding, 'utf-8');
  assert.ok(utf8.text.startsWith('WEBVTT'));
  assert.equal(vttFromSubtitle(utf8.text, 'vtt').includes('&lt;'), false);

  const srtBytes = concat([
    Uint8Array.from([0xef, 0xbb, 0xbf]),
    new TextEncoder().encode('1\r\n00:00:01,000 --> 00:00:02,000\r\nسلام دنيا'),
  ]);
  const srt = decodeSubtitleBytes(srtBytes);
  assert.equal(srt.encoding, 'utf-8');
  const vtt = vttFromSubtitle(srt.text, 'srt');
  assert.ok(vtt.startsWith('WEBVTT\n\n'));
  assert.match(vtt, /00:00:01\.000 --> 00:00:02\.000/);
  assert.ok(vtt.includes('سلام دنيا'));
});

test('local-network and loopback hosts are blocked in client subtitle URL validation', async () => {
  const { validateSubtitleUrl } = await loadFormat();
  for (const host of [
    'localhost', 'sub.localhost', '127.0.0.1', '127.255.255.254', '10.0.0.5',
    '172.16.0.1', '172.31.255.254', '192.168.1.10', '169.254.169.254',
    'media.local', '0.0.0.0', '2130706433', '0x7f000001', '0177.0.0.1',
    '[::1]', '[fe80::1]', '[::ffff:127.0.0.1]',
  ]) {
    assert.throws(() => validateSubtitleUrl(`https://${host}/subs.vtt`), /Local network and loopback/, host);
  }
  for (const host of ['example.com', 'cdn.example.org', '172.15.0.1', '172.32.0.1', '127.example.com']) {
    assert.equal(validateSubtitleUrl(`https://${host}/subs.vtt`), `https://${host}/subs.vtt`, host);
  }
});
