import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

async function loadFormat() {
  const src = fs.readFileSync(new URL('../pb_public/js/subtitle-format.js', import.meta.url), 'utf8');
  const url = 'data:text/javascript;base64,' + Buffer.from(src + `\n// ${Math.random()}-${Date.now()}`).toString('base64');
  return import(url);
}

test('subtitle URL validation accepts HTTP(S) .vtt/.srt up to 2000 chars and rejects others', async () => {
  const { validateSubtitleUrl } = await loadFormat();

  assert.equal(validateSubtitleUrl('  https://example.com/sub.vtt  '), 'https://example.com/sub.vtt');
  assert.equal(validateSubtitleUrl('http://example.com:8080/path/subs.srt?token=abc'), 'http://example.com:8080/path/subs.srt?token=abc');
  assert.equal(validateSubtitleUrl(''), '');
  assert.equal(validateSubtitleUrl('   '), '');

  for (const bad of [
    'not-a-url',
    'ftp://example.com/sub.vtt',
    'javascript:alert(1)',
    'https://example.com/sub.mp4',
    'https://example.com/sub.vtt.txt',
    'https://example.com/sub',
    'https://example.com/a b.vtt',
  ]) {
    assert.throws(() => validateSubtitleUrl(bad), /HTTP\(S\) subtitle link ending in \.vtt or \.srt/, bad);
  }

  const base = 'https://example.com/' + 'a'.repeat(1976) + '.vtt';
  assert.equal(base.length, 2000);
  assert.equal(validateSubtitleUrl(base), base);
  assert.throws(() => validateSubtitleUrl(base + 'a'), /2000 characters or fewer/);

  assert.throws(
    () => validateSubtitleUrl('http://example.com/sub.vtt', 'https:'),
    /mixed content/,
  );
  assert.equal(validateSubtitleUrl('https://example.com/sub.vtt', 'https:'), 'https://example.com/sub.vtt');
});

test('SRT to WebVTT conversion adds header, converts commas to dots, and escapes markup', async () => {
  const { srtToVtt, vttFromSubtitle } = await loadFormat();
  const srt = [
    '\uFEFF1',
    '00:00:01,250 --> 00:00:03,500',
    'Hello <b>world</b> & friends',
    '',
    '2',
    '00:00:04,000 --> 00:00:06,000',
    'سلام دنیا',
  ].join('\r\n');

  const vtt = srtToVtt(srt);
  assert.ok(vtt.startsWith('WEBVTT\n\n'));
  assert.match(vtt, /00:00:01\.250 --> 00:00:03\.500/);
  assert.match(vtt, /00:00:04\.000 --> 00:00:06\.000/);
  assert.ok(vtt.includes('Hello &lt;b&gt;world&lt;/b&gt; &amp; friends'));
  assert.ok(vtt.includes('سلام دنیا'));
  assert.equal(vttFromSubtitle(srt, 'srt'), vtt);
});

test('WebVTT sanitization keeps timestamps and rejects bad subtitle files', async () => {
  const { sanitizeVtt, vttFromSubtitle } = await loadFormat();
  const vtt = [
    'WEBVTT',
    '',
    '00:01.000 --> 00:03.000 align:center',
    '<i>Line</i> & more',
  ].join('\n');

  assert.equal(
    sanitizeVtt(vtt),
    'WEBVTT\n\n00:01.000 --> 00:03.000 align:center\n&lt;i&gt;Line&lt;/i&gt; &amp; more',
  );
  assert.equal(vttFromSubtitle(vtt, 'vtt'), sanitizeVtt(vtt));
  assert.throws(() => vttFromSubtitle('<html><body>404 Not Found</body></html>', 'vtt'), /not valid WebVTT/);
  assert.throws(() => vttFromSubtitle('WEBVTT\n\nno cues here', 'vtt'), /does not contain valid cues/);
  assert.throws(() => vttFromSubtitle('garbage', 'srt'), /does not contain valid cues/);
});
