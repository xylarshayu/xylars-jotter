// Renders every app icon from the drawing in icon-source.png (no image dependencies):
//   node scripts/icons.mjs
// The source is pixel art (128×128, transparent). Each icon puts it on the app's light
// background: a transparent black drawing would vanish in dark browser tabs, and iOS fills
// transparency with black. Its bounding box is centred.
import { readFileSync, writeFileSync } from "node:fs"
import { deflateSync, inflateSync } from "node:zlib"

const BG = [0xf6, 0xf5, 0xf1] // --bg in app.css and the manifest's background_color
const BG_HEX = "#f6f5f1"

/* ------------------------------- PNG I/O ------------------------------ */

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc = (buf) => {
  let c = 0xffffffff
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
const chunk = (type, data) => {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type), data])
  const c = Buffer.alloc(4)
  c.writeUInt32BE(crc(td))
  return Buffer.concat([len, td, c])
}

/** Reads an 8-bit RGBA, non-interlaced PNG (what Aseprite exports). */
function readPng(buf) {
  let w = 0
  let h = 0
  const idat = []
  for (let i = 8; i < buf.length;) {
    const n = buf.readUInt32BE(i)
    const type = buf.toString("latin1", i + 4, i + 8)
    const data = buf.subarray(i + 8, i + 8 + n)
    if (type === "IHDR") {
      w = data.readUInt32BE(0)
      h = data.readUInt32BE(4)
      if (data[8] !== 8 || data[9] !== 6 || data[12] !== 0)
        throw new Error("icon-source.png must be 8-bit RGBA, not interlaced")
    } else if (type === "IDAT") idat.push(data)
    i += 12 + n
  }
  const raw = inflateSync(Buffer.concat(idat))
  const stride = w * 4
  const px = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)]
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x]
      const a = x >= 4 ? px[y * stride + x - 4] : 0
      const b = y > 0 ? px[(y - 1) * stride + x] : 0
      const c = x >= 4 && y > 0 ? px[(y - 1) * stride + x - 4] : 0
      let p = 0
      if (f === 1) p = a
      else if (f === 2) p = b
      else if (f === 3) p = (a + b) >> 1
      else if (f === 4) {
        const pa = Math.abs(b - c)
        const pb = Math.abs(a - c)
        const pc = Math.abs(a + b - 2 * c)
        p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      }
      px[y * stride + x] = (v + p) & 0xff
    }
  }
  return { w, h, px }
}

function writePng(size, rgba) {
  const raw = Buffer.alloc(size * (size * 4 + 1))
  for (let y = 0; y < size; y++)
    raw.set(rgba.subarray(y * size * 4, (y + 1) * size * 4), y * (size * 4 + 1) + 1)
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ])
}

/* ------------------------------- drawing ------------------------------ */

const src = readPng(readFileSync(new URL("icon-source.png", import.meta.url)))
const at = (x, y) => {
  if (x < 0 || y < 0 || x >= src.w || y >= src.h) return [0, 0, 0, 0]
  const i = (y * src.w + x) * 4
  return [src.px[i], src.px[i + 1], src.px[i + 2], src.px[i + 3]]
}
let [x0, y0, x1, y1] = [src.w, src.h, -1, -1]
for (let y = 0; y < src.h; y++)
  for (let x = 0; x < src.w; x++)
    if (at(x, y)[3]) {
      x0 = Math.min(x0, x)
      y0 = Math.min(y0, y)
      x1 = Math.max(x1, x + 1)
      y1 = Math.max(y1, y + 1)
    }
if (x1 < 0) throw new Error("icon-source.png is empty")
// Whole source pixels that centre the drawing on its own canvas.
const dx = Math.round((src.w - x1 - x0) / 2)
const dy = Math.round((src.h - y1 - y0) / 2)
const cx = (x0 + x1) / 2 + dx
const cy = (y0 + y1) / 2 + dy

// Signed distance to a rounded square of side `s` at the origin corner.
const rsq = (x, y, s, r) => {
  const qx = Math.abs(x - s / 2) - s / 2 + r
  const qy = Math.abs(y - s / 2) - s / 2 + r
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r
}

/**
 * `scale` output pixels per source pixel. Rounded corners only where nothing else masks the
 * icon (browsers and desktops show it as is; Android and iOS apply their own shape).
 */
function render(size, { scale, rounded }) {
  // Whole-pixel origin, so integer scales stay crisp.
  const ox = Math.round(size / 2 - ((x0 + x1) / 2) * scale)
  const oy = Math.round(size / 2 - ((y0 + y1) / 2) * scale)
  const N = 4 // samples per axis
  const out = new Uint8Array(size * size * 4)
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let [r, g, b, a] = [0, 0, 0, 0]
      for (let j = 0; j < N; j++)
        for (let i = 0; i < N; i++) {
          const px = x + (i + 0.5) / N
          const py = y + (j + 0.5) / N
          if (rounded && rsq(px, py, size, size * 0.22) > 0) continue
          const s = at(Math.floor((px - ox) / scale), Math.floor((py - oy) / scale))
          const k = s[3] / 255
          r += BG[0] + (s[0] - BG[0]) * k
          g += BG[1] + (s[1] - BG[1]) * k
          b += BG[2] + (s[2] - BG[2]) * k
          a += 1
        }
      const o = (y * size + x) * 4
      out[o] = a && Math.round(r / a)
      out[o + 1] = a && Math.round(g / a)
      out[o + 2] = a && Math.round(b / a)
      out[o + 3] = Math.round((a / (N * N)) * 255)
    }
  return writePng(size, out)
}

/** The largest scale that keeps every drawn pixel inside the maskable safe circle (r = 40%). */
function maskableScale(size) {
  let far = 0
  for (let y = 0; y < src.h; y++)
    for (let x = 0; x < src.w; x++)
      if (at(x, y)[3])
        for (const [u, v] of [
          [x, y],
          [x + 1, y],
          [x, y + 1],
          [x + 1, y + 1],
        ])
          far = Math.max(far, Math.hypot(u + dx - cx, v + dy - cy))
  return (size * 0.4) / far
}

/** The favicon: one path per colour (no seams between pixels), on the rounded tile. */
function svg() {
  const paths = new Map()
  for (let y = 0; y < src.h; y++)
    for (let x = 0; x < src.w;) {
      const [r, g, b, a] = at(x, y)
      if (!a) {
        x++
        continue
      }
      let e = x + 1
      while (e < src.w && at(e, y).join() === [r, g, b, a].join()) e++
      const fill = "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")
      const key = a === 255 ? fill : `${fill}" fill-opacity="${(a / 255).toFixed(3)}`
      paths.set(key, (paths.get(key) ?? "") + `M${x + dx} ${y + dy}h${e - x}v1h${x - e}z`)
      x = e
    }
  const s = src.w
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${s} ${s}">` +
    `<rect width="${s}" height="${s}" rx="${s * 0.22}" fill="${BG_HEX}"/>` +
    [...paths].map(([fill, d]) => `<path fill="${fill}" d="${d}"/>`).join("") +
    `</svg>\n`
  )
}

/** favicon.ico for browsers that skip the SVG (Safari): PNG images inside an ICO directory. */
function ico(pngs) {
  const head = Buffer.alloc(6 + 16 * pngs.length)
  head.writeUInt16LE(1, 2)
  head.writeUInt16LE(pngs.length, 4)
  let offset = head.length
  pngs.forEach(([size, png], i) => {
    const e = 6 + 16 * i
    head[e] = size % 256
    head[e + 1] = size % 256
    head.writeUInt16LE(1, e + 4)
    head.writeUInt16LE(32, e + 6)
    head.writeUInt32LE(png.length, e + 8)
    head.writeUInt32LE(offset, e + 12)
    offset += png.length
  })
  return Buffer.concat([head, ...pngs.map(([, png]) => png)])
}

const out = new URL("../public/", import.meta.url)
const native = (size) => size / src.w
writeFileSync(new URL("icon.svg", out), svg())
writeFileSync(
  new URL("favicon.ico", out),
  ico([16, 32, 48].map((n) => [n, render(n, { scale: native(n), rounded: true })])),
)
writeFileSync(new URL("icon-180.png", out), render(180, { scale: native(180), rounded: false }))
writeFileSync(new URL("icon-192.png", out), render(192, { scale: native(192), rounded: true }))
writeFileSync(new URL("icon-512.png", out), render(512, { scale: native(512), rounded: true }))
writeFileSync(
  new URL("icon-maskable-512.png", out),
  render(512, { scale: maskableScale(512), rounded: false }),
)
