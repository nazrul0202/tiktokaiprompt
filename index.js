import 'dotenv/config'
import express from 'express'
import cors from 'cors'
import * as cheerio from 'cheerio'

const PORT = process.env.PORT ? Number(process.env.PORT) : 8787
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY

const app = express()
app.use(cors())
app.use(express.json({ limit: '15mb' }))

function assertString(value, name) {
  if (value == null) return null
  if (typeof value !== 'string') throw new Error(`${name} must be a string`)
  return value
}

function extractFirstUrl(text) {
  if (!text) return null
  const match = String(text).match(/https?:\/\/[^\s)]+/i)
  return match ? match[0] : null
}

function sanitizeUrl(url) {
  try {
    const u = new URL(url)
    u.hash = ''
    return u.toString()
  } catch {
    return url
  }
}

function titleFromSlug(url) {
  try {
    const u = new URL(url)
    const parts = u.pathname.split('/').filter(Boolean)
    const isMostlyDigits = (s) => /^\d{6,}$/.test(s)
    const skip = new Set(['pdp', 'product', 'products'])
    let candidate = parts[parts.length - 1] || ''
    if (skip.has(candidate.toLowerCase()) || isMostlyDigits(candidate)) {
      for (let i = parts.length - 2; i >= 0; i--) {
        const p = parts[i]
        if (!p) continue
        if (skip.has(p.toLowerCase())) continue
        if (isMostlyDigits(p)) continue
        candidate = p
        break
      }
    }

    const cleaned = decodeURIComponent(candidate)
      .replace(/\.html?$/i, '')
      .replace(/[-_]+/g, ' ')
      .trim()
    return cleaned || null
  } catch {
    return null
  }
}

async function fetchWithTimeout(url, { timeoutMs = 8000, headers = {} } = {}) {
  const controller = new AbortController()
  const t = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { signal: controller.signal, headers })
  } finally {
    clearTimeout(t)
  }
}

async function unfurlUrl(url) {
  const cleanUrl = sanitizeUrl(url)
  const headers = {
    'user-agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'en-US,en;q=0.9,ms;q=0.8',
  }

  try {
    const res = await fetchWithTimeout(cleanUrl, { timeoutMs: 9000, headers })
    const ct = res.headers.get('content-type') || ''
    if (!res.ok) return { url: cleanUrl, ok: false, reason: `http_${res.status}` }
    if (!ct.includes('text/html')) return { url: cleanUrl, ok: false, reason: `non_html_${ct}` }

    const html = await res.text()
    if (/\\bSecurity Check\\b/i.test(html) || /captcha/i.test(html)) {
      return { url: cleanUrl, ok: false, reason: 'security_check' }
    }
    const $ = cheerio.load(html)

    const pick = (...sels) => {
      for (const sel of sels) {
        const v = $(sel).attr('content') || $(sel).attr('value')
        if (v && String(v).trim()) return String(v).trim()
      }
      return null
    }

    const title =
      pick('meta[property="og:title"]', 'meta[name="twitter:title"]') ||
      $('title').first().text().trim() ||
      titleFromSlug(cleanUrl)

    const description =
      pick('meta[property="og:description"]', 'meta[name="twitter:description"]', 'meta[name="description"]') || null

    const image = pick('meta[property="og:image"]', 'meta[name="twitter:image"]')

    return { url: cleanUrl, ok: true, title: title || null, description, image }
  } catch (e) {
    return { url: cleanUrl, ok: false, reason: e?.name === 'AbortError' ? 'timeout' : 'fetch_error' }
  }
}

async function enrichProductText(productText) {
  const url = extractFirstUrl(productText)
  if (!url) return { enrichedText: productText, urlInfo: null }

  const urlInfo = await unfurlUrl(url)
  const fallbackTitle = titleFromSlug(url)
  const bestTitle = urlInfo.ok ? (urlInfo.title || fallbackTitle) : fallbackTitle

  const enrichedParts = [
    'PRODUCT INPUT:',
    productText?.trim() ? productText.trim() : '(empty)',
    '',
    'URL METADATA (best-effort):',
    `- url: ${urlInfo.url || url}`,
    `- title: ${bestTitle || '(unknown)'}`,
    `- description: ${urlInfo.ok ? (urlInfo.description || '(none)') : '(unavailable - blocked by site security check)'}`,
    `- image: ${urlInfo.ok ? (urlInfo.image || '(none)') : '(unavailable - blocked by site security check)'}`,
    `- fetch_status: ${urlInfo.ok ? 'ok' : urlInfo.reason || 'blocked'}`,
    '',
    'IMPORTANT:',
    `- If metadata is blocked, treat the URL slug title as the product name: ${bestTitle || '(unknown)'}`
  ]

  return { enrichedText: enrichedParts.join('\n'), urlInfo }
}

function buildInputBundle({ productTextRaw, sellerDescriptionRaw }) {
  const parts = []
  if (productTextRaw?.trim()) parts.push(`PRODUCT LINK / NOTES:\n${productTextRaw.trim()}`)
  if (sellerDescriptionRaw?.trim()) parts.push(`SELLER DESCRIPTION (PRIORITY SOURCE OF TRUTH):\n${sellerDescriptionRaw.trim()}`)
  return parts.join('\n\n').trim()
}

function pickProductName({ productNameRaw, productTextRaw, sellerDescriptionRaw }) {
  if (productNameRaw?.trim()) return productNameRaw.trim()
  const fromUrl = titleFromSlug(extractFirstUrl(productTextRaw || '') || '')
  if (fromUrl) return fromUrl
  // Very small fallback: first line of seller description
  const firstLine = String(sellerDescriptionRaw || '').split('\n').map((s) => s.trim()).find(Boolean)
  return firstLine || null
}

function buildSystemPrompt(options = {}) {
  const language = options.language || 'ms-MY'
  const voicePersona = options.voicePersona || 'Real Malaysian TikTok creator, casual but clear, use "saya", no Indonesian accent'
  const noMusic = options.noMusic !== false
  const setting = options.setting || 'Indoor room, natural daylight, clean background'
  const cameraStyle = options.cameraStyle || 'Close-up (face + product), slight handheld feel, slow micro push-in'
  const productLock = options.productLock || 'No design change, product must match reference exactly'

  return `You create Veo 3.1 video prompts for TikTok product promotion.

Output STRICT JSON only (no markdown fences, no extra keys) with this shape:
{
  "part1": "string",
  "part2": "string",
  "part3": "string",
  "fullPrompt": "string"
}

Constraints:
- Total video is 24s split into 3 parts: 0–8s, 8–16s, 16–24s.
- Each part must be written as a Veo prompt segment that includes: GLOBAL MASTER, PRODUCT LOCK, SCENE, CAMERA, MOVEMENT, AUDIO, VOICEOVER.
- VOICEOVER must be continuous across parts (no gap). Part 2 should start with "Continue seamless (NO GAP)." and Part 3 should start with "Continue seamless (NO GAP)."
- Voiceover language/locale: ${language}. Style: ${voicePersona}.
- ${noMusic ? 'No background music; voice only.' : 'Background music allowed only if subtle.'}
- Scene: ${setting}
- Camera style: ${cameraStyle}
- Product lock: ${productLock}
- Make it feel like a real Malaysian TikTok creator demo/review. Avoid over-claiming medical results. Keep it natural and conversational.
- If product details are unknown, infer carefully from the image/description and stay generic (e.g., "this item", "this product") rather than hallucinating brand names.
- NEVER use placeholders like [brackets] or "(describe...)" or "(insert...)". Always write concrete, usable details.
- HARD TIMING LIMIT: Each PART voiceover must fit within 8 seconds. Target 18–26 words per part (max 28 words). Keep sentences short.
`
}

function countWords(text) {
  return String(text || '')
    .replace(/[“”"]/g, '')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length
}

function clampVoiceoverWords(voiceover, maxWords) {
  const raw = String(voiceover || '').trim()
  if (!raw) return raw
  const tokens = raw.split(/\s+/).filter(Boolean)
  if (tokens.length <= maxWords) return raw
  const trimmed = tokens.slice(0, maxWords).join(' ')
  return trimmed.replace(/[.,;:!?]+$/g, '') + '…'
}

function clampVoiceoversInPart(partText, maxWords) {
  const s = String(partText || '')
  // Matches: Voiceover:\n"...."
  return s.replace(/(Voiceover:\s*\n")([^"]*)(")/g, (m, p1, vo, p3) => {
    const clamped = clampVoiceoverWords(vo, maxWords)
    return `${p1}${clamped}${p3}`
  })
}

function inferProductFacts(text) {
  const t = String(text || '').toLowerCase()

  const has = (re) => re.test(t)
  const score = (re) => (has(re) ? 1 : 0)

  // Score-based detection to reduce false positives.
  // Priority rule: if multiple categories match, we pick the highest score.
  // (e.g. "screen protector case-friendly" should still be a screen protector.)
  const sProtector =
    3 * score(/\b(tempered\s*glass|screen\s*protector|glass\s*protector|privacy\s*glass|protector)\b/) +
    2 * score(/\banti\s*gores\b|\banti\s*scratch\b|\b9h\b/) +
    2 * score(/\bquick\s*install\b|\balignment\b|\binstall\s*tray\b|\bframe\b/) +
    1 * score(/\bbubble\b|\bdust\b|\boil\b|\bfingerprint\b/)

  const sCase =
    3 * score(/\b(casing|case|cover|bumper|shell)\b/) +
    2 * score(/\bmagsafe\b|\bmagnetic\b|\bring\b|\bstand\b/) +
    2 * score(/\bcamera\b.*\b(protect|lens|bump)\b|\bcamera\s*bump\b/) +
    1 * score(/\bshock\b|\bdrop\b|\banti\s*fall\b|\bmilitary\b/)

  const sLcdReplacement =
    3 * score(/\b(lcd|amoled|oled)\b/) +
    2 * score(/\breplacement\b|\bspare\b|\bmodule\b/) +
    2 * score(/\btouch\s*screen\b|\bdigitizer\b/) +
    1 * score(/\bdead\s*pixel\b|\bline\b|\bflicker\b/)

  // Disambiguation guards
  const guardProtector = has(/\b(tempered\s*glass|screen\s*protector|anti\s*gores|9h|privacy)\b/)
  const guardCase = has(/\b(casing|case|cover)\b/) && !guardProtector

  const scores = [
    { category: 'screen_protector', score: sProtector, guard: guardProtector },
    { category: 'lcd_replacement', score: sLcdReplacement, guard: has(/\b(lcd|amoled|oled)\b/) },
    { category: 'phone_case', score: sCase, guard: guardCase },
  ]

  scores.sort((a, b) => b.score - a.score)
  const best = scores[0]

  if (best.score > 0 && best.category === 'screen_protector') {
    return {
      category: 'screen_protector',
      feel: 'clear, smooth, dan kurang cap jari',
      demo: 'Saya tunjuk step install—guna alignment/quick install tray atau frame, lekat, then gosok bubble sampai kemas. Lepas tu saya test swipe & typing, memang responsif.',
      benefit: 'screen nampak jelas dan lebih selamat dari calar/retak ringan',
      painPoint: 'screen cepat calar, mudah crack, atau protector lama ada bubble',
    }
  }

  if (best.score > 0 && best.category === 'lcd_replacement') {
    return {
      category: 'lcd_replacement',
      feel: 'paparan jelas dan touch responsif',
      demo: 'Saya tunjuk touch response—scroll, taip, dan swipe semua masuk. Screen nampak terang dan colour nampak sekata.',
      benefit: 'screen nampak macam baru dan touch smooth balik',
      painPoint: 'screen crack, touch delay, ada dead pixel atau line',
    }
  }

  if (best.score > 0 && best.category === 'phone_case') {
    return {
      category: 'phone_case',
      feel: 'matte, tak licin, tak mudah tinggal cap jari',
      demo: 'Saya tekan-tekan tepi dia, memang rapat, butang pun senang klik. Bahagian kamera dia ada “camera bump” naik sikit, jadi letak atas meja pun tak bergesel.',
      benefit: 'pegang rasa lebih grip dan kamera lebih terlindung',
      painPoint: 'casing licin, cepat calar, kamera terdedah',
    }
  }

  return {
    category: 'generic',
    feel: 'kemas, ringan, dan senang guna',
    demo: 'Saya tunjuk close-up detail dia, cara guna, dan hasil dekat tangan/permukaan—nampak beza terus.',
    benefit: 'buat daily use jadi lagi senang',
    painPoint: 'nak barang yang function betul-betul pakai harian',
  }
}

function extractManualProductName(text) {
  const s = String(text || '')
  const m = s.match(/PRODUCT NAME \(USE THIS EXACT NAME IN VOICEOVER\):\s*\n([^\n]+)/i)
  return m?.[1]?.trim() || null
}

function buildTemplate({ productText, options }) {
  const voicePersona = options.voicePersona || 'Real Malaysian TikTok creator, casual but clear, use "saya", no Indonesian accent'
  const noMusic = options.noMusic !== false
  const setting = options.setting || 'Indoor room, natural daylight, clean background'
  const cameraStyle = options.cameraStyle || 'Close-up (face + product), slight handheld feel, slow micro push-in'
  const productLock = options.productLock || 'No design change, product must match reference exactly'

  const manualName = extractManualProductName(productText)
  const url = extractFirstUrl(productText)
  const slugTitle = url ? titleFromSlug(url) : null
  const shortText = String(productText || '').replace(/\s+/g, ' ').trim()
  const display = (manualName || slugTitle || shortText).slice(0, 140)

  const productLine = display
    ? `Product: ${display}`
    : 'Product: (infer from image; keep wording generic if unsure)'

  // Important: URL slug can be vague. Always include the full pasted text (incl seller description)
  // so we classify correctly (e.g. screen protector).
  const factsText = [display, shortText].filter(Boolean).join(' | ')
  const facts = inferProductFacts(factsText)

  const introLine =
    facts.category === 'screen_protector'
      ? `Ini ${display || 'screen protector'} jenis quick install.`
      : facts.category === 'phone_case'
        ? `Ini ${display || 'casing phone'} — tengok finishing dia.`
        : facts.category === 'lcd_replacement'
          ? `Ini ${display || 'LCD/touchscreen replacement'} — saya tunjuk response dia.`
          : `Ini ${display || 'produk ni'} — saya tunjuk macam mana dia guna.`

  const global = `🔒 GLOBAL MASTER:
- Voice: ${voicePersona}
- Delivery: continuous speaking, natural rhythm, no long pauses, no Indonesian accent
- ${noMusic ? 'No background music, voice only' : 'Optional subtle background music'}
- Duration: 24 seconds total, split 8s + 8s + 8s (seamless)
- ${productLine}`

  const lock = `🔒 PRODUCT LOCK:
- ${productLock}`

  const scene = `🏠 SCENE:
- ${setting}`

  const camera = `📷 CAMERA:
- ${cameraStyle}`

  const part1Raw = `${global}

PART 1 (0–8s)
${lock}
${scene}
${camera}
Movement:
- Holding product naturally, quick show to camera, small head movement
Audio:
- Voice only, clean and clear
Voiceover:
"Okay saya nak share ${display || 'produk ni'} — tengok ni. ${introLine} Saya pasang cepat, terus kemas. ${facts.benefit}."`

  const part2Raw = `Continue seamless (NO GAP).

PART 2 (8–16s)
${lock}
${scene}
${camera}
Movement:
- Demonstrate close-up texture/detail, show before/after angle (no fake claims)
Audio:
- Voice only, clean and clear
Voiceover:
"Yang saya suka, rasa ${facts.feel}. Demo kejap—${facts.demo} Senang."`

  const part3Raw = `Continue seamless (NO GAP).

PART 3 (16–24s)
${lock}
${scene}
${camera}
Movement:
- Final hero shot of product + quick CTA gesture to screen
Audio:
- Voice only, clean and clear
Voiceover:
"Kalau korang selalu ${facts.painPoint}, try ni. Link TikTok Shop kat sini—klik, tengok review, terus checkout."`

  const MAX_WORDS = 28
  const part1 = clampVoiceoversInPart(part1Raw, MAX_WORDS)
  const part2 = clampVoiceoversInPart(part2Raw, MAX_WORDS)
  const part3 = clampVoiceoversInPart(part3Raw, MAX_WORDS)
  const fullPrompt = [part1, part2, part3].join('\n\n')
  return { part1, part2, part3, fullPrompt }
}

async function callAnthropic({ system, productText, imageBase64 }) {
  if (!ANTHROPIC_API_KEY) {
    const err = new Error('Missing ANTHROPIC_API_KEY in server environment')
    err.statusCode = 501
    throw err
  }

  const content = []
  const images = Array.isArray(imageBase64) ? imageBase64 : (imageBase64 ? [imageBase64] : [])
  for (const img of images) {
    if (!img) continue
    content.push({
      type: 'image',
      source: { type: 'base64', media_type: 'image/jpeg', data: img },
    })
  }
  if (productText?.trim()) {
    content.push({ type: 'text', text: productText.trim() })
  } else {
    content.push({ type: 'text', text: 'Infer the product from the image and generate the 3-part Veo prompt.' })
  }

  const userMessage = `Create the 3-part Veo 3.1 prompt now.
Make the voiceover sound like a real TikTok creator in Malaysia: casual, clear, no Indonesian accent, use "saya".
Include a strong hook in Part 1, show benefit + proof/texture/demo in Part 2, and do CTA + recap in Part 3.
Return ONLY valid JSON.`

  const body = {
    model: 'claude-sonnet-4-20250514',
    max_tokens: 1400,
    system,
    messages: [{ role: 'user', content: [...content, { type: 'text', text: userMessage }] }],
  }

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
  })

  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const msg = data?.error?.message || `Anthropic error (${res.status})`
    const err = new Error(msg)
    err.statusCode = res.status
    throw err
  }

  const text = (data.content || [])
    .map((b) => (typeof b?.text === 'string' ? b.text : ''))
    .join('\n')
    .trim()

  return text
}

function safeJsonParse(text) {
  const cleaned = String(text || '')
    .replace(/```json/gi, '')
    .replace(/```/g, '')
    .trim()
  return JSON.parse(cleaned)
}

app.get('/api/health', (req, res) => {
  res.json({ ok: true })
})

app.post('/api/veo31', async (req, res) => {
  try {
    const productNameRaw = assertString(req.body?.productName, 'productName')
    const productTextRaw = assertString(req.body?.productText, 'productText')
    const sellerDescriptionRaw = assertString(req.body?.sellerDescription, 'sellerDescription')
    const imageBase64Single = assertString(req.body?.imageBase64, 'imageBase64') // backward compatibility
    const imagesBase64 = Array.isArray(req.body?.imagesBase64) ? req.body.imagesBase64.filter((x) => typeof x === 'string' && x) : null
    const options = req.body?.options && typeof req.body.options === 'object' ? req.body.options : {}

    const imagesToUse = imagesBase64 || (imageBase64Single ? [imageBase64Single] : [])

    if (!productTextRaw?.trim() && !sellerDescriptionRaw?.trim() && imagesToUse.length === 0) {
      return res.status(400).json({ error: 'Provide productText, sellerDescription, or at least one image' })
    }

    const chosenName = pickProductName({ productNameRaw, productTextRaw, sellerDescriptionRaw })
    const combinedInput = [
      chosenName ? `PRODUCT NAME (USE THIS EXACT NAME IN VOICEOVER):\n${chosenName}` : null,
      buildInputBundle({ productTextRaw, sellerDescriptionRaw }),
    ].filter(Boolean).join('\n\n')
    const { enrichedText } = await enrichProductText(combinedInput)

    if (!ANTHROPIC_API_KEY) {
      // Template fallback: keep it readable even if URL metadata is blocked.
      return res.json(buildTemplate({ productText: combinedInput || productTextRaw, options }))
    }

    const system = buildSystemPrompt(options)
    const raw = await callAnthropic({ system, productText: enrichedText, imageBase64: imagesToUse })
    const parsed = safeJsonParse(raw)

    const MAX_WORDS = 28
    const part1 = clampVoiceoversInPart(assertString(parsed?.part1, 'part1') || '', MAX_WORDS)
    const part2 = clampVoiceoversInPart(assertString(parsed?.part2, 'part2') || '', MAX_WORDS)
    const part3 = clampVoiceoversInPart(assertString(parsed?.part3, 'part3') || '', MAX_WORDS)
    const fullPrompt =
      clampVoiceoversInPart(assertString(parsed?.fullPrompt, 'fullPrompt') || '', MAX_WORDS) ||
      [part1, part2, part3].filter(Boolean).join('\n\n')

    return res.json({ part1, part2, part3, fullPrompt })
  } catch (e) {
    const status = Number(e?.statusCode) || 500
    return res.status(status).json({ error: e?.message || 'Server error' })
  }
})

app.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`API listening on http://localhost:${PORT}`)
})

