import type { MockFilePlatform, MockSavedFile } from '@ims/mock-service'

/**
 * 浏览器平台文件能力（仅在浏览器入口使用）：
 * 导出通过 Blob 下载到本地浏览器下载目录，导入通过隐藏 file input 读取用户选择的 CSV 文本。
 * 所有凭据只留在内存 Mock 中，绝不读取桌面用户数据目录。
 */
export function createBrowserMockFilePlatform(): MockFilePlatform {
  return {
    async saveFile(file: MockSavedFile) {
      const part: BlobPart = typeof file.content === 'string' ? file.content : new Uint8Array(file.content)
      const blob = new Blob([part], { type: file.mimeType })
      const url = URL.createObjectURL(blob)
      try {
        const link = document.createElement('a')
        link.href = url
        link.download = file.fileName
        link.rel = 'noopener'
        document.body.appendChild(link)
        link.click()
        link.remove()
        return { canceled: false, filePath: file.fileName }
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 2000)
      }
    },
    async openFile(options) {
      return new Promise((resolvePromise) => {
        const input = document.createElement('input')
        input.type = 'file'
        input.accept = options.extensions.map((ext) => `.${ext}`).join(',')
        input.style.display = 'none'
        let settled = false
        const finish = (value: { fileName: string; text: string } | null) => {
          if (settled) return
          settled = true
          input.remove()
          resolvePromise(value)
        }
        input.addEventListener('change', () => {
          const chosen = input.files?.[0]
          if (!chosen) { finish(null); return }
          chosen.text().then(
            (text) => finish({ fileName: chosen.name, text }),
            () => finish(null)
          )
        })
        input.addEventListener('cancel', () => finish(null))
        document.body.appendChild(input)
        input.click()
      })
    }
  }
}
