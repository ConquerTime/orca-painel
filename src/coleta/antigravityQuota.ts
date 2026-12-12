// Cota 5h / semanal do Antigravity (agy): consulta assíncrona via `agy usage --json`
// com cache persistente, TTL configurável e deduplicação single-flight.
// Nunca lê arquivos de credenciais ou tokens OAuth.
import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'

export type ErroCotaAntigravity = 'naoEncontrado' | 'timeout' | 'invalido' | 'falha'

export type CotaBucketAntigravity = {
  id: string
  grupo: string
  nome: string
  janela: string
  /** Fração restante normalizada em [0, 1]. */
  restante: number
  /** Horário de reset (epoch ms), ou null quando não informado. */
  resetEm: number | null
}

export type CacheCotaAntigravity = {
  fetchedAt: number | null
  lastAttemptAt: number | null
  lastError: ErroCotaAntigravity | null
  buckets: CotaBucketAntigravity[]
}

export type EstadoCotaAntigravity = {
  habilitada: boolean
  ttlMin: number
  carregando: boolean
  atualizadaEm: number | null
  tentativaEm: number | null
  erro: ErroCotaAntigravity | null
  buckets: CotaBucketAntigravity[]
}

export type ResultadoBuscaCota =
  | { ok: true; buckets: CotaBucketAntigravity[] }
  | { ok: false; erro: ErroCotaAntigravity }

export const TIMEOUT_AGY_MS = 20_000

const EXECUTAVEIS = process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy']

function ehExecutavel(caminho: string): boolean {
  if (!existsSync(caminho)) return false
  if (process.platform === 'win32') return true
  try {
    accessSync(caminho, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Localiza o binário `agy` no PATH e em pastas comuns de instalação do usuário (ex.: ~/.local/bin). */
export function encontrarBinarioAgy(opcoes?: { envPath?: string; home?: string; extras?: string[]; testar?: (caminho: string) => boolean }): string | null {
  const testar = opcoes?.testar ?? ehExecutavel
  const envPath = opcoes?.envPath ?? process.env.PATH ?? ''
  const home = opcoes?.home ?? homedir()
  const pastasPath = envPath.split(delimiter).filter(Boolean)
  const comuns =
    process.platform === 'win32'
      ? [join(home, '.local', 'bin'), join(home, '.gemini', 'antigravity-cli', 'bin')]
      : [
          join(home, '.local', 'bin'),
          '/opt/homebrew/bin',
          '/usr/local/bin',
          join(home, '.gemini', 'antigravity-cli', 'bin')
        ]
  const candidatos: string[] = []
  const vistos = new Set<string>()
  const adicionar = (caminho: string) => {
    if (!caminho || vistos.has(caminho)) return
    vistos.add(caminho)
    candidatos.push(caminho)
  }

  for (const extra of opcoes?.extras ?? []) adicionar(extra)
  for (const pasta of [...pastasPath, ...comuns]) {
    for (const nome of EXECUTAVEIS) adicionar(join(pasta, nome))
  }
  for (const caminho of candidatos) {
    if (testar(caminho)) return caminho
  }
  return null
}

function limitarFracao(valor: number): number {
  if (!Number.isFinite(valor)) return 0
  return Math.min(1, Math.max(0, valor))
}

function horarioReset(valor: unknown): number | null {
  if (typeof valor !== 'string' || !valor.trim()) return null
  const t = Date.parse(valor)
  return Number.isFinite(t) && t > 0 ? t : null
}

/**
 * Faz o parse da saída JSON de `agy usage --json`.
 * Suporta todos os grupos e buckets retornados dinamicamente; retorna null em JSON inválido.
 */
export function parsearCotaAntigravity(saida: string): CotaBucketAntigravity[] | null {
  if (typeof saida !== 'string' || !saida.trim()) return null
  let dados: any
  try {
    dados = JSON.parse(saida.trim())
  } catch {
    return null
  }
  if (!dados || typeof dados !== 'object') return null
  if (typeof dados.status === 'string' && dados.status.toUpperCase() !== 'SUCCESS') return null
  const grupos = dados.command?.data?.groups ?? dados.data?.groups ?? dados.groups
  if (!Array.isArray(grupos)) return null

  const buckets: CotaBucketAntigravity[] = []
  for (let gi = 0; gi < grupos.length; gi++) {
    const g = grupos[gi]
    if (!g || typeof g !== 'object' || !Array.isArray(g.buckets)) continue
    const grupo = typeof g.name === 'string' && g.name.trim() ? g.name.trim() : `Group ${gi + 1}`
    for (let bi = 0; bi < g.buckets.length; bi++) {
      const b = g.buckets[bi]
      if (!b || typeof b !== 'object') continue
      if (typeof b.remaining_fraction !== 'number' || !Number.isFinite(b.remaining_fraction)) continue
      const janela = typeof b.window === 'string' ? b.window.trim() : ''
      const id =
        typeof b.id === 'string' && b.id.trim()
          ? b.id.trim()
          : `${grupo.toLowerCase().replace(/\s+/g, '-')}-${janela || bi}`
      const nome = typeof b.name === 'string' && b.name.trim() ? b.name.trim() : id
      buckets.push({
        id,
        grupo,
        nome,
        janela,
        restante: limitarFracao(b.remaining_fraction),
        resetEm: horarioReset(b.reset_time)
      })
    }
  }
  return buckets
}

export function consultarCotaAgy(opcoes?: { binario?: string | null; timeoutMs?: number }): Promise<ResultadoBuscaCota> {
  const binario = opcoes?.binario !== undefined ? opcoes.binario : encontrarBinarioAgy()
  if (!binario) return Promise.resolve({ ok: false, erro: 'naoEncontrado' })

  const timeoutMs = opcoes?.timeoutMs ?? TIMEOUT_AGY_MS
  const pathAtual = process.env.PATH ?? ''
  const dirBin = dirname(binario)
  const pathEnv = pathAtual.split(delimiter).includes(dirBin)
    ? pathAtual
    : [dirBin, pathAtual].filter(Boolean).join(delimiter)

  return new Promise((resolve) => {
    execFile(
      binario,
      ['usage', '--json'],
      {
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, PATH: pathEnv }
      },
      (erro: { code?: string; killed?: boolean; signal?: string } | null, stdout: string) => {
        if (erro) {
          if (erro.code === 'ENOENT') return resolve({ ok: false, erro: 'naoEncontrado' })
          if (erro.killed || erro.code === 'ETIMEDOUT' || erro.signal === 'SIGTERM' || erro.signal === 'SIGKILL') {
            return resolve({ ok: false, erro: 'timeout' })
          }
          // Se houve saída JSON válida apesar de erro tardio, tenta aproveitá-la; caso contrário falha.
          const parcial = typeof stdout === 'string' ? parsearCotaAntigravity(stdout) : null
          if (parcial) return resolve({ ok: true, buckets: parcial })
          return resolve({ ok: false, erro: 'falha' })
        }
        const buckets = parsearCotaAntigravity(String(stdout ?? ''))
        if (!buckets) return resolve({ ok: false, erro: 'invalido' })
        resolve({ ok: true, buckets })
      }
    )
  })
}

export function normalizarTtlMin(valor: unknown, padrao = 15): number {
  const n = Math.round(Number(valor))
  if (!Number.isFinite(n) || n < 1) return padrao
  return Math.min(1440, n)
}

export function cotaExpirada(referenciaMs: number | null, ttlMin: number, agora = Date.now()): boolean {
  if (referenciaMs === null || !Number.isFinite(referenciaMs) || referenciaMs <= 0) return true
  return agora - referenciaMs >= normalizarTtlMin(ttlMin) * 60_000
}

function normalizarCache(raw: unknown): CacheCotaAntigravity {
  if (!raw || typeof raw !== 'object') {
    return { fetchedAt: null, lastAttemptAt: null, lastError: null, buckets: [] }
  }
  const c = raw as Partial<CacheCotaAntigravity>
  const buckets = Array.isArray(c.buckets)
    ? c.buckets.filter(
        (b): b is CotaBucketAntigravity =>
          !!b &&
          typeof b === 'object' &&
          typeof b.id === 'string' &&
          typeof b.grupo === 'string' &&
          typeof b.nome === 'string' &&
          typeof b.restante === 'number'
      )
    : []
  return {
    fetchedAt: typeof c.fetchedAt === 'number' && Number.isFinite(c.fetchedAt) ? c.fetchedAt : null,
    lastAttemptAt: typeof c.lastAttemptAt === 'number' && Number.isFinite(c.lastAttemptAt) ? c.lastAttemptAt : null,
    lastError:
      c.lastError === 'naoEncontrado' || c.lastError === 'timeout' || c.lastError === 'invalido' || c.lastError === 'falha'
        ? c.lastError
        : null,
    buckets
  }
}

export type DependenciasCota = {
  lerCache: () => Promise<CacheCotaAntigravity | null>
  gravarCache: (cache: CacheCotaAntigravity) => Promise<void>
  obterConfig: () => Promise<{ habilitada: boolean; ttlMin: number }>
  buscar?: () => Promise<ResultadoBuscaCota>
  aoMudar?: (estado: EstadoCotaAntigravity) => void
  agora?: () => number
}

export function criarGerenciadorCotaAntigravity(deps: DependenciasCota) {
  const buscar = deps.buscar ?? (() => consultarCotaAgy())
  const agora = deps.agora ?? (() => Date.now())
  let emAndamento: Promise<EstadoCotaAntigravity> | null = null

  const montarEstado = (
    cache: CacheCotaAntigravity,
    cfg: { habilitada: boolean; ttlMin: number },
    carregando: boolean
  ): EstadoCotaAntigravity => ({
    habilitada: cfg.habilitada,
    ttlMin: normalizarTtlMin(cfg.ttlMin),
    carregando,
    atualizadaEm: cache.fetchedAt,
    tentativaEm: cache.lastAttemptAt,
    erro: cache.lastError,
    buckets: cache.buckets
  })

  const atualizar = async (): Promise<EstadoCotaAntigravity> => {
    if (emAndamento) return emAndamento
    emAndamento = (async () => {
      const [cfg, bruto] = await Promise.all([deps.obterConfig(), deps.lerCache().catch(() => null)])
      const cache = normalizarCache(bruto)
      if (!cfg.habilitada) return montarEstado(cache, cfg, false)

      deps.aoMudar?.(montarEstado(cache, cfg, true))

      let resultado: ResultadoBuscaCota
      try {
        resultado = await buscar()
      } catch {
        resultado = { ok: false, erro: 'falha' }
      }
      const momento = agora()
      const proximo: CacheCotaAntigravity = resultado.ok
        ? {
            fetchedAt: momento,
            lastAttemptAt: momento,
            lastError: null,
            buckets: resultado.buckets
          }
        : {
            // Preserva buckets e fetchedAt anteriores para manter dados em cache visíveis com aviso.
            fetchedAt: cache.fetchedAt,
            lastAttemptAt: momento,
            lastError: resultado.erro,
            buckets: cache.buckets
          }
      await deps.gravarCache(proximo).catch(() => undefined)
      const finalEstado = montarEstado(proximo, cfg, false)
      deps.aoMudar?.(finalEstado)
      return finalEstado
    })().finally(() => {
      emAndamento = null
    })
    return emAndamento
  }

  /** Retorna imediatamente o cache salvo; se habilitada e expirada, dispara atualização em segundo plano. */
  const obter = async (): Promise<EstadoCotaAntigravity> => {
    const [cfg, bruto] = await Promise.all([deps.obterConfig(), deps.lerCache().catch(() => null)])
    const cache = normalizarCache(bruto)
    const ttlMin = normalizarTtlMin(cfg.ttlMin)
    if (!cfg.habilitada) return montarEstado(cache, { habilitada: false, ttlMin }, false)

    const referencia =
      cache.fetchedAt !== null && cache.lastAttemptAt !== null
        ? Math.max(cache.fetchedAt, cache.lastAttemptAt)
        : (cache.fetchedAt ?? cache.lastAttemptAt)
    const precisaAtualizar = !emAndamento && cotaExpirada(referencia, ttlMin, agora())
    if (precisaAtualizar) {
      void atualizar()
    }
    return montarEstado(cache, { habilitada: true, ttlMin }, Boolean(emAndamento || precisaAtualizar))
  }

  return {
    obter,
    atualizar,
    emProgresso: () => emAndamento !== null
  }
}
