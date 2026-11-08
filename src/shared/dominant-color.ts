export function dominantHex(pixels: Uint8ClampedArray): string | null {
  // 量化直方图：按 5-bit 分桶聚类近似色，避免渐变/纹理图每像素色值唯一而取到中点灰
  const BUCKETS = 32
  const SHIFT = 3
  const counts = new Map<number, number>()
  const sums = new Map<number, { r: number; g: number; b: number }>()
  let winner: number | null = null
  let highest = 0
  for (let offset = 0; offset < pixels.length; offset += 4) {
    if (pixels[offset + 3] < 128) continue
    const r = pixels[offset]
    const g = pixels[offset + 1]
    const b = pixels[offset + 2]
    const key = ((r >> SHIFT) << 10) | ((g >> SHIFT) << 5) | (b >> SHIFT)
    const count = (counts.get(key) ?? 0) + 1
    counts.set(key, count)
    const sum = sums.get(key) ?? { r: 0, g: 0, b: 0 }
    sum.r += r
    sum.g += g
    sum.b += b
    sums.set(key, sum)
    if (count > highest) { highest = count; winner = key }
  }
  if (winner === null) return null
  const sum = sums.get(winner)!
  const count = counts.get(winner)!
  const toChannel = (total: number) => Math.min(255, Math.round(total / count))
  const rgb = (toChannel(sum.r) << 16) | (toChannel(sum.g) << 8) | toChannel(sum.b)
  return `#${rgb.toString(16).padStart(6, '0').toUpperCase()}`
}
