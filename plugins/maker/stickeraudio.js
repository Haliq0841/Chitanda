//kredit JamvanHax0r — Fiony Bot
import ffmpeg from 'fluent-ffmpeg'
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import * as Zapo from 'zapo-js'
import { videoToWebp } from '../../lib/exif.js'
import { getBinaryPath } from '../../Binary/init.js'

let ffmpegConfigured = false
async function configureFfmpeg() {
  if (ffmpegConfigured) return
  ffmpeg.setFfmpegPath(await getBinaryPath('ffmpeg'))
  ffmpegConfigured = true
}

const TMP_DIR = join(process.cwd(), 'tmp')

/* === Helper Protobuf Wire Encoding (Zapo JS Field 134: audioStickerMessage) === */
function varint(n) {
  let v = BigInt(n)
  const out = []
  while (v > 127n) {
    out.push(Number((v & 127n) | 128n))
    v >>= 7n
  }
  out.push(Number(v))
  return Buffer.from(out)
}

function ld(field, body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body)
  return Buffer.concat([varint((field << 3) | 2), varint(buf.length), buf])
}

function toBufStrict(val) {
  if (!val) return Buffer.alloc(0)
  if (Buffer.isBuffer(val)) return val
  if (val instanceof Uint8Array) return Buffer.from(val)
  return Buffer.from(String(val), 'base64')
}

function mediaDomainInfo(keyBuf) {
  return ld(74, Buffer.concat([Buffer.from([0x08, 0x01]), ld(2, keyBuf)]))
}

function parseWebp(b) {
  if (
    b.length < 30 ||
    b.toString('ascii', 0, 4) !== 'RIFF' ||
    b.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    throw new Error('Buffer bukan format WebP yang valid')
  }
  const c = b.toString('ascii', 12, 16)
  if (c === 'VP8 ') {
    return {
      width: b.readUInt16LE(26) & 0x3fff,
      height: b.readUInt16LE(28) & 0x3fff,
      isAnimated: false,
    }
  }
  if (c === 'VP8L') {
    return {
      width: 1 + (b[21] | ((b[22] & 0x3f) << 8)),
      height: 1 + ((b[22] >> 6) | (b[23] << 2) | ((b[24] & 0x0f) << 10)),
      isAnimated: false,
    }
  }
  if (c === 'VP8X') {
    return {
      width: 1 + b.readUIntLE(24, 3),
      height: 1 + b.readUIntLE(27, 3),
      isAnimated: (b[20] & 2) !== 0,
    }
  }
  throw new Error('Chunk WebP tidak didukung')
}

/* === Konversi Audio ke OGG Opus via fluent-ffmpeg === */
const toOpus = async (inputBuffer) => {
  if (inputBuffer.subarray(0, 4).toString('ascii') === 'OggS') {
    return inputBuffer
  }

  await configureFfmpeg()
  await mkdir(TMP_DIR, { recursive: true })

  const id = randomBytes(6).toString('hex')
  const inputPath = join(TMP_DIR, `${id}_in.mp4`)
  const outputPath = join(TMP_DIR, `${id}_out.ogg`)

  try {
    await writeFile(inputPath, inputBuffer)

    await new Promise((resolve, reject) => {
      ffmpeg(inputPath)
        .noVideo()
        .audioCodec('libopus')
        .audioBitrate('64k')
        .audioFrequency(48000)
        .audioChannels(1)
        .outputOptions(['-map_metadata', '-1'])
        .format('ogg')
        .on('error', reject)
        .on('end', resolve)
        .save(outputPath)
    })

    return await readFile(outputPath)
  } finally {
    await Promise.allSettled([unlink(inputPath), unlink(outputPath)])
  }
}

/* === Kirim AudioSticker via Zapo Proto Hook === */
async function sendAudioSticker(conn, jid, webpBuffer, opusBuffer, quote) {
  const MessageProto = Zapo.proto?.Message
  if (!MessageProto?.AudioMessage || !MessageProto?.StickerMessage) {
    throw 'Encoder AudioMessage/StickerMessage tidak ditemukan di zapo-js!'
  }

  const webp = parseWebp(webpBuffer)

  const [a, s] = await Promise.all([
    conn.message.upload(opusBuffer, {
      type: 'audio',
      mimetype: 'audio/ogg; codecs=opus',
    }),
    conn.message.upload(webpBuffer, {
      type: 'sticker',
      mimetype: 'image/webp',
    }),
  ])

  const aKey = toBufStrict(a.mediaKey)
  const sKey = toBufStrict(s.mediaKey)

  const audioBytes = Buffer.concat([
    Buffer.from(
      MessageProto.AudioMessage.encode({
        url: a.url,
        mimetype: 'audio/ogg; codecs=opus',
        fileSha256: toBufStrict(a.fileSha256),
        fileEncSha256: toBufStrict(a.fileEncSha256),
        fileLength: a.fileLength ?? opusBuffer.length,
        mediaKey: aKey,
        directPath: a.directPath,
        mediaKeyTimestamp: a.mediaKeyTimestamp || Math.floor(Date.now() / 1000),
      }).finish()
    ),
    ld(17, mediaDomainInfo(aKey)),
  ])

  const stickerBase = Buffer.concat([
    Buffer.from(
      MessageProto.StickerMessage.encode({
        url: s.url,
        fileSha256: toBufStrict(s.fileSha256),
        fileEncSha256: toBufStrict(s.fileEncSha256),
        mediaKey: sKey,
        mimetype: 'image/webp',
        height: webp.height,
        width: webp.width,
        directPath: s.directPath,
        fileLength: s.fileLength ?? webpBuffer.length,
        mediaKeyTimestamp: s.mediaKeyTimestamp || Math.floor(Date.now() / 1000),
        isAnimated: webp.isAnimated,
        stickerSentTs: Date.now(),
      }).finish()
    ),
    ld(17, Buffer.concat([mediaDomainInfo(sKey), ld(82, varint(13001))])),
  ])

  const futureProofBody = ld(1, ld(26, Buffer.concat([stickerBase, ld(26, audioBytes)])))
  const secret = randomBytes(32)
  const secretHex = secret.toString('hex')
  const rawField134 = ld(134, futureProofBody)

  const payload = {
    extendedTextMessage: { text: ' ' },
    messageContextInfo: {
      messageSecret: secret,
    },
  }

  const originalEncode = MessageProto.encode
  MessageProto.encode = function (msg, w) {
    const msgSecret = msg?.messageContextInfo?.messageSecret
    if (msgSecret && toBufStrict(msgSecret).toString('hex') === secretHex) {
      const cleanMsg = { messageContextInfo: msg.messageContextInfo }
      const out = originalEncode.call(this, cleanMsg, w)
      if (out && typeof out.uint32 === 'function') {
        out.uint32((134 << 3) | 2).bytes(futureProofBody)
        return out
      }
      if (out instanceof Uint8Array) {
        return Buffer.concat([Buffer.from(out), rawField134])
      }
      return out
    }
    return originalEncode.call(this, msg, w)
  }

  try {
    await conn.message.send(jid, payload, {
      quote,
      additionalAttributes: { type: 'text' },
    })
  } finally {
    MessageProto.encode = originalEncode
  }
}

/* === Handler Chitanda === */
let handler = async (m, { conn, command, usedPrefix }) => {
  let q = m.quoted ? m.quoted : m
  let mime = (q.msg || q).mimetype || ''

  if (!/video/.test(mime)) {
    throw `Kirim atau balas video dengan caption *${usedPrefix + command}*`
  }

  let videoBuffer = await q.download()
  if (!videoBuffer) throw 'Gagal mengunduh video!'

  // 1. Buat WebP dari video via lib/exif.js (tanpa batas durasi)
  let webpBuffer = await videoToWebp(videoBuffer)

  // 2. Ekstrak & convert audio video -> OGG Opus via fluent-ffmpeg
  let opusBuffer
  try {
    opusBuffer = await toOpus(videoBuffer)
  } catch {
    throw 'Video tidak memiliki audio atau gagal dikonversi ke OGG!'
  }

  // 3. Upload & kirim dengan wire-encoding Zapo JS
  await sendAudioSticker(conn, m.chat, webpBuffer, opusBuffer, m)
}

handler.help = ['saudio', 'sa', 'stickeraudio']
handler.tags = ['maker']
handler.command = /^(saudio|sa|stickeraudio)$/i
handler.limit = 1

export default handler
