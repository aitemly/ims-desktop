export function dominantHex(pixels: Uint8ClampedArray): string | null {
  const counts = new Map<number, number>()
  let winner: number | null = null
  let highest = 0
  for (let offset = 0; offset < pixels.length; offset += 4) {
    if (pixels[offset + 3] === 0) continue
    const rgb = (pixels[offset] << 16) | (pixels[offset + 1] << 8) | pixels[offset + 2]
    const count = (counts.get(rgb) ?? 0) + 1
    counts.set(rgb, count)
    if (count > highest) { highest = count; winner = rgb }
  }
  return winner === null ? null : `#${winner.toString(16).padStart(6, '0').toUpperCase()}`
}
