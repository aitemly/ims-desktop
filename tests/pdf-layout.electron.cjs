// Isolated visual and printing checks: pnpm test:pdf
const assert = require('node:assert/strict')
const { mkdtempSync } = require('node:fs')
const { mkdtemp, writeFile } = require('node:fs/promises')
const { join, resolve } = require('node:path')
const { tmpdir } = require('node:os')
const electron = require('electron')
const { app, BrowserWindow } = electron

app.disableHardwareAcceleration()
app.on('window-all-closed', () => {})
const profile = mkdtempSync(join(tmpdir(), 'ims-pdf-profile-'))
for (const key of ['userData', 'sessionData', 'logs', 'crashDumps']) app.setPath(key, profile)
let server

async function main() {
  await app.whenReady()
  const artifacts = await mkdtemp(join(tmpdir(), 'ims-pdf-layout-'))
  globalThis.__imsPdfLayoutTest = electron
  const { createServer } = await import('vite')
  server = await createServer({
    root: resolve(__dirname, '..'), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] }, appType: 'custom',
    ssr: { noExternal: ['electron'] },
    plugins: [{
      name: 'pdf-layout-electron', enforce: 'pre',
      resolveId(id) { return id === 'electron' ? '\0pdf-layout-electron' : null },
      load(id) {
        if (id === '\0pdf-layout-electron') return 'export const { app, ipcMain, net, protocol, BrowserWindow, nativeImage, dialog } = globalThis.__imsPdfLayoutTest;'
      }
    }]
  })
  const { documentHtml } = await server.ssrLoadModule('/src/main/goods-transfer-document.ts')
  const { printDocumentPdf } = (Object.assign({}, await server.ssrLoadModule('/src/main/goods-transfer.ts'), await server.ssrLoadModule('/tests/helpers/in-process-local.ts')))
  const canvasWindow = new BrowserWindow({ show: false, webPreferences: { sandbox: true } })
  await canvasWindow.loadURL('about:blank')
  const images = await canvasWindow.webContents.executeJavaScript(`(() => {
    function draw(width, height, fabric) {
      const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
      const ctx = canvas.getContext('2d'); ctx.fillStyle = '#f1f5f9'; ctx.fillRect(0, 0, width, height);
      if (fabric) {
        for (let x = 0; x < width; x += 24) { ctx.fillStyle = x % 48 ? '#75899f' : '#dce3ea'; ctx.fillRect(x, 0, 24, height); }
        for (let y = 0; y < height; y += 24) { ctx.fillStyle = 'rgba(51,65,85,.22)'; ctx.fillRect(0, y, width, 10); }
      } else {
        ctx.strokeStyle = '#475569'; ctx.lineWidth = width / 35;
        ctx.beginPath(); ctx.ellipse(width / 2, height * .32, width * .16, height * .2, 0, 0, Math.PI * 2); ctx.stroke();
        ctx.fillStyle = '#879ab0'; ctx.fillRect(width * .2, height * .35, width * .6, height * .5);
        ctx.fillStyle = '#64748b'; ctx.fillRect(width * .2, height * .35, width * .6, height * .06);
      }
      return canvas.toDataURL('image/png');
    }
    return { wide: draw(480, 280, false), portrait: draw(240, 480, false), color: draw(320, 320, true) };
  })()`)
  canvasWindow.destroy()
  const fields = ['articleNumber', 'name', 'imageUrl', 'code', 'colorName', 'colorHex', 'colorImageUrl', 'colorStock', 'colorUnitPrice', 'colorWeight', 'updatedAt']
  const fixtures = [
    { name: 'mixed-images', document: { title: '颜色明细', format: 'pdf', fields,
      rows: Array.from({ length: 6 }, (_, index) => [
        `PDF-${index + 1}`, index === 1 ? '通勤手提包 / 加长肩带款，展示纵向图片和较长货品名称的换行效果' : '日常通勤手提包',
        index === 2 || index === 4 ? '' : index % 2 ? images.portrait : images.wide,
        `BAG-${index + 1}-BLUE`, '雾蓝格纹', ['#75899F', '#FFFFFF', '#000000', '#ff0000', '#00a86b', '#FBBF24'][index], index === 3 || index === 4 ? '' : images.color,
        120 + index, 29.9, .125, '2026-10-20T06:08:09.000Z'
      ]), cardTitles: Array.from({ length: 6 }, (_, index) => `PDF-${index + 1} · BAG-${index + 1}-BLUE · 雾蓝格纹`) } },
    { name: 'goods-packaging', document: { title: '货品包装属性', format: 'pdf',
      fields: ['articleNumber', 'cartonSize', 'volume', 'capacity', 'cartonCount', 'weight'],
      rows: [['PACKAGING-PDF', '75*44*74', 0.2442, 12, 3, 15.24]] } },
    { name: 'images-only', document: { title: '图片资料', format: 'pdf', fields: ['colorImageUrl', 'imageUrl'],
      rows: [[images.color, images.wide], ['', images.portrait], [images.color, ''], ['', '']],
      cardTitles: ['主图和颜色图', '仅主图（纵向）', '仅颜色图', '缺图的紧凑提示'] } },
    { name: 'text-only', document: { title: '货品资料', format: 'pdf', fields: ['articleNumber', 'name', 'stock', 'unitPrice', 'createdAt'],
      rows: Array.from({ length: 12 }, (_, index) => [`TEXT-${index + 1}`, '无图片的紧凑货品资料', 20, 19.99, '2026-10-20T06:08:09.000Z']) } },
    { name: 'custom-no-watermark', document: { title: '货品资料', format: 'pdf', fields: ['articleNumber', 'name'],
      pdfOptions: { companyName: '遠成箱包 · 产品目录', watermarkEnabled: false, watermarkText: '内部资料' },
      exportedAt: '2026/10/21 10:20:30', rows: Array.from({ length: 24 }, (_, index) => [`CUSTOM-${index + 1}`, '企业产品目录']) } }
  ]
  const reports = []
  for (const fixture of fixtures) {
    let geometry
    app.once('browser-window-created', (_event, window) => {
      window.setContentSize(704, 1100)
      const print = window.webContents.printToPDF.bind(window.webContents)
      window.webContents.printToPDF = async (options) => {
        geometry = await window.webContents.executeJavaScript(`(() => ({
          company: document.querySelector('.pdf-header').textContent,
          watermark: document.querySelector('.pdf-watermark span')?.textContent ?? null,
          footer: document.querySelector('.pdf-footer').textContent,
          bodyText: document.body.textContent,
          watermarkPosition: document.querySelector('.pdf-watermark') ? getComputedStyle(document.querySelector('.pdf-watermark')).position : null,
          cards: [...document.querySelectorAll('.pdf-card')].map(card => ({
            title: card.querySelector('h2').textContent,
            width: card.getBoundingClientRect().width,
            height: card.getBoundingClientRect().height,
            overflow: card.scrollWidth > card.clientWidth,
            detailImages: card.querySelectorAll('.card-details img').length,
            swatches: [...card.querySelectorAll('.card-color-chip')].map(chip => ({ hex: chip.parentElement.textContent,
              color: getComputedStyle(chip).backgroundColor, width: chip.getBoundingClientRect().width, height: chip.getBoundingClientRect().height })),
            images: [...card.querySelectorAll('img')].map(image => ({ loaded: image.complete && image.naturalWidth > 0,
              fit: getComputedStyle(image).objectFit, width: image.getBoundingClientRect().width, height: image.getBoundingClientRect().height }))
          }))
        }))()`)
        assert.equal(options.displayHeaderFooter, true)
        assert.ok(options.headerTemplate.includes(fixture.document.pdfOptions?.companyName ?? '遠成箱包'))
        assert.match(options.footerTemplate, /class="pageNumber"/)
        assert.match(options.footerTemplate, /class="totalPages"/)
        assert.match(options.footerTemplate, /导出时间：/)
        const capture = await window.webContents.capturePage()
        await writeFile(join(artifacts, `${fixture.name}-preview.png`), capture.toPNG())
        return print(options)
      }
    })
    const html = documentHtml(fixture.document)
    const pdf = await printDocumentPdf(html)
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-')
    assert.equal(geometry.cards.length, fixture.document.rows.length)
    assert.ok(geometry.company.includes(fixture.document.pdfOptions?.companyName ?? '遠成箱包'))
    assert.match(geometry.footer, /导出时间：\d{4}\/\d{2}\/\d{2}/)
    if (fixture.name === 'mixed-images') {
      assert.match(geometry.bodyText, /0\.125/)
      assert.doesNotMatch(geometry.bodyText, /15\.2400|0\.1250/)
    }
    if (fixture.name === 'goods-packaging') {
      assert.match(geometry.bodyText, /货品单箱体积（m³）0\.2442/)
      assert.match(geometry.bodyText, /货品容量（个\/箱）12/)
      assert.match(geometry.bodyText, /所需箱数（箱）3/)
      assert.match(geometry.bodyText, /货品重量（g）15\.24/)
    }
    assert.equal(geometry.watermark, fixture.document.pdfOptions?.watermarkEnabled === false ? null : '遠成箱包')
    if (geometry.watermark) assert.equal(geometry.watermarkPosition, 'fixed')
    for (const card of geometry.cards) {
      assert.equal(card.overflow, false, card.title)
      assert.equal(card.detailImages, 0, card.title)
      assert.equal(card.swatches.length, fixture.document.fields.includes('colorHex') ? 1 : 0, card.title)
      for (const swatch of card.swatches) {
        const rgb = [1, 3, 5].map(start => parseInt(swatch.hex.slice(start, start + 2), 16))
        assert.equal(swatch.color, `rgb(${rgb.join(', ')})`, swatch.hex)
        assert.ok(swatch.width > 0 && swatch.height > 0, swatch.hex)
      }
      assert.ok(card.height < 1000, card.title)
      for (const image of card.images) {
        assert.equal(image.loaded, true, card.title)
        assert.equal(image.fit, 'contain', card.title)
        assert.ok(image.width > 0 && image.height > 0, card.title)
      }
    }
    await writeFile(join(artifacts, `${fixture.name}.pdf`), pdf)
    reports.push({ name: fixture.name, ...geometry })
    console.log(`PASS ${fixture.name}: ${geometry.cards.length} cards`)
  }
  await writeFile(join(artifacts, 'layout.json'), JSON.stringify(reports, null, 2))
  console.log(`PDF layout artifacts: ${artifacts}`)
}

main().then(async () => {
  await server?.close()
  app.exit(0)
}).catch(async (error) => {
  console.error(error)
  for (const window of BrowserWindow.getAllWindows()) window.destroy()
  await server?.close()
  app.exit(1)
})
