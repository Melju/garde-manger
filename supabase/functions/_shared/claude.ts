// Helper partagé pour appeler l'API Claude avec le bon modèle selon l'usage.
// - tier 'smart' → modèle créatif (recettes) : ANTHROPIC_MODEL_SMART (ou ANTHROPIC_MODEL)
// - tier 'fast'  → modèle économique (tâches utilitaires) : ANTHROPIC_MODEL_FAST
// La clé API est lue uniquement côté serveur (ANTHROPIC_API_KEY).

function env(name: string): string | undefined {
  const v = Deno.env.get(name)
  return v && v.trim() ? v.trim() : undefined
}

const KEY = Deno.env.get('ANTHROPIC_API_KEY')
// Modèles par défaut (à jour) et repli si un modèle configuré a été retiré par Anthropic.
const DEFAULT_SMART = 'claude-sonnet-5-5'
const DEFAULT_FAST = 'claude-haiku-5-5'
/** Anciens identifiants retirés → remplaçant, pour qu'une variable d'environnement périmée ne casse pas l'app. */
const RETIRED: Record<string, string> = {
  'claude-sonnet-4-5': DEFAULT_SMART,
  'claude-sonnet-4-0': DEFAULT_SMART,
  'claude-3-7-sonnet-latest': DEFAULT_SMART,
  'claude-3-5-sonnet-latest': DEFAULT_SMART,
  'claude-haiku-4-5': DEFAULT_FAST,
  'claude-3-5-haiku-latest': DEFAULT_FAST,
}
const current = (m: string) => RETIRED[m] ?? m
const SMART = current(env('ANTHROPIC_MODEL_SMART') ?? env('ANTHROPIC_MODEL') ?? DEFAULT_SMART)
const FAST = current(env('ANTHROPIC_MODEL_FAST') ?? DEFAULT_FAST)

export type Tier = 'smart' | 'fast'

export function modelFor(tier: Tier): string {
  return tier === 'fast' ? FAST : SMART
}

export function hasKey(): boolean {
  return Boolean(KEY)
}

export type ClaudeResult =
  | { ok: true; text: string }
  | { ok: false; status: number; detail: string }

/** Appelle Claude et renvoie le texte de la réponse, ou une erreur structurée. */
export async function callClaude(opts: {
  /** Clé Anthropic du foyer (sinon la clé du serveur). */
  apiKey?: string
  prompt: string
  tier?: Tier
  maxTokens?: number
  system?: string
  /** Images jointes (vision) : data base64 (sans préfixe) + type MIME. */
  images?: { data: string; mediaType: string }[]
}): Promise<ClaudeResult> {
  const key = opts.apiKey ?? KEY
  if (!key) return { ok: false, status: 500, detail: 'Clé API non configurée côté serveur' }
  const tier = opts.tier ?? 'smart'
  const content: unknown[] = []
  for (const img of opts.images ?? []) {
    if (img.mediaType === 'application/pdf') {
      content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: img.data } })
    } else {
      content.push({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } })
    }
  }
  content.push({ type: 'text', text: opts.prompt })
  const send = (model: string) =>
    fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: opts.maxTokens ?? 1024,
        ...(opts.system ? { system: opts.system } : {}),
        messages: [{ role: 'user', content }],
      }),
    })
  let resp: Response
  try {
    resp = await send(modelFor(tier))
    // Modèle retiré ou inconnu : on réessaie une fois avec le modèle par défaut du moment.
    if (resp.status === 404 || resp.status === 400) {
      const body = await resp.clone().text()
      const fallback = tier === 'fast' ? DEFAULT_FAST : DEFAULT_SMART
      if (/model/i.test(body) && /not.?found|not_found|does not exist|deprecated|retired/i.test(body) && modelFor(tier) !== fallback)
        resp = await send(fallback)
    }
  } catch (e) {
    return { ok: false, status: 502, detail: `Appel Anthropic impossible : ${String(e)}` }
  }
  if (!resp.ok) {
    if (opts.apiKey && (resp.status === 401 || resp.status === 403)) {
      return { ok: false, status: 502, detail: 'Ta clé Anthropic est refusée : vérifie-la dans Compte' }
    }
    return { ok: false, status: 502, detail: `Anthropic ${resp.status} : ${await resp.text()}` }
  }
  const data = await resp.json()
  // Les modèles récents peuvent renvoyer d'abord un bloc de réflexion : on ne garde que les blocs texte.
  const blocks: any[] = Array.isArray(data?.content) ? data.content : []
  const text: string = blocks
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')
  if (!text) return { ok: false, status: 502, detail: `Réponse vide (${data?.stop_reason ?? '?'}, ${blocks.map((b) => b?.type).join('+') || 'aucun bloc'})` }
  return { ok: true, text }
}

/** Extrait le premier objet JSON d'un texte (au cas où le modèle l'enrobe). */
export function extractJson(text: string): any | null {
  try {
    return JSON.parse(text)
  } catch {
    const m = text.match(/\{[\s\S]*\}/)
    if (m) {
      try {
        return JSON.parse(m[0])
      } catch {
        /* ignore */
      }
    }
    return null
  }
}
