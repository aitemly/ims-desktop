import NearestColor from '@lostelk/nearest-color'

const palette = new NearestColor()

export function colorNameFromHex(hex: string): string | null {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return null
  const match = palette.find(hex)
  const name = match?.chinese?.[0]
  return typeof name === 'string' ? name : null
}
