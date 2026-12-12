// Antigravity (agy): lê brain/<id>/.system_generated/logs/transcript.jsonl e metadados
// (conversation_summaries.db e cache/conversation_metadata.json) em ~/.gemini/antigravity-cli
// e nas pastas de sessão do Orca (~/Library/Application Support/orca/agy-sessions/<hash>).
// Não lê credenciais, tokens OAuth nem arquivos de configuração sensíveis.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  atualizarDocumento,
  carregarCache,
  horario,
  numero,
  registrarAtividade,
  salvarCache,
  type Cache,
  type EstadoArquivo,
  type RegistroUso,
  type Sessao
} from './leitor.ts'
import { nomeDoProjeto } from './projeto.ts'

export type MetaAntigravity = { titulo: string; p: string }

const ARQUIVO_CACHE = 'antigravity-v1.json'
const TIPOS_ATIVIDADE = new Set(['USER_INPUT', 'PLANNER_RESPONSE', 'CHECKPOINT', 'GENERIC'])

let cache: Cache<Record<string, never>> | null = null

type SqliteModule = {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => {
    prepare(sql: string): { all(): Record<string, unknown>[] }
    close(): void
  }
}

let sqliteModulo: SqliteModule | null | undefined
function obterSqlite(): SqliteModule | null {
  if (sqliteModulo !== undefined) return sqliteModulo
  try {
    const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule
    const mod = typeof getBuiltin === 'function' ? getBuiltin('node:sqlite') : null
    sqliteModulo = mod && typeof (mod as SqliteModule).DatabaseSync === 'function' ? (mod as SqliteModule) : null
  } catch {
    sqliteModulo = null
  }
  return sqliteModulo
}

function caminhoDeUri(valor: unknown): string | null {
  if (typeof valor !== 'string') return null
  const limpo = valor.trim()
  if (!limpo) return null
  if (limpo.startsWith('file://')) {
    try {
      return fileURLToPath(limpo)
    } catch {
      return null
    }
  }
  if (limpo.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(limpo)) return limpo
  return null
}

function projetoDeWorkspaceUris(uris: unknown): string {
  let lista: unknown[] = []
  if (Array.isArray(uris)) lista = uris
  else if (typeof uris === 'string' && uris.trim()) {
    try {
      const parsed = JSON.parse(uris)
      lista = Array.isArray(parsed) ? parsed : [parsed]
    } catch {
      lista = [uris]
    }
  }
  for (const item of lista) {
    const caminho = caminhoDeUri(item)
    if (caminho) return nomeDoProjeto(caminho)
  }
  return '(sem pasta)'
}

function mesclarMeta(destino: Map<string, MetaAntigravity>, id: string, titulo: string, p: string): void {
  const atual = destino.get(id)
  if (!atual) {
    destino.set(id, { titulo, p })
    return
  }
  if (!atual.titulo && titulo) atual.titulo = titulo
  if (atual.p === '(sem pasta)' && p !== '(sem pasta)') atual.p = p
}

export function lerMetaJsonAntigravity(texto: string): Map<string, MetaAntigravity> {
  const mapa = new Map<string, MetaAntigravity>()
  try {
    const dados = JSON.parse(texto) as Record<string, any>
    if (!dados || typeof dados !== 'object') return mapa
    const entradas =
      dados.conversations && typeof dados.conversations === 'object' && !Array.isArray(dados.conversations)
        ? (dados.conversations as Record<string, any>)
        : dados
    for (const [id, item] of Object.entries(entradas)) {
      if (!item || typeof item !== 'object') continue
      const resumo = item.summary && typeof item.summary === 'object' ? item.summary : item
      const titulo = typeof resumo.Title === 'string' ? resumo.Title.trim().slice(0, 120) : typeof resumo.title === 'string' ? resumo.title.trim().slice(0, 120) : ''
      const p = projetoDeWorkspaceUris(resumo.WorkspaceURIs ?? resumo.workspace_uris)
      if (titulo || p !== '(sem pasta)') mesclarMeta(mapa, id, titulo, p)
    }
  } catch {
    // JSON corrompido ou incompleto: ignora
  }
  return mapa
}

export function lerMetaBancoAntigravity(caminhoDb: string): Map<string, MetaAntigravity> {
  const mapa = new Map<string, MetaAntigravity>()
  if (!existsSync(caminhoDb)) return mapa
  const sqlite = obterSqlite()
  if (!sqlite) return mapa
  let db: InstanceType<SqliteModule['DatabaseSync']> | null = null
  try {
    db = new sqlite.DatabaseSync(caminhoDb, { readOnly: true })
    const linhas = db.prepare('SELECT conversation_id, title, workspace_uris FROM conversation_summaries').all()
    for (const linha of linhas) {
      const id = typeof linha.conversation_id === 'string' ? linha.conversation_id : ''
      if (!id) continue
      const titulo = typeof linha.title === 'string' ? linha.title.trim().slice(0, 120) : ''
      const p = projetoDeWorkspaceUris(linha.workspace_uris)
      mesclarMeta(mapa, id, titulo, p)
    }
  } catch {
    // banco vazio, bloqueado ou esquema incompatível: ignora
  } finally {
    try {
      db?.close()
    } catch {
      // ignora erro ao fechar
    }
  }
  return mapa
}

function primeiraLinhaUtil(conteudo: unknown): string {
  if (typeof conteudo !== 'string') return ''
  for (const linha of conteudo.split(/\r?\n/)) {
    const limpa = linha.trim()
    if (!limpa || limpa.startsWith('<')) continue
    return limpa.slice(0, 120)
  }
  return ''
}

export function lerTranscricaoAntigravity(
  conteudo: string,
  idConversa: string,
  meta: MetaAntigravity | undefined,
  arq: EstadoArquivo<Record<string, never>>
): void {
  const completo = conteudo.endsWith('\n') ? conteudo : conteudo.slice(0, conteudo.lastIndexOf('\n') + 1)
  const s: Sessao = {
    id: idConversa,
    f: 'antigravity',
    titulo: meta?.titulo ?? '',
    p: meta?.p ?? '(sem pasta)',
    b: '',
    ts: [],
    tokensDisponiveis: false
  }
  let modeloAtual = 'antigravity'
  const usos = new Map<string, RegistroUso>()
  const linhas = completo.split('\n')

  for (let i = 0; i < linhas.length; i++) {
    const bruta = linhas[i]
    if (!bruta.trim()) continue
    let r: any
    try {
      r = JSON.parse(bruta)
    } catch {
      continue
    }
    if (!r || typeof r !== 'object') continue

    if (typeof r.model === 'string' && r.model.trim()) modeloAtual = r.model.trim()
    const t = horario(r.created_at ?? r.timestamp)
    const temTokens =
      typeof r.input_tokens === 'number' ||
      typeof r.output_tokens === 'number' ||
      typeof r.cache_read_tokens === 'number'

    if (t && (TIPOS_ATIVIDADE.has(String(r.type ?? '')) || temTokens)) {
      registrarAtividade(s, t)
    }
    if (!s.titulo && r.type === 'USER_INPUT') {
      const titulo = primeiraLinhaUtil(r.content)
      if (titulo) s.titulo = titulo
    }
    if (!t || !temTokens) continue

    // Em transcript.jsonl do Antigravity, input_tokens já exclui cache_read_tokens.
    const entrada = numero(r.input_tokens)
    const saida = numero(r.output_tokens) + numero(r.thinking_tokens)
    const escritaCache = numero(r.cache_creation_tokens ?? r.cache_write_tokens)
    const leituraCache = numero(r.cache_read_tokens)
    const passo = typeof r.step_index === 'number' && Number.isFinite(r.step_index) ? String(r.step_index) : `l${i}`
    const k = `antigravity:${idConversa}:${passo}`
    const modelo = typeof r.model === 'string' && r.model.trim() ? r.model.trim() : modeloAtual
    s.tokensDisponiveis = true
    usos.set(k, {
      k,
      t,
      f: 'antigravity',
      p: s.p,
      m: modelo,
      s: idConversa,
      u: [entrada, saida, escritaCache, 0, leituraCache]
    })
  }

  arq.usos.push(...usos.values())
  if (s.ts.length || arq.usos.length) arq.sessoes[idConversa] = s
}

function ehRaizAntigravity(pasta: string): boolean {
  return (
    existsSync(join(pasta, 'brain')) ||
    existsSync(join(pasta, 'conversation_summaries.db')) ||
    existsSync(join(pasta, 'cache', 'conversation_metadata.json'))
  )
}

export function descobrirRaizesAntigravity(pastas: string[]): string[] {
  const vistas = new Set<string>()
  const raizes: string[] = []
  const adicionar = (pasta: string) => {
    const abs = resolve(pasta)
    if (vistas.has(abs)) return
    vistas.add(abs)
    raizes.push(abs)
  }

  for (const pasta of pastas) {
    if (!pasta || !existsSync(pasta)) continue
    if (ehRaizAntigravity(pasta)) adicionar(pasta)
    let itens
    try {
      itens = readdirSync(pasta, { withFileTypes: true })
    } catch {
      continue
    }
    for (const item of itens) {
      if (!item.isDirectory() || item.name.startsWith('.')) continue
      const sub = join(pasta, item.name)
      if (ehRaizAntigravity(sub)) adicionar(sub)
    }
  }
  return raizes
}

function carregarMetadadosRaiz(raiz: string): Map<string, MetaAntigravity> {
  const mapa = new Map<string, MetaAntigravity>()
  const caminhoJson = join(raiz, 'cache', 'conversation_metadata.json')
  if (existsSync(caminhoJson)) {
    try {
      for (const [id, m] of lerMetaJsonAntigravity(readFileSync(caminhoJson, 'utf8'))) {
        mesclarMeta(mapa, id, m.titulo, m.p)
      }
    } catch {
      // ignora erro de leitura
    }
  }
  for (const [id, m] of lerMetaBancoAntigravity(join(raiz, 'conversation_summaries.db'))) {
    mesclarMeta(mapa, id, m.titulo, m.p)
  }
  return mapa
}

export function coletarAntigravity(pastas: string[], opcoes?: { usarCache?: boolean }): Cache<Record<string, never>> {
  const persistir = opcoes?.usarCache !== false
  const alvo: Cache<Record<string, never>> = persistir
    ? (cache ?? (cache = carregarCache(ARQUIVO_CACHE, 1)))
    : { versao: 1, arquivos: {} }
  let mudou = false

  for (const raiz of descobrirRaizesAntigravity(pastas)) {
    const pastaBrain = join(raiz, 'brain')
    if (!existsSync(pastaBrain)) continue
    const metadados = carregarMetadadosRaiz(raiz)
    let conversas
    try {
      conversas = readdirSync(pastaBrain, { withFileTypes: true })
    } catch {
      continue
    }
    for (const item of conversas) {
      if (!item.isDirectory() || item.name.startsWith('.')) continue
      const id = item.name
      const caminho = join(pastaBrain, id, '.system_generated', 'logs', 'transcript.jsonl')
      if (!existsSync(caminho)) continue
      const meta = metadados.get(id)
      const assinatura = meta ? JSON.stringify([meta.p, meta.titulo]) : ''
      mudou =
        atualizarDocumento(
          alvo,
          caminho,
          (texto, arq) => lerTranscricaoAntigravity(texto, id, meta, arq),
          assinatura
        ) || mudou
    }
  }

  if (mudou && persistir) salvarCache(ARQUIVO_CACHE, alvo)
  return alvo
}
