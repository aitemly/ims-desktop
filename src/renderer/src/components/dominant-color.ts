// Bound the histogram size and avoid interpolating pixels into new colors.
const MAX_SAMPLE_SIZE = 256

export function dominantHex(pixels: Uint8ClampedArray): string | null {
  const counts = new Map<number, number>()
  let winner: number | null = null
  let highest = 0
  for (let offset = 0; offset < pixels.length; offset += 4) {
    if (pixels[offset + 3] === 0) continue
    const rgb = (pixels[offset] << 16) | (pixels[offset + 1] << 8) | pixels[offset + 2]
    const count = (counts.get(rgb) ?? 0) + 1
    counts.set(rgb, count)
    if (count > highest) {
      highest = count
      winner = rgb
    }
  }
  return winner === null ? null : `#${winner.toString(16).padStart(6, '0').toUpperCase()}`
}

export async function extractCenterColor(file: File): Promise<string | null> {
  const bitmap = await createImageBitmap(file)
  try {
    // Use only the middle 50% of each dimension, excluding the outer quarters.
    const width = Math.max(1, Math.floor(bitmap.width / 2))
    const height = Math.max(1, Math.floor(bitmap.height / 2))
    const left = Math.floor((bitmap.width - width) / 2)
    const top = Math.floor((bitmap.height - height) / 2)
    const scale = Math.min(1, MAX_SAMPLE_SIZE / Math.max(width, height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(width * scale))
    canvas.height = Math.max(1, Math.round(height * scale))
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) return null
    context.imageSmoothingEnabled = false
    context.drawImage(bitmap, left, top, width, height, 0, 0, canvas.width, canvas.height)
    return dominantHex(context.getImageData(0, 0, canvas.width, canvas.height).data)
  } finally {
    bitmap.close()
  }
}
