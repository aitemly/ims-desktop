import { BrowserWindow } from 'electron'
import { dominantHex } from '../shared/dominant-color'
import { validateImportArchive } from '@ims/local-service'
import type { ImportImageInspection, ImportImageInspector } from '@ims/local-service'

export { validateImportArchive }
export type { ImportImageInspection, ImportImageInspector }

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
