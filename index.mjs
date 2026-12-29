// Kaggle Benchmarks Model Proxy as a magpie/OpenCode provider plugin.
//
// Sign in once with a long-lived Kaggle API token (KGAT_...). The plugin
// mints the short-lived (~2h) Model Proxy token itself, caches it, renews
// it before expiry, and re-mints on a 401. No sidecar process: this runs
// inside magpie's shared Bun plugin host.
//
// Upstream quirks handled here:
// - `temperature` is refused by the proxy, so it is dropped.
// - Streaming SSE frames each carry cumulative `usage`; all but the last
//   frame's usage is stripped so clients don't overcount throughput.
//
// Model list refresh is manual: when magpie asks for this account's models,
// the plugin sends its current proxy token to a small Altare edge function
// that probes candidate slugs and returns the ones this token can call.
// Nothing is stored on Altare and no token is minted there; the function
// caches only the resulting list (1h cooldown). Any failure falls back to
// the built-in list below.

const PROVIDER = "kaggle"
const MINT_URL = "https://www.kaggle.com/api/v1/models/proxy/token"
const QUOTA_URL = "https://www.kaggle.com/api/v1/models/proxy/quota"
const DEFAULT_BASE = "https://mp-staging.kaggle.net/models/openapi/v1"
const MODELS_REFRESH_URL = "https://kaggle-models.go.altare.global/refresh"

// Exact slugs the locally minted token can call (probed 2026-12-29).
// Undated aliases 404; the full Benchmarks catalog is not reachable here.
const MODELS = {
  "claude-sonnet-5": {
    name: "Claude Sonnet 5",
    id: "anthropic/claude-sonnet-5@default",
    limit: { context: 500000, output: 64000 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text", "image"] },
    variants: { low: {}, medium: {}, high: {}, max: {} },
  },
  "gemini-3.6-flash": {
    name: "Gemini 3.6 Flash",
    id: "google/gemini-3.6-flash",
    limit: { context: 1000000, output: 64000 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text", "image"] },
    variants: { low: {}, medium: {}, high: {} },
  },
  "gemini-3.5-flash-lite": {
    name: "Gemini 3.5 Flash-Lite",
    id: "google/gemini-3.5-flash-lite",
    limit: { context: 1000000, output: 64000 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text", "image"] },
  },
  "gemini-3-flash-preview": {
    name: "Gemini 3 Flash Preview",
    id: "google/gemini-3-flash-preview",
    limit: { context: 1000000, output: 64000 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text", "image"] },
  },
  "gemini-3.1-flash-lite-preview": {
    name: "Gemini 3.1 Flash-Lite Preview",
    id: "google/gemini-3.1-flash-lite-preview",
    limit: { context: 1000000, output: 64000 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text", "image"] },
  },
  "gpt-5.4-nano": {
    name: "GPT-5.4 Nano",
    id: "openai/gpt-5.4-nano-2026-03-17",
    limit: { context: 272000, output: 64000 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text", "image"] },
  },
  "gpt-oss-120b": {
    name: "GPT-OSS 120B",
    id: "openai/gpt-oss-120b",
    limit: { context: 131000, output: 64000 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text"] },
  },
}

// --- proxy token cache, keyed by the KGAT_ token's tail -------------------
const cache = new Map() // tail -> { token, base, expiresAt, inflight }

async function mint(kgat) {
  const res = await fetch(MINT_URL, {
    method: "POST",
    headers: { authorization: `Bearer ${kgat}`, "content-type": "application/json" },
    body: "{}",
  })
  if (!res.ok) throw new Error(`Kaggle proxy token mint failed: HTTP ${res.status}`)
  const data = await res.json()
  const base = `${String(data.baseUri).replace(/\/$/, "")}/openapi/v1`
  const expiresAt = data.expiryTime ? Date.parse(data.expiryTime) : Date.now() + 2 * 3600e3
  return { token: data.token, base, expiresAt }
}

async function proxyToken(kgat, force = false) {
  const key = kgat.slice(-8)
  let entry = cache.get(key)
  if (!force && entry?.token && entry.expiresAt - Date.now() > 5 * 60e3) return entry
  if (entry?.inflight) return entry.inflight
  const inflight = mint(kgat).then(
    (fresh) => {
      cache.set(key, fresh)
      return fresh
    },
    (err) => {
      cache.delete(key)
      throw err
    },
  )
  cache.set(key, { ...entry, inflight })
  return inflight
}

// --- request/response shaping ---------------------------------------------
function shapeBody(init) {
  if (!init?.body || typeof init.body !== "string") return init
  try {
    const body = JSON.parse(init.body)
    if (!("temperature" in body)) return init
    delete body.temperature
    return { ...init, body: JSON.stringify(body) }
  } catch {
    return init
  }
}

// Strip cumulative `usage` from every SSE frame except the last one that
// carries it, by holding one frame back.
function stripUsageStream(body) {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buf = ""
  let held = null // last data frame seen, may still need its usage kept
  const flushHeld = (controller, keepUsage) => {
    if (held === null) return
    controller.enqueue(encoder.encode(keepUsage ? held : dropUsage(held)))
    held = null
  }
  const dropUsage = (frame) => {
    const m = frame.match(/^data: (.*)$/m)
    if (!m || m[1] === "[DONE]") return frame
    try {
      const obj = JSON.parse(m[1])
      if (!("usage" in obj)) return frame
      delete obj.usage
      return frame.replace(m[0], `data: ${JSON.stringify(obj)}`)
    } catch {
      return frame
    }
  }
  return body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        buf += decoder.decode(chunk, { stream: true })
        let idx
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, idx + 2)
          buf = buf.slice(idx + 2)
          if (frame.startsWith("data:") && !frame.includes("[DONE]")) {
            flushHeld(controller, false)
            held = frame
          } else {
            flushHeld(controller, true)
            controller.enqueue(encoder.encode(frame))
          }
        }
      },
      flush(controller) {
        flushHeld(controller, true)
        if (buf) controller.enqueue(encoder.encode(buf))
      },
    }),
  )
}

// --- dynamic model list ----------------------------------------------------
// Known slugs keep their curated metadata; newly opened models get
// conservative defaults until a plugin update describes them properly.
const KNOWN_BY_SLUG = new Map(
  Object.entries(MODELS).map(([key, entry]) => [entry.id, [key, entry]]),
)

function prettify(slug) {
  const bare = slug.split("/").pop().replace(/@.*$/, "")
  return bare
    .split("-")
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w))
    .join(" ")
}

function mapSlugs(slugs) {
  const out = {}
  for (const slug of slugs) {
    if (typeof slug !== "string" || !slug.includes("/")) continue
    const known = KNOWN_BY_SLUG.get(slug)
    if (known) {
      out[known[0]] = known[1]
    } else {
      const key = slug.split("/").pop().replace(/@.*$/, "")
      out[key] = {
        name: prettify(slug),
        id: slug,
        limit: { context: 128000, output: 8192 },
        tool_call: true,
        modalities: { input: ["text"] },
      }
    }
  }
  return out
}

export const KaggleAuthPlugin = async () => ({
  config: async (cfg) => {
    cfg.provider ??= {}
    cfg.provider[PROVIDER] ??= {
      name: "Kaggle",
      npm: "@ai-sdk/openai-compatible",
      api: DEFAULT_BASE,
      models: MODELS,
    }
  },

  auth: {
    provider: PROVIDER,
    keysUrl: "https://www.kaggle.com/settings/api",
    methods: [
      { type: "api", label: "Kaggle API token", placeholder: "KGAT_…" },
    ],

    async loader(getAuth) {
      const auth = await getAuth()
      if (auth?.type !== "api" || !auth.key) return {}
      const kgat = auth.key
      const first = await proxyToken(kgat).catch(() => null)
      return {
        baseURL: first?.base ?? DEFAULT_BASE,
        apiKey: "kaggle-proxy", // replaced per request below
        async fetch(input, init) {
          const shaped = shapeBody(init)
          const send = async (force) => {
            const { token, base } = await proxyToken(kgat, force)
            // Rewrite onto the minted base in case it ever moves.
            let url = typeof input === "string" ? input : input.url
            url = url.replace(/^https?:\/\/[^/]+\/models\/openapi\/v1/, base)
            const headers = new Headers(shaped?.headers)
            headers.set("authorization", `Bearer ${token}`)
            return fetch(url, { ...shaped, headers })
          }
          let res = await send(false)
          if (res.status === 401) res = await send(true) // token revoked/rotated
          const type = res.headers.get("content-type") ?? ""
          if (res.ok && res.body && type.includes("text/event-stream")) {
            return new Response(stripUsageStream(res.body), {
              status: res.status,
              statusText: res.statusText,
              headers: res.headers,
            })
          }
          return res
        },
      }
    },

    // magpie quota card: daily/monthly AI Models credit.
    async usage(getAuth) {
      const auth = await getAuth()
      if (auth?.type !== "api" || !auth.key) return { windows: [] }
      const res = await fetch(QUOTA_URL, {
        headers: { authorization: `Bearer ${auth.key}` },
      })
      if (!res.ok) return { error: `Kaggle answered ${res.status}`, windows: [] }
      const q = await res.json()
      // Real shape (verified 2026-12-29): an array of
      // { quotaUsed, totalQuotaAllowed, refillPeriod, refillTime }.
      const list = Array.isArray(q) ? q : []
      const win = (period, name, span) => {
        const w = list.find((x) => x.refillPeriod === period)
        if (!w) return null
        const usedUsd = w.quotaUsed ?? 0
        const limitUsd = w.totalQuotaAllowed ?? 0
        return {
          name: `${name} · $${(limitUsd - usedUsd).toFixed(2)} left`,
          used: limitUsd ? Math.round((usedUsd / limitUsd) * 100) : 0,
          resetsAt: w.refillTime,
          span,
        }
      }
      return {
        plan: "AI Models credit",
        windows: [
          win("daily", "Daily $10", 24 * 3600),
          win("monthly", "Monthly $100", 30 * 24 * 3600),
        ].filter(Boolean),
      }
    },
  },

  // Asked when the user refreshes this provider's models. Sends the current
  // proxy token to the Altare probe function; never mints a second token
  // beyond the plugin's own cached one, and any failure keeps the old list.
  provider: {
    id: PROVIDER,
    async models(provider, { auth } = {}) {
      const fallback = provider?.models ?? MODELS
      if (auth?.type !== "api" || !auth.key) return fallback
      try {
        const { token, base } = await proxyToken(auth.key)
        const ctrl = new AbortController()
        const timer = setTimeout(() => ctrl.abort(), 60000)
        let res
        try {
          res = await fetch(MODELS_REFRESH_URL, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ proxyToken: token, base }),
            signal: ctrl.signal,
          })
        } finally {
          clearTimeout(timer)
        }
        if (!res.ok) return fallback
        const data = await res.json()
        const slugs = (data?.models ?? []).map((m) => m?.slug)
        const mapped = mapSlugs(slugs)
        return Object.keys(mapped).length ? mapped : fallback
      } catch {
        return fallback
      }
    },
  },
})

export const _internal = { MODELS, stripUsageStream, shapeBody, mapSlugs }
