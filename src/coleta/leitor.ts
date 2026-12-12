// Leitura incremental de arquivos .jsonl que só crescem (transcrições do Claude Code e do Codex).
// Guarda até onde cada arquivo já foi lido; na próxima vez lê só o que foi acrescentado.
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Um evento de uso de tokens. u = [entrada, saída, escritaCache5m, escritaCache1h, leituraCache]. */
export type Ferramenta = 'claude' | 'codex' | 'gemini' | 'cursor' | 'antigravity'

export type RegistroUso = {
  k: string // chave para não contar duas vezes
  t: number // horário (ms)
  f: Ferramenta
  p: string // projeto
  m: string // modelo
  s: string // sessão
  u: [number, number, number, number, number]
}

/** Uma sessão de trabalho: título, projeto, branch e os horários em que houve atividade. */
export type Sessao = {
  id: string
  f: Ferramenta
  titulo: string
  p: string
  b: string
  ts: number[]
  /** Ausência de contadores não significa consumo zero (ex.: histórico do Cursor). */
  tokensDisponiveis?: boolean
}

export type EstadoArquivo<E> = {
  assinatura?: string
  tamanho: number
  mtime: number
  offset: number
  estado: E
  usos: RegistroUso[]
  sessoes: Record<string, Sessao>
}

export type Cache<E> = { versao: number; arquivos: Record<string, EstadoArquivo<E>> }

const PASTA_CACHE = join(homedir(), '.cache', 'orca-painel')

export function carregarCache<E>(nome: string, versao: number): Cache<E> {
  try {
    const dado = JSON.parse(readFileSync(join(PASTA_CACHE, nome), 'utf8')) as Cache<E>
    if (dado.versao === versao && dado.arquivos) return dado
  } catch {
    // sem cache ainda
  }
  return { versao, arquivos: {} }
}

export function salvarCache<E>(nome: string, cache: Cache<E>): void {
  const destino = join(PASTA_CACHE, nome)
  // só o próprio usuário lê: o cache guarda títulos das sessões
  mkdirSync(dirname(destino), { recursive: true, mode: 0o700 })
  writeFileSync(destino, JSON.stringify(cache), { mode: 0o600 })
  chmodSync(destino, 0o600) // arquivos criados por versões antigas também
}

export function listarArquivos(raiz: string, aceitar: (nome: string) => boolean, limite = 20000): string[] {
  const saida: string[] = []
  if (!existsSync(raiz)) return saida
  const pilha = [raiz]
  let visitados = 0
  while (pilha.length && saida.length < limite && visitados < limite * 10) {
    const pasta = pilha.pop()!
    let itens
    try {
      itens = readdirSync(pasta, { withFileTypes: true })
    } catch {
      continue
    }
    for (const item of itens) {
      if (++visitados > limite * 10 || saida.length >= limite) break
      const caminho = join(pasta, item.name)
      if (item.isDirectory()) pilha.push(caminho)
      else if (item.isFile() && aceitar(item.name)) saida.push(caminho)
    }
  }
  return saida
}

export function listarJsonl(raiz: string, limite = 20000): string[] {
  return listarArquivos(raiz, (nome) => nome.endsWith('.jsonl'), limite)
}

/** Documento regravável: substitui os contadores, sem somar snapshots ou respostas repetidas. */
export function atualizarDocumento(
  cache: Cache<Record<string, never>>,
  caminho: string,
  processar: (texto: string, arq: EstadoArquivo<Record<string, never>>) => void,
  assinaturaExtra = ''
): boolean {
  try {
    const info = statSync(caminho)
    if (info.size > 32 * 1024 * 1024) return false
    const anterior = cache.arquivos[caminho]
    // Metadados auxiliares (por exemplo, o projeto) também invalidam o snapshot.
    if (anterior?.tamanho === info.size && anterior.mtime === info.mtimeMs && anterior.assinatura === assinaturaExtra) return false
    const arq: EstadoArquivo<Record<string, never>> = { tamanho: info.size, mtime: info.mtimeMs, offset: info.size, assinatura: assinaturaExtra, estado: {}, usos: [], sessoes: {} }
    processar(readFileSync(caminho, 'utf8'), arq)
    cache.arquivos[caminho] = arq
    return true
  } catch {
    // Documento incompleto durante a escrita: mantém o último snapshot válido e tenta depois.
    return false
  }
}

export function numero(valor: unknown): number {
  return typeof valor === 'number' && Number.isFinite(valor) && valor >= 0 ? valor : 0
}

export function horario(valor: unknown): number | null {
  const t = typeof valor === 'number' ? valor : typeof valor === 'string' ? Date.parse(valor) : NaN
  return Number.isFinite(t) && t > 0 ? t : null
}

/** Arquivos retomados/convertidos podem repetir uma mensagem; conserva a versão mais recente. */
export function reunirColetas(caches: Cache<unknown>[]): { usos: RegistroUso[]; sessoes: Sessao[] } {
  const usos = new Map<string, { registro: RegistroUso; mtime: number }>()
  const sessoes = new Map<string, Sessao>()
  for (const cache of caches) {
    for (const arq of Object.values(cache.arquivos)) {
      for (const r of arq.usos) {
        const chave = `${r.f}:${r.k}`
        const antes = usos.get(chave)
        if (!antes || arq.mtime >= antes.mtime) usos.set(chave, { registro: r, mtime: arq.mtime })
      }
      for (const s of Object.values(arq.sessoes)) {
        const chave = `${s.f}:${s.id}`
        const antes = sessoes.get(chave)
        if (!antes) sessoes.set(chave, { ...s, ts: [...s.ts] })
        else {
          antes.ts.push(...s.ts)
          if (!antes.titulo) antes.titulo = s.titulo
          if (!antes.b) antes.b = s.b
          if (antes.p === '(sem pasta)') antes.p = s.p
          antes.tokensDisponiveis = antes.tokensDisponiveis !== false || s.tokensDisponiveis !== false
        }
      }
    }
  }
  return { usos: [...usos.values()].map((v) => v.registro), sessoes: [...sessoes.values()] }
}

/**
 * Atualiza o cache de um arquivo. `processar` recebe cada linha nova (já em JSON) e o estado do
 * arquivo. Retorna true quando algo mudou.
 */
export function atualizarArquivo<E>(
  cache: Cache<E>,
  caminho: string,
  estadoInicial: () => E,
  processar: (linha: any, arq: EstadoArquivo<E>, offsetLinha: number) => void
): boolean {
  let info
  try {
    info = statSync(caminho)
  } catch {
    return false
  }
  let arq = cache.arquivos[caminho]
  if (arq && arq.tamanho === info.size && arq.mtime === info.mtimeMs) return false
  if (!arq || info.size < arq.offset) {
    // arquivo novo ou reescrito: lê do zero
    arq = { tamanho: 0, mtime: 0, offset: 0, estado: estadoInicial(), usos: [], sessoes: {} }
    cache.arquivos[caminho] = arq
  }
  const tamanhoNovo = info.size - arq.offset
  if (tamanhoNovo > 0) {
    const buffer = Buffer.alloc(tamanhoNovo)
    const fd = openSync(caminho, 'r')
    try {
      readSync(fd, buffer, 0, tamanhoNovo, arq.offset)
    } finally {
      closeSync(fd)
    }
    // só até a última quebra de linha: a linha final pode estar sendo escrita agora
    const ultimaQuebra = buffer.lastIndexOf(10)
    if (ultimaQuebra >= 0) {
      let inicio = 0
      while (inicio <= ultimaQuebra) {
        const fim = buffer.indexOf(10, inicio)
        const texto = buffer.toString('utf8', inicio, fim)
        if (texto.trim()) {
          try {
            processar(JSON.parse(texto), arq, arq.offset + inicio)
          } catch {
            // linha inválida: ignora
          }
        }
        inicio = fim + 1
      }
      arq.offset += ultimaQuebra + 1
    }
  }
  arq.tamanho = info.size
  arq.mtime = info.mtimeMs
  return true
}

export function registrarAtividade(sessao: Sessao, t: number): void {
  const ultimo = sessao.ts[sessao.ts.length - 1]
  // guarda no máximo um ponto a cada 30 s: basta para medir tempo ativo
  if (ultimo === undefined || t - ultimo >= 30_000 || t < ultimo) sessao.ts.push(t)
}
