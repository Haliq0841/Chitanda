import ffmpeg from 'fluent-ffmpeg'
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import * as Zapo from 'zapo-js'
import { getBinaryPath } from '../../Binary/init.js'

let ffmpegConfigured = false
async function configureFfmpeg() {
  if (ffmpegConfigured) return
  const binPath = await getBinaryPath('ffmpeg')
  console.log('[SAUDIO DEBUG] FFmpeg path:', binPath)
  ffmpeg.setFfmpegPath(binPath)
  ffmpegConfigured = true
}

const TMP_DIR = join(process.cwd(), 'tmp')
const MAX_STICKER_BYTES = 900 * 1024 // Target aman < 900 KB (batas WA 1 MB)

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
    throw new Error('Invalid WebP')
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
  throw new Error('Unsupported WebP chunk')
}

/* === Kompresi Adaptif Video -> WebP (< 900 KB) === */
const videoToWebpCompressed = async (inputBuffer) => {
  await configureFfmpeg()
  await mkdir(TMP_DIR, { recursive: true })

  const id = randomBytes(6).toString('hex')
  const inputPath = join(TMP_DIR, `${id}_vid_in.mp4`)
  const outputPath = join(TMP_DIR, `${id}_vid_out.webp`)

  const presets = [
    { size: 320, fps: 15, q: 55 },
    { size: 280, fps: 12, q: 40 },
    { size: 240, fps: 10, q: 30 },
    { size: 200, fps: 8,  q: 22 },
    { size: 160, fps: 6,  q: 15 },
  ]

  try {
    await writeFile(inputPath, inputBuffer)
    let lastBuffer = null

    for (const { size, fps, q } of presets) {
      await new Promise((resolve, reject) => {
        ffmpeg(inputPath)
          .outputOptions([
            '-vcodec', 'libwebp',
            '-vf', `scale='min(${size},iw)':min'(${size},ih)':force_original_aspect_ratio=decrease,fps=${fps},pad=${size}:${size}:-1:-1:color=white@0.0`,
            '-lossless', '0',
            '-q:v', String(q),
            '-compression_level', '6',
            '-loop', '0',
            '-preset', 'default',
            '-an',
            '-vsync', '0',
          ])
          .toFormat('webp')
          .on('error', reject)
          .on('end', resolve)
          .save(outputPath)
      })

      lastBuffer = await readFile(outputPath)
      console.log(
        `[SAUDIO DEBUG] WebP preset (${size}px, ${fps}fps, q=${q}) -> ${(lastBuffer.length / 1024).toFixed(1)} KB`
      )

      if (lastBuffer.length <= MAX_STICKER_BYTES) {
        return lastBuffer
      }
    }

    throw `Ukuran stiker masih ${(lastBuffer.length / 1024 / 1024).toFixed(2)} MB (melebihi batas 1 MB WhatsApp). Gunakan video yang lebih pendek.`
  } finally {
    await Promise.allSettled([unlink(inputPath), unlink(outputPath)])
  }
}

/* === Konversi Audio ke OGG Opus === */
const toOpus = async (inputBuffer) => {
  await configureFfmpeg()
  await mkdir(TMP_DIR, { recursive: true })

  const id = randomBytes(6).toString('hex')
  const inputPath = join(TMP_DIR, `${id}_aud_in.mp4`)
  const outputPath = join(TMP_DIR, `${id}_aud_out.ogg`)

  try {
    await writeFile(inputPath, inputBuffer)

    let durationSec = 1
    await new Promise((resolve, reject) => {
      ffmpeg(inputPath)
        .outputOptions([
          '-vn',
          '-sn',
          '-dn',
          '-map', '0:a:0',
          '-map_metadata', '-1',
          '-map_chapters', '-1',
          '-c:a', 'libopus',
          '-b:a', '32k',
          '-vbr', 'on',
          '-compression_level', '10',
          '-frame_duration', '20',
          '-application', 'voip',
          '-ar', '48000',
          '-ac', '1',
          '-f', 'ogg',
        ])
        .on('codecData', (data) => {
          const parts = String(data.duration || '').split(':')
          if (parts.length === 3) {
            const total =
              Number(parts[0]) * 3600 +
              Number(parts[1]) * 60 +
              parseFloat(parts[2])
            if (total > 0) durationSec = Math.max(1, Math.ceil(total))
          }
        })
        .on('error', reject)
        .on('end', resolve)
        .save(outputPath)
    })

    const buf = await readFile(outputPath)
    console.log(
      `[SAUDIO DEBUG] Opus OGG -> header=${buf.subarray(0, 4).toString('ascii')}, size=${(buf.length / 1024).toFixed(1)} KB, duration=${durationSec}s`
    )

    if (!buf || buf.length < 100) {
      throw new Error('Hasil konversi audio OGG kosong atau tidak valid')
    }

    return { buf, mimetype: 'audio/ogg; codecs=opus', durationSec }
  } finally {
    await Promise.allSettled([unlink(inputPath), unlink(outputPath)])
  }
}

async function sendAudioSticker(conn, jid, stickerBuf, audioBuf) {
  const client = conn.client ?? conn
  const MessageProto = Zapo.proto?.Message
  if (!MessageProto?.AudioMessage || !MessageProto?.StickerMessage) {
    throw 'Encoder AudioMessage/StickerMessage tidak ditemukan di zapo-js.'
  }

  const [opus, webp] = await Promise.all([
    toOpus(audioBuf),
    Promise.resolve(parseWebp(stickerBuf)),
  ])

  console.log('[SAUDIO DEBUG] Parsed WebP:', webp)

  // Jika upload 'ptt' mengembalikan url kosong, ubah 'ptt' menjadi 'audio'
  const [a, s] = await Promise.all([
    client.message.upload(opus.buf, { type: 'ptt', mimetype: opus.mimetype }),
    client.message.upload(stickerBuf, { type: 'sticker', mimetype: 'image/webp' }),
  ])

  console.log('[SAUDIO DEBUG] Upload Audio:', {
    url: a?.url,
    directPath: a?.directPath,
    fileLength: a?.fileLength,
    mediaKeyLen: toBufStrict(a?.mediaKey).length,
  })
  console.log('[SAUDIO DEBUG] Upload Sticker:', {
    url: s?.url,
    directPath: s?.directPath,
    fileLength: s?.fileLength,
    mediaKeyLen: toBufStrict(s?.mediaKey).length,
  })

  const aKey = toBufStrict(a.mediaKey)
  const sKey = toBufStrict(s.mediaKey)

  const audioBytes = Buffer.concat([
    Buffer.from(
      MessageProto.AudioMessage.encode({
        url: a.url,
        mimetype: opus.mimetype,
        fileSha256: toBufStrict(a.fileSha256),
        fileEncSha256: toBufStrict(a.fileEncSha256),
        fileLength: Number(a.fileLength ?? opus.buf.length),
        seconds: opus.durationSec,
        ptt: true,
        mediaKey: aKey,
        directPath: a.directPath,
        mediaKeyTimestamp: Number(a.mediaKeyTimestamp || Math.floor(Date.now() / 1000)),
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
        fileLength: Number(s.fileLength ?? stickerBuf.length),
        mediaKeyTimestamp: Number(s.mediaKeyTimestamp || Math.floor(Date.now() / 1000)),
        isAnimated: webp.isAnimated,
        stickerSentTs: Date.now(),
      }).finish()
    ),
    ld(
      17,
      Buffer.concat([
        mediaDomainInfo(sKey),
        ld(82, varint(13001)),
      ])
    ),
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

  let hookTriggered = false
  const originalEncode = MessageProto.encode
  MessageProto.encode = function (msg, w) {
    const msgSecret = msg?.messageContextInfo?.messageSecret
    if (msgSecret && toBufStrict(msgSecret).toString('hex') === secretHex) {
      hookTriggered = true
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
    const sendRes = await client.message.send(jid, payload, {
      additionalAttributes: { type: 'text' },
    })
    console.log('[SAUDIO DEBUG] Hook triggered:', hookTriggered, '| Send res:', sendRes?.key?.id || sendRes)
  } finally {
    MessageProto.encode = originalEncode
  }
}

let handler = async (m, { conn, command, usedPrefix }) => {
  let q = m.quoted ? m.quoted : m
  let mime = (q.msg || q).mimetype || ''

  if (!/video/.test(mime)) {
    throw `Kirim atau balas video dengan caption *${usedPrefix + command}*`
  }

  try {
    console.log('[SAUDIO DEBUG] Downloading video...')
    let videoBuffer = await q.download()
    if (!videoBuffer) throw 'Gagal mengunduh video!'
    console.log(`[SAUDIO DEBUG] Video downloaded: ${(videoBuffer.length / 1024).toFixed(1)} KB`)

    let webpBuffer = await videoToWebpCompressed(videoBuffer)
    await sendAudioSticker(conn, m.chat, webpBuffer, videoBuffer)
  } catch (err) {
    console.error('[SAUDIO ERROR]:', err)
    throw typeof err === 'string' ? err : `Gagal membuat sticker audio: ${err.message || err}`
  }
}

handler.help = ['saudio', 'sa', 'stickeraudio']
handler.tags = ['maker']
handler.command = /^(saudio|sa|stickeraudio)$/i
handler.limit = 1

export default handler
