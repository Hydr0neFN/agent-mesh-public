import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { sniffImage, sniffImageB64, b64DecodedLength } from '../lib/util.js'

// Helper to create buffers
const bufFrom = (arr) => Buffer.from(arr)

// 1. sniffImage

test('sniffImage', () => {
  // JPEG
  assert.strictEqual(sniffImage(bufFrom([0xff,0xd8,0xff,0xe0,0,0,0,0])), 'image/jpeg')
  // PNG
  assert.strictEqual(sniffImage(bufFrom([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a])), 'image/png')
  // GIF87a and GIF89a
  assert.strictEqual(sniffImage(Buffer.from('GIF87a....','latin1')), 'image/gif')
  assert.strictEqual(sniffImage(Buffer.from('GIF89a....','latin1')), 'image/gif')
  // WEBP
  assert.strictEqual(sniffImage(Buffer.concat([Buffer.from('RIFF'), Buffer.from([1,2,3,4]), Buffer.from('WEBP')])), 'image/webp')
  // null/undefined
  assert.strictEqual(sniffImage(null), null)
  assert.strictEqual(sniffImage(undefined), null)
  // too short
  assert.strictEqual(sniffImage(bufFrom([0xff,0xd8,0xff])), null)
  // incomplete PNG
  assert.strictEqual(sniffImage(bufFrom([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a])), null)
  // non-image
  assert.strictEqual(sniffImage(Buffer.concat([Buffer.from('RIFF'), Buffer.from([1,2,3,4]), Buffer.from('WAVE')])), null)
  assert.strictEqual(sniffImage(Buffer.from('hello world, plain text')) , null)
})

// 2. sniffImageB64

test('sniffImageB64', () => {
  const pngBuf = bufFrom([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a])
  const jpegBuf = bufFrom([0xff,0xd8,0xff,0xe0,0,0,0,0])
  assert.strictEqual(sniffImageB64(pngBuf.toString('base64')), 'image/png')
  assert.strictEqual(sniffImageB64(jpegBuf.toString('base64')), 'image/jpeg')
  assert.strictEqual(sniffImageB64(Buffer.from('hello world').toString('base64')), null)
})

// 3. b64DecodedLength

test('b64DecodedLength', () => {
  assert.strictEqual(b64DecodedLength(''), 0)
  assert.strictEqual(b64DecodedLength('YWJj'), 3)
  assert.strictEqual(b64DecodedLength('YWI='), 2)
  assert.strictEqual(b64DecodedLength('YQ=='), 1)

  const s = crypto.randomBytes(1000).toString('base64')
  assert.strictEqual(b64DecodedLength(s), Buffer.from(s,'base64').length)
})
