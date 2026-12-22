// 生成 100 条随机货品（每条 3-10 个颜色，含主图），写入应用真实数据库：
//   macOS: ~/Library/Application Support/IMS Local/ims-local.db
//   Windows: %APPDATA%/IMS Local/ims-local.db
// 用法：node scripts/seed-goods.mjs
// 复用应用自身的校验、入库与图片保存逻辑（通过 vite SSR 加载 src/main 模块，electron 模块打桩）。
import { createServer } from 'vite'
import { deflateSync } from 'node:zlib'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const USER_DATA = process.platform === 'win32'
  ? join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'IMS Local')
  : join(homedir(), 'Library', 'Application Support', 'IMS Local')
const GOODS_COUNT = 100

// ---------- 可复现随机数 ----------
function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const random = mulberry32(20261020)
const randomInt = (min, max) => min + Math.floor(random() * (max - min + 1))
const pick = (list) => list[Math.floor(random() * list.length)]

// ---------- 极简 PNG 编码器（RGB8，无滤镜） ----------
const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(buffer) {
  let crc = -1
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ -1) >>> 0
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, 'ascii')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])))
  return Buffer.concat([length, typeBuffer, data, crc])
}

function hslToRgb(h, s, l) {
  const f = (n) => {
    const k = (n + h * 12) % 12
    const a = s * Math.min(l, 1 - l)
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))))
  }
  return [f(0), f(8), f(4)]
}

// 由种子生成 512x512 主图：竖向渐变底 + 斜纹 + 居中圆，每件货品图案不同
function generateMainImage(seed) {
  const rand = mulberry32(seed)
  const hue = rand()
  const stripeAngle = rand() * Math.PI
  const stripeWidth = 24 + rand() * 48
  const circleRadius = 110 + rand() * 90
  const light = rand() > 0.5
  const size = 512

  const base = hslToRgb(hue, 0.55, 0.5)
  const deep = hslToRgb(hue, 0.6, 0.32)
  const accent = hslToRgb((hue + 0.12) % 1, 0.5, light ? 0.78 : 0.22)

  const pixel = (x, y) => {
    let rgb = base.map((c, i) => Math.round(c + (deep[i] - c) * (y / size)))
    const wave = Math.sin((x * Math.cos(stripeAngle) + y * Math.sin(stripeAngle)) / stripeWidth)
    if (wave > 0.6) rgb = rgb.map((c) => Math.round(c * 0.85))
    const dx = x - size / 2
    const dy = y - size / 2
    if (dx * dx + dy * dy < circleRadius * circleRadius) rgb = accent
    return rgb
  }

  const raw = Buffer.alloc((size * 3 + 1) * size)
  for (let y = 0; y < size; y++) {
    const row = y * (size * 3 + 1)
    for (let x = 0; x < size; x++) {
      const [r, g, b] = pixel(x, y)
      raw[row + 1 + x * 3] = r
      raw[row + 2 + x * 3] = g
      raw[row + 3 + x * 3] = b
    }
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // 位深
  ihdr[9] = 2 // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

// ---------- 随机货品数据 ----------
const CATEGORIES = [
  '圆领T恤', '连帽卫衣', '牛仔夹克', '直筒牛仔裤', '碎花连衣裙', '牛津纺衬衫', '中长款风衣',
  '羊毛毛衣', '运动短裤', '百褶半身裙', '轻薄羽绒服', '束脚运动裤', 'POLO衫', '针织开衫',
  '休闲西装', '工装马甲', '灯芯绒长裤', '雪纺上衣', '棒球服外套', '高腰阔腿裤'
]
const STYLES = ['经典', '简约', '复古', '宽松', '修身', '日系', '韩系', '工装', '学院风', '街头', '通勤', '户外']
const COLORS = [
  ['黑色', '#1A1A1A'], ['白色', '#F5F5F5'], ['米白', '#EFE6D5'], ['卡其', '#B8A47E'],
  ['藏青', '#1F2A44'], ['天蓝', '#6BA8D9'], ['湖蓝', '#3D8FA8'], ['宝蓝', '#2B4AC7'],
  ['墨绿', '#2F4A3C'], ['草绿', '#6FA84E'], ['军绿', '#5A6B4A'], ['薄荷绿', '#9BD6C0'],
  ['酒红', '#7A2E3A'], ['正红', '#C42B2B'], ['砖红', '#A8573F'], ['粉色', '#E8A7B8'],
  ['藕粉', '#D9B8C4'], ['橘色', '#E07B39'], ['姜黄', '#D9A93B'], ['鹅黄', '#E8D97A'],
  ['咖啡', '#6B4A35'], ['驼色', '#B08856'], ['灰色', '#8C8C8C'], ['浅灰', '#C9C9C9'],
  ['深灰', '#4A4A4A'], ['紫色', '#7A5A9E'], ['薰衣草紫', '#B4A3D4'], ['杏色', '#E3C6A4'],
  ['靛蓝', '#3A4A7A'], ['松石绿', '#3FA88F'], ['豆沙绿', '#8FA885'], ['燕麦色', '#D6C9B0']
]

function buildGoodsInput(index) {
  const articleNumber = `SEED-${String(1000 + index)}`
  const name = `${pick(STYLES)}${pick(CATEGORIES)}`
  const unitPrice = randomInt(1999, 99999) / 100
  const cartonSize = `${randomInt(20, 100)}*${randomInt(20, 80)}*${randomInt(20, 120)}`
  const weight = randomInt(50, 2500)

  const colorCount = randomInt(3, 10)
  const colorPool = [...COLORS]
  const colors = []
  for (let i = 0; i < colorCount; i++) {
    const [colorName, colorHex] = colorPool.splice(Math.floor(random() * colorPool.length), 1)[0]
    colors.push({
      code: `${articleNumber}-${String(i + 1).padStart(2, '0')}`,
      colorName,
      colorHex,
      stock: randomInt(0, 500)
    })
  }

  return {
    name,
    articleNumber,
    image: { kind: 'replace', extension: 'png', data: new Uint8Array(generateMainImage(index * 7919 + 17)) },
    unitPrice,
    cartonSize,
    weight,
    colors
  }
}

// ---------- 加载应用模块并写入 ----------
const handlers = new Map()
const server = await createServer({
  configFile: false,
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] },
  appType: 'custom',
  ssr: { noExternal: ['electron'] },
  plugins: [{
    name: 'seed-electron-bridge',
    enforce: 'pre',
    resolveId(id) { return id === 'electron' ? '\0seed-electron' : null },
    load(id) {
      if (id !== '\0seed-electron') return null
      return `
        export const app = { getPath: () => ${JSON.stringify(USER_DATA)} };
        export const ipcMain = { handle: (name, handler) => globalThis.__imsSeedHandlers.set(name, handler) };
        export const net = { fetch: () => { throw new Error('net.fetch not used by seed') } };
        export const protocol = { handle: () => {} };
      `
    }
  }]
})

globalThis.__imsSeedHandlers = handlers

try {
  const databaseModule = await server.ssrLoadModule('/src/main/database.ts')
  const info = databaseModule.initializeDatabase()
  databaseModule.getDatabase().exec('PRAGMA busy_timeout = 10000')
  console.log(`数据库：${info.filePath} (schema v${info.schemaVersion})`)

  const goodsModule = await server.ssrLoadModule('/src/main/goods.ts')
  const localGoods = goodsModule.createLocalGoodsDataAccess()
  mkdirSync(join(USER_DATA, 'goods-images'), { recursive: true })
  const context = { source: 'local', generation: 0, undoContextId: 'seed-script' }
  const create = (input) => localGoods.create(context, input)

  let created = 0
  let skipped = 0
  let colorTotal = 0
  for (let i = 0; i < GOODS_COUNT; i++) {
    const input = buildGoodsInput(i)
    const result = await create(input)
    if (result.ok) {
      created++
      colorTotal += result.goods.colors.length
    } else {
      skipped++
      console.warn(`跳过 ${input.articleNumber}：${result.message}`)
    }
    if ((i + 1) % 20 === 0) console.log(`进度 ${i + 1}/${GOODS_COUNT}`)
  }
  console.log(`完成：新增 ${created} 条货品（共 ${colorTotal} 个颜色），跳过 ${skipped} 条`)
} finally {
  const databaseModule = await server.ssrLoadModule('/src/main/database.ts')
  databaseModule.closeDatabase()
  await server.close()
}
