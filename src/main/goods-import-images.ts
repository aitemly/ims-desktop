import { BrowserWindow } from 'electron'
import { dominantHex } from '../shared/dominant-color'

export interface ImportImageInspection { thumbnail: string; hex: string | null }
export interface ImportImageInspector {
  inspect(data: Uint8Array, extension: string): Promise<ImportImageInspection>
  close(): void
}

// Check the ZIP directory before ExcelJS expands the workbook into memory.
export function validateImportArchive(buffer: Buffer): void {
  if (buffer.length > 20 * 1024 * 1024) throw new Error('Excel 文件不能超过 20 MB')
  let end = -1
  for (let offset = buffer.length - 22; offset >= Math.max(0, buffer.length - 65557); offset--) {
    if (buffer.readUInt32LE(offset) === 0x06054b50 && offset + 22 + buffer.readUInt16LE(offset + 20) === buffer.length) { end = offset; break }
  }
  if (end < 0) throw new Error('无效的 .xlsx 文件')
  const count = buffer.readUInt16LE(end + 10)
  let offset = buffer.readUInt32LE(end + 16)
  if (count > 25000 || offset === 0xffffffff || buffer.readUInt16LE(end + 4) !== 0) throw new Error('Excel 文件结构超出限制，请拆分文件')
  let expanded = 0
  for (let index = 0; index < count; index++) {
    if (offset + 46 > end || buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('Excel 文件结构损坏')
    expanded += buffer.readUInt32LE(offset + 24)
    if (expanded > 128 * 1024 * 1024) throw new Error('Excel 解压后不能超过 128 MB，请拆分文件')
    const nameLength = buffer.readUInt16LE(offset + 28)
    const next = offset + 46 + nameLength + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32)
    if (next > end) throw new Error('Excel 文件结构损坏')
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength)
    if (/^xl\/(richData\/|cellimages\.xml)/i.test(name)) throw new Error('暂不支持「置于单元格」图片，请在 Excel 中转换为浮动图片，将左上角放入对应图片列')
    offset = next
  }
  if (offset !== end) throw new Error('Excel 文件结构无效')
}

// Chromium decodes all accepted formats consistently, including GIF and WebP.
// One isolated decoder per preview; no catalog images are saved here.
export function createImportImageInspector(): ImportImageInspector {
  let window: BrowserWindow | null = null
  return {
    async inspect(data, extension) {
      if (!window) {
        window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
        window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
        await window.loadURL('about:blank')
      }
      const url = `data:image/${extension === 'jpg' ? 'jpeg' : extension};base64,${Buffer.from(data).toString('base64')}`
      return window.webContents.executeJavaScript(`(async () => {
        const image = new Image(); image.src = ${JSON.stringify(url)};
        let timer;
        try { await Promise.race([image.decode(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('图片解码超时')), 10000) })]); }
        finally { clearTimeout(timer); }
        if (!image.naturalWidth || image.naturalWidth * image.naturalHeight > 40000000) throw new Error('图片不能超过 4000 万像素');
        const canvas = document.createElement('canvas');
        const scale = Math.min(1, 96 / Math.max(image.naturalWidth, image.naturalHeight));
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale)); canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        const thumbnail = canvas.toDataURL('image/png');
        const width = Math.max(1, Math.floor(image.naturalWidth / 2)), height = Math.max(1, Math.floor(image.naturalHeight / 2));
        const ratio = Math.min(1, 256 / Math.max(width, height));
        canvas.width = Math.max(1, Math.round(width * ratio)); canvas.height = Math.max(1, Math.round(height * ratio));
        context.imageSmoothingEnabled = false;
        context.drawImage(image, Math.floor((image.naturalWidth - width) / 2), Math.floor((image.naturalHeight - height) / 2), width, height, 0, 0, canvas.width, canvas.height);
        return { thumbnail, hex: (${dominantHex.toString()})(context.getImageData(0, 0, canvas.width, canvas.height).data) };
      })()`)
    },
    close() { window?.destroy(); window = null }
  }
}
