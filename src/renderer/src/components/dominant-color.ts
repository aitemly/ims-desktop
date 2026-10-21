import { dominantHex } from '../../../shared/dominant-color'
export { dominantHex } from '../../../shared/dominant-color'

// Bound the histogram size and avoid interpolating pixels into new colors.
const MAX_SAMPLE_SIZE = 256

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
