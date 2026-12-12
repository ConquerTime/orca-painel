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

const BLOCOS_META_PROMPT =
  /<(manually_attached_skills|timestamp|system-reminder|environment_context|local-command-caveat|local-command-stdout|ide_opened_file|ide_selection|command-message|task-notification|teammate-message)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi
const TAG_PURA = /^<\/?[a-zA-Z_][\w:-]*(?:\s[^>]*)?\/?>$/

function textoDeConteudo(conteudo: unknown): string {
  if (typeof conteudo === 'string') return conteudo
  if (Array.isArray(conteudo)) {
    const partes: string[] = []
    for (const bloco of conteudo) {
      if (typeof bloco === 'string') {
        partes.push(bloco)
      } else if (bloco && typeof bloco === 'object') {
        const tipo = (bloco as { type?: unknown }).type
        const txt = (bloco as { text?: unknown }).text
        if (typeof txt === 'string' && (!tipo || tipo === 'text' || tipo === 'input_text')) {
          partes.push(txt)
        }
      }
    }
    return partes.join('\n')
  }
  return ''
}

function primeiraLinhaTitulo(texto: string, permitirInicioTag = false): string {
  for (const linha of texto.split(/\r?\n/)) {
    const limpa = linha.replace(/\s+/g, ' ').trim()
    if (!limpa || TAG_PURA.test(limpa)) continue
    if (!permitirInicioTag && limpa.startsWith('<')) continue
    return limpa.slice(0, 120)
  }
  return ''
}

/**
 * Extrai um título limpo (uma linha, até 120 caracteres) a partir do conteúdo de um prompt de
 * usuário, ignorando blocos XML de contexto/metadados injetados pelos agentes.
 */
export function extrairTituloPrompt(conteudo: unknown): string {
  const bruto = textoDeConteudo(conteudo)
  if (!bruto.trim()) return ''

  const explicito =
    bruto.match(/<user_query>([\s\S]*?)<\/user_query>/i) ??
    bruto.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i)
  if (explicito) {
    const dentro = primeiraLinhaTitulo(explicito[1], true)
    if (dentro) return dentro
  }

  const semMeta = bruto.replace(BLOCOS_META_PROMPT, '\n')
  const principal = primeiraLinhaTitulo(semMeta, false)
  if (principal) return principal

  const comando = bruto.match(/<command-name>([\s\S]*?)<\/command-name>/i)?.[1]?.replace(/\s+/g, ' ').trim()
  if (comando) {
    const args = bruto.match(/<command-args>([\s\S]*?)<\/command-args>/i)?.[1]?.replace(/\s+/g, ' ').trim()
    return (args ? `${comando} ${args}` : comando).slice(0, 120)
  }

  return ''
}
