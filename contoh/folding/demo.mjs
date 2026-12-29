// Contoh terbatas pada log buatan di memori proses.
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'

const hash = data => createHash('sha256').update(data).digest('hex')

function fold(input) {
  const source = Buffer.from(input)
  const starts = source.length ? [0] : []
  for (let i = 0; i < source.length - 1; i++) {
    if (source[i] === 10) starts.push(i + 1)
  }
  const errorLines = starts.flatMap((start, i) =>
    source.subarray(start, starts[i + 1]).includes('ERROR') ? [i + 1] : [])
  const map = { version: hash(source), bytes: source.length, lines: starts.length, errorLines }
  return { source, map, starts }
}

function restore(archive, expected) {
  if (hash(archive.source) !== expected) throw Error('VERSI_HILANG')
  return Buffer.from(archive.source)
}

function unfold(archive, expected, first, last) {
  const data = restore(archive, expected)
  const { starts } = archive
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) ||
      first < 1 || last < first || last > starts.length) throw Error('RENTANG_TIDAK_SAH')
  return data.subarray(starts[first - 1], starts[last])
}

const lines = Array.from({ length: 121 }, (_, i) => i === 60
  ? 'T41 · ERROR · Respons terlambat setelah 30 detik.'
  : 'T41 · Langkah ' + (i + 1) + ' selesai.')
const original = Buffer.from(lines.join('\r\n'))
const sample = fold(original)
const { version } = sample.map
const args = process.argv.slice(2)
if (args.length === 0) {
  console.log(JSON.stringify(sample.map, null, 2))
} else if (args.length === 1 && args[0] === '--uji') {
  assert.deepEqual(sample.map.errorLines, [61])
  assert.deepEqual(unfold(sample, version, 61, 61), Buffer.from(lines[60] + '\r\n'))
  assert.deepEqual(unfold(sample, version, 121, 121), Buffer.from(lines[120]))
  for (const text of ['', '\n', '\uFEFFpagi 🌤\r\n\r\nakhir', 'a\nb\n', original.toString()]) {
    const bytes = Buffer.from(text)
    const a = fold(bytes)
    const ref = a.map.version
    assert.deepEqual(restore(a, ref), bytes)
    const pieces = a.starts.map((_, i) => unfold(a, ref, i + 1, i + 1))
    assert.deepEqual(Buffer.concat(pieces), bytes)
  }
  for (const [first, last] of [[0, 1], [2, 1], [1, 122], [1.5, 2], [NaN, 2]]) {
    assert.throws(() => unfold(sample, version, first, last), /RENTANG_TIDAK_SAH/)
  }
  assert.throws(() => unfold(sample, hash(Buffer.from('lain')), 1, 1), /VERSI_HILANG/)
  const broken = fold(original)
  broken.source[0] ^= 1
  assert.throws(() => restore(broken, version), /VERSI_HILANG/)
  console.log('Lulus. Galat di baris 61 dan seluruh byte dapat dipulihkan.')
} else if (args.length === 2 && args.every(x => /^\d+$/.test(x))) {
  process.stdout.write(unfold(sample, version, Number(args[0]), Number(args[1])))
} else {
  console.error('Gunakan node demo.mjs, node demo.mjs 60 62, atau node demo.mjs --uji')
  process.exitCode = 2
}
