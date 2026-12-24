// Mobile UX screenshot + DOM metrics capture script (C3 user test, step 1).
// Usage: node test/e2e/ux-shots.js [--out <dir>]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startE2E, until, sleep, findBrowser, sharedBrowser, closeBrowser } from './harness.js'

const VIEWPORT = { width: 390, height: 844 }
const TIMEOUT_MS = 120_000
const PEER_DEV = 'pc/dev'
const HASH_DEV = '#/peer/' + encodeURIComponent(PEER_DEV)

function parseArgs(argv) {
  let outDir = path.join(os.tmpdir(), 'mesh-ux-shots')
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--out' && argv[i + 1]) { outDir = path.resolve(argv[++i]) }
    else if (a.startsWith('--out=')) { outDir = path.resolve(a.slice('--out='.length)) }
  }
  return { outDir }
}

function mustOk(res, label) {
  if (res.status !== 200) throw new Error(`${label}: status ${res.status} ${JSON.stringify(res.body)}`)
  return res.body
}

async function seedData(x) {
  const dev = await x.session('dev')
  const build = await x.session('build')
  const docsZh = await x.session('docs-zh')

  // 3 exchanges phone <-> pc/dev (one 600+ char reply with code block + list, one zh-TW reply)
  const exchanges = [
    {
      phone: 'Can you review the mobile chat retry backoff and touch layout before we cut the release?',
      reply: [
        'I audited the reconnect loop and mobile thread layout across narrow viewports. Here is the backoff helper we should standardize on:',
        '',
        '```js',
        'export function nextRetryDelay(attempt, baseMs = 500, capMs = 15000) {',
        '  const exp = Math.min(capMs, baseMs * (2 ** Math.min(attempt, 6)))',
        '  const jitter = Math.floor(Math.random() * Math.min(400, exp * 0.2))',
        '  return exp + jitter',
        '}',
        '```',
        '',
        'Key items checked for the phone UI:',
        '- Composer textarea stays at 16px so iOS Safari does not auto-zoom on focus.',
        '- Long code blocks scroll horizontally inside `.md-pre` without pushing the viewport wider.',
        '- Unread badges clear after the thread poll settles and remain consistent on reconnect.',
        '- Task dock collapses cleanly under the composer and highlights blocked items in red.',
      ].join('\n'),
    },
    {
      phone: 'Thanks! Can you also send a Traditional Chinese checklist for the Singapore team before tonight?',
      reply: [
        '沒問題，以下是今晚發布前給團隊確認的行動版檢查清單：',
        '- 確認手機端開啟對話串時，長篇程式碼區塊與表格不會造成整個畫面左右溢位。',
        '- 確認阻塞中（blocking）的詢問卡片會顯示建議選項與理由，點擊後能正確歸入已回覆分組。',
        '- 確認離線重連後草稿與待送訊息不會重複發送，且工具列按鈕高度適合單手拇指操作。',
        '如果有任何顯示異常，請直接截圖並附上頁面名稱回報。',
      ].join('\n'),
    },
    {
      phone: 'Looks solid. I will check the open asks, reports, and task dock next.',
      reply: 'Sounds good. I posted the rollout ask and updated the four task items in the dock so you can review everything from the phone.',
    },
  ]

  for (const ex of exchanges) {
    const sent = mustOk(
      await x.phone.post('/v1/send', { to: PEER_DEV, text: ex.phone, from_session: 'mobile' }),
      'phone send',
    )
    await dev.ok('mesh_read', { msg_id: sent.msg_id })
    await dev.ok('mesh_reply', { msg_id: sent.msg_id, text: ex.reply })
  }

  // Asks: dev blocking (3 options + recommended + why), build non-blocking (2 options),
  // docs-zh free-text (~300 chars zh-TW), plus 1 answered ask for the "Answered" group.
  await dev.ok('ask_post', {
    question: 'Which rollout strategy should we use for the mobile chat UX update?',
    options: ['Canary 10% first', 'Full rollout tonight', 'Hold until Monday'],
    recommended: 0,
    why: 'Canary rollout catches mobile Safari layout and touch regressions before every device upgrades.',
    about: 'mobile rollout',
    dedupe_key: 'ux-dev-rollout',
    blocking: true,
  })

  await build.ok('ask_post', {
    question: 'Keep source maps enabled in the staging bundle for remote debugging?',
    options: ['Keep source maps', 'Strip source maps'],
    about: 'staging bundle',
    dedupe_key: 'ux-build-sourcemaps',
    blocking: false,
  })

  const zhQuestion =
    '目前正在整理行動版操作手冊的繁體中文翻譯與版面範例，想先向你確認幾個用詞與段落結構的方向：第一，介面中的「Inbox」、「Asks」與「Reports」在繁體中文說明文件裡，建議統一翻譯成「收件匣」、「待辦詢問」與「進度報告」，還是保留英文原文並加上簡短括號註解比較符合日常在手機上閱讀的習慣？第二，關於單手操作、回覆選項與長按選單的步驟說明，你希望保留完整截圖對照表，還是改用精簡條列式摘要以減少手機小螢幕上的捲動長度？第三，是否需要特別補充在深色模式、推送通知與離線快取狀態下的注意事項，方便使用者在通勤網路不穩時快速排查問題？請直接回覆你的偏好與補充建議，我會依照你的方向定稿並同步更新所有索引頁與範例。'
  await docsZh.ok('ask_post', {
    question: zhQuestion,
    about: 'zh-TW 操作手冊用語',
    dedupe_key: 'ux-docs-zh-terminology',
    blocking: false,
  })

  const toAnswer = await build.ok('ask_post', {
    question: 'Include dark-mode contrast checks in the automated UX review pass?',
    options: ['Include dark mode', 'Light mode only'],
    about: 'ux audit scope',
    dedupe_key: 'ux-build-answered',
    blocking: false,
  })
  mustOk(
    await x.phone.post('/v1/chat/asks/answer', { ask_id: toAnswer.ask_id, option: 0 }),
    'answer ask',
  )

  // Reports: build posts 2 reports (one short, one long markdown with headings + table)
  await build.ok('report_post', {
    title: 'Build #412 quick check',
    body: '# Build #412\n\nAll 148 unit checks passed in 6.2 s. Gzipped bundle size is unchanged at 42.8 KB.',
    kind: 'final',
  })

  const longReportBody = [
    '# Mobile UX Readiness Report (RC-3)',
    '',
    'This report summarizes automated checks, asset budgets, and touch ergonomics observed on a 390x844 mobile viewport before the C3 user test.',
    '',
    '## Screen & Asset Budget',
    '',
    '| Screen | Primary Action | Interactive Controls | Target Budget | Status |',
    '| --- | --- | ---: | ---: | :---: |',
    '| Home | Open session / Inbox | 12 | <= 15 | OK |',
    '| Thread | Read & reply | 9 | <= 12 | OK |',
    '| Asks | Pick option / type answer | 14 | <= 16 | Warn |',
    '| Reports | Scan & read markdown | 8 | <= 12 | OK |',
    '| New Session | Pick machine & folder | 5 | <= 10 | OK |',
    '| Search | Filter sessions & msgs | 4 | <= 8 | OK |',
    '',
    '## Key Findings to Verify Visually',
    '',
    '1. Header action cluster density when multiple icons are visible at 390 px width.',
    '2. Touch target heights on secondary chips, disclosure toggles, and metadata buttons.',
    '3. Horizontal scrolling ergonomics for markdown tables and wide fenced code snippets.',
    '4. Readability of muted timestamps, badges, and Traditional Chinese line wrapping.',
    '',
    '## Sample Telemetry Payload',
    '',
    '```json',
    '{',
    '  "viewport": { "width": 390, "height": 844, "dpr": 2 },',
    '  "bundle_kb_gzip": 42.8,',
    '  "first_paint_ms": 210,',
    '  "p95_poll_ms": 38',
    '}',
    '```',
    '',
    '## Next Steps',
    '',
    'Feed the captured viewport and full-page screenshots along with `metrics.json` into the multimodal usability review pass, then prioritize any targets below 44 px or controls packed tighter than 8 px.',
  ].join('\n')

  const longReport = await build.ok('report_post', {
    title: 'Mobile UX Readiness Report (RC-3)',
    body: longReportBody,
    kind: 'morning',
  })

  // Tasks: dev sets 4 task items (doing / done / blocked / todo)
  await dev.ok('task_set', {
    base_revision: 0,
    scope: 'C3 mobile UX capture',
    items: [
      { id: 't-doing', title: 'Audit touch target sizes on phone screens', status: 'doing' },
      { id: 't-done', title: 'Verify push notification badge counts', status: 'done' },
      { id: 't-blocked', title: 'Wait for rollout strategy decision', status: 'blocked' },
      { id: 't-todo', title: 'Review markdown table wrapping on narrow screens', status: 'todo' },
    ],
  })

  return { longReportId: longReport.report_id }
}

async function collectDomMetrics(page) {
  return page.evaluate(() => {
    const round1 = n => Math.round(n * 10) / 10
    const round3 = n => Math.round(n * 1000) / 1000
    const clean = (s, max = 40) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
    const vw = window.innerWidth
    const vh = window.innerHeight

    function selOf(el) {
      let s = el.tagName.toLowerCase()
      if (el.id) s += '#' + el.id
      const cls = el.classList && el.classList.length ? el.classList[0] : ''
      if (cls) s += '.' + cls
      const dataAttrs = []
      for (const a of el.attributes) {
        if (a.name.startsWith('data-')) dataAttrs.push(a.name)
      }
      dataAttrs.sort()
      for (const n of dataAttrs) s += `[${n}]`
      return s
    }

    function isVisible(el) {
      if (!el || el.nodeType !== 1) return false
      if (el.closest('[hidden]')) return false
      const st = getComputedStyle(el)
      if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return false
      if (parseFloat(st.opacity) === 0) return false
      const r = el.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) return false
      if (el.offsetParent === null && st.position !== 'fixed' && st.position !== 'sticky' && el.tagName !== 'BODY' && el.tagName !== 'HTML') {
        return false
      }
      return true
    }

    function labelOf(el) {
      return clean(
        el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || '',
        40,
      )
    }

    // 1. small_targets + interactive list for tap_spacing
    const INTERACTIVE_SEL = 'a[href], button, input, textarea, select, [role="button"], [onclick], [data-askopt], [tabindex]:not([tabindex="-1"])'
    const interactive = []
    const small_targets = []
    for (const el of document.querySelectorAll(INTERACTIVE_SEL)) {
      if (!isVisible(el)) continue
      const r = el.getBoundingClientRect()
      const sel = selOf(el)
      interactive.push({ el, sel, r })
      if (r.width < 44 - 0.01 || r.height < 44 - 0.01) {
        small_targets.push({
          sel,
          text: labelOf(el),
          w: round1(r.width),
          h: round1(r.height),
          x: round1(r.left),
          y: round1(r.top),
        })
      }
    }

    // 2. small_text (own non-space text-node child, computed font-size < 12px)
    const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'])
    const allSmallText = []
    for (const el of document.querySelectorAll('body *')) {
      if (SKIP_TAGS.has(el.tagName)) continue
      if (!isVisible(el)) continue
      let own = ''
      for (const n of el.childNodes) {
        if (n.nodeType === 3 && /\S/.test(n.nodeValue)) own += ' ' + n.nodeValue
      }
      own = clean(own, 40)
      if (!own) continue
      const px = parseFloat(getComputedStyle(el).fontSize)
      if (Number.isFinite(px) && px < 12 - 0.01) {
        allSmallText.push({ sel: selOf(el), text: own, px: round1(px) })
      }
    }
    const small_text = { total: allSmallText.length, items: allSmallText.slice(0, 30) }

    // 3. overflow_x
    const docOverflow = document.documentElement.scrollWidth > vw
    const overflowEls = []
    for (const el of document.querySelectorAll('body *')) {
      if (SKIP_TAGS.has(el.tagName)) continue
      if (!isVisible(el)) continue
      const r = el.getBoundingClientRect()
      const st = getComputedStyle(el)
      const pastRight = r.right > vw + 1
      const scrollOver = el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1 && st.overflowX !== 'auto' && st.overflowX !== 'scroll'
      if (pastRight || scrollOver) {
        overflowEls.push({
          sel: selOf(el),
          text: labelOf(el),
          right: round1(r.right),
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          overflowX: st.overflowX,
        })
      }
    }
    const overflow_x = {
      doc: docOverflow,
      doc_scroll_width: document.documentElement.scrollWidth,
      inner_width: vw,
      total: overflowEls.length,
      elements: overflowEls.slice(0, 20),
    }

    // 4. fixed_cover (position: fixed / sticky elements and viewport height share covered)
    const fixedEls = []
    const intervals = []
    for (const el of document.querySelectorAll('body *')) {
      if (SKIP_TAGS.has(el.tagName)) continue
      if (!isVisible(el)) continue
      const st = getComputedStyle(el)
      if (st.position !== 'fixed' && st.position !== 'sticky') continue
      const r = el.getBoundingClientRect()
      if (r.right <= 0 || r.left >= vw) continue
      const top = Math.max(0, r.top)
      const bottom = Math.min(vh, r.bottom)
      if (bottom <= top) continue
      intervals.push([top, bottom])
      fixedEls.push({
        sel: selOf(el),
        position: st.position,
        h: round1(r.height),
        y: round1(r.top),
        share: round3((bottom - top) / vh),
      })
    }
    intervals.sort((a, b) => a[0] - b[0])
    let covered = 0
    let curStart = -1
    let curEnd = -1
    for (const [s, e] of intervals) {
      if (s > curEnd) {
        if (curEnd > curStart) covered += curEnd - curStart
        curStart = s
        curEnd = e
      } else if (e > curEnd) {
        curEnd = e
      }
    }
    if (curEnd > curStart) covered += curEnd - curStart
    const fixed_cover = {
      total_share: vh > 0 ? round3(covered / vh) : 0,
      elements: fixedEls,
    }

    // 5. tap_spacing (pairs of interactive elements < 8px apart, max 20)
    const allClosePairs = []
    for (let i = 0; i < interactive.length; i++) {
      const a = interactive[i]
      for (let j = i + 1; j < interactive.length; j++) {
        const b = interactive[j]
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue
        const dx = Math.max(0, a.r.left - b.r.right, b.r.left - a.r.right)
        const dy = Math.max(0, a.r.top - b.r.bottom, b.r.top - a.r.bottom)
        const gap = Math.hypot(dx, dy)
        if (gap < 8 - 0.01) {
          allClosePairs.push({
            a: a.sel,
            b: b.sel,
            gap: round1(gap),
            dx: round1(dx),
            dy: round1(dy),
          })
        }
      }
    }
    const tap_spacing = {
      total: allClosePairs.length,
      pairs: allClosePairs.slice(0, 20),
    }

    // 6. input_font (font-size of every visible input / textarea)
    const input_font = []
    for (const el of document.querySelectorAll('input, textarea')) {
      if (!isVisible(el)) continue
      const px = parseFloat(getComputedStyle(el).fontSize)
      input_font.push({
        sel: selOf(el),
        type: el.tagName === 'TEXTAREA' ? 'textarea' : (el.type || 'text'),
        px: round1(px),
        zooms_ios: px < 16 - 0.01,
      })
    }

    return {
      small_targets,
      small_text,
      overflow_x,
      fixed_cover,
      tap_spacing,
      input_font,
    }
  })
}

async function settle(page) {
  await page.waitForLoadState('networkidle', { timeout: 2000 }).catch(() => {})
  await sleep(300)
}

async function main() {
  if (!findBrowser()) {
    console.error('ux-shots: no browser')
    process.exit(2)
  }

  const { outDir } = parseArgs(process.argv.slice(2))
  fs.mkdirSync(outDir, { recursive: true })

  const timer = setTimeout(() => {
    console.error('ux-shots: timeout')
    process.exit(3)
  }, TIMEOUT_MS)
  timer.unref()

  let x = null
  let mobileContext = null
  try {
    x = await startE2E({ phoneSession: 'mobile' })
    const { longReportId } = await seedData(x)

    // Probe origin via x.openPage(), then create mobile touch context with DPR 2
    const probe = await x.openPage({ viewport: VIEWPORT, serviceWorkers: 'block' })
    const origin = new URL(probe.url()).origin
    await probe.context_.close().catch(() => {})

    const browser = await sharedBrowser()
    mobileContext = await browser.newContext({
      viewport: VIEWPORT,
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 2,
      serviceWorkers: 'block',
      acceptDownloads: false,
    })
    // Share the seeded phone/mobile credentials so the browser sees the seeded threads without a 409 conflict
    await mobileContext.addInitScript(creds => {
      if (!localStorage.getItem('agentMeshChat.v1')) {
        localStorage.setItem('agentMeshChat.v1', JSON.stringify(creds))
      }
    }, {
      session_id: x.phone.headers['x-mesh-session-id'],
      token: x.phone.headers['x-mesh-token'],
    })

    const page = await mobileContext.newPage()
    page.setDefaultTimeout(10_000)
    page.errors = []
    page.on('pageerror', e => page.errors.push(String(e.stack || e)))

    const screens = []
    const skipped = []

    async function capture(name, hash, action) {
      const errStart = page.errors.length
      if (action) await action()
      await settle(page)

      const png = `${name}.png`
      const pngFull = `${name}-full.png`
      await page.screenshot({ path: path.join(outDir, png), fullPage: false })
      await page.screenshot({ path: path.join(outDir, pngFull), fullPage: true })

      const metrics = await collectDomMetrics(page)
      const page_errors = page.errors.slice(errStart)
      const entry = {
        name,
        hash: new URL(page.url()).hash || hash,
        png,
        png_full: pngFull,
        ...metrics,
        page_errors,
      }
      screens.push(entry)
      const overflow = Boolean(metrics.overflow_x.doc || metrics.overflow_x.total > 0)
      console.log(
        `${name} small_targets=${metrics.small_targets.length} small_text=${metrics.small_text.total} overflow=${overflow} errors=${page_errors.length}`,
      )
    }

    // 1. home
    await capture('home', '#/', async () => {
      await page.goto(`${origin}/chat#/`)
      await page.waitForSelector('[data-peer="pc/dev"]', { state: 'visible' })
      await page.waitForSelector('[data-peer="pc/build"]', { state: 'visible' })
      await page.waitForSelector('[data-peer="pc/docs-zh"]', { state: 'visible' })
    })

    // 2. thread-dev
    await capture('thread-dev', HASH_DEV, async () => {
      await page.goto(`${origin}/chat${HASH_DEV}`)
      await page.waitForSelector('#input', { state: 'visible' })
      await until(
        async () => (await page.$$('.bubble')).length >= 6,
        '6 chat bubbles in pc/dev thread',
        10_000,
        100,
      )
      await page.waitForSelector('#dock', { state: 'visible' })
    })

    // 3. thread-dev-typing
    await capture('thread-dev-typing', HASH_DEV, async () => {
      await page.click('#input')
      await page.keyboard.type('Checking the mobile typing experience 12')
    })

    // 4. asks
    await capture('asks', '#/asks', async () => {
      await page.goto(`${origin}/chat#/asks`)
      await until(
        async () => (await page.$$('[data-askcard]')).length >= 3,
        '3 open ask cards on #/asks',
        10_000,
        100,
      )
      await page.waitForSelector('[data-askans]', { state: 'visible' })
    })

    // 5. asks-answered-open
    await capture('asks-answered-open', '#/asks', async () => {
      await page.click('[data-askans]')
      await page.waitForSelector('.askans', { state: 'visible' })
    })

    // 6. reports
    await capture('reports', '#/reports', async () => {
      await page.goto(`${origin}/chat#/reports`)
      await until(
        async () => (await page.$$('.repc')).length >= 2,
        '2 report cards on #/reports',
        10_000,
        100,
      )
    })

    // 7. report-long
    await capture('report-long', `#/reports/${longReportId}`, async () => {
      await page.click(`[data-repopen="${longReportId}"]`)
      await page.waitForSelector('.repbody .md-tbl', { state: 'visible' })
    })

    // 8. new-session
    await capture('new-session', '#/new', async () => {
      await page.goto(`${origin}/chat#/new`)
      await until(
        async () => (await page.textContent('#title'))?.includes('New session'),
        'New session heading',
        8000,
        100,
      )
    })

    // 9. search
    await capture('search', '#/search', async () => {
      await page.goto(`${origin}/chat#/search`)
      await page.waitForSelector('#searchq', { state: 'visible' })
    })

    // 10. older
    await capture('older', '#/older', async () => {
      await page.goto(`${origin}/chat#/older`)
      await page.waitForSelector('#filter', { state: 'visible' })
      await until(
        async () => (await page.textContent('#title'))?.includes('Older sessions'),
        'Older sessions heading',
        8000,
        100,
      )
    })

    // 11. menu-open (only if the page has a main menu / navigation drawer)
    await page.goto(`${origin}/chat#/`)
    await page.waitForSelector('[data-peer="pc/dev"]', { state: 'visible' })
    const menuSel = await page.evaluate(() => {
      const candidates = ['[data-menu]', '#menu', '#drawer', '[aria-label*="menu" i]', '[aria-haspopup="menu"]']
      for (const s of candidates) {
        const el = document.querySelector(s)
        if (el && !el.closest('[hidden]') && getComputedStyle(el).display !== 'none') return s
      }
      return null
    })
    if (menuSel) {
      await capture('menu-open', '#/', async () => {
        await page.click(menuSel)
      })
    } else {
      const note = 'no main menu / drawer on page'
      skipped.push({ name: 'menu-open', reason: note })
      console.log(`menu-open skipped (${note})`)
    }

    const report = {
      viewport: {
        width: VIEWPORT.width,
        height: VIEWPORT.height,
        deviceScaleFactor: 2,
        hasTouch: true,
        isMobile: true,
      },
      screens,
      skipped,
    }
    fs.writeFileSync(path.join(outDir, 'metrics.json'), JSON.stringify(report, null, 2) + '\n')
  } finally {
    clearTimeout(timer)
    if (mobileContext) await mobileContext.close().catch(() => {})
    if (x) await x.stop().catch(() => {})
    await closeBrowser()
  }
}

await main()
