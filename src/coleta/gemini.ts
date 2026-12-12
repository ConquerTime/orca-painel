// Gemini CLI: JSON antigo e JSONL atual, inclusive respostas regravadas e checkpoints $set.
// Fontes: google-gemini/gemini-cli, chatRecordingTypes.ts e chatRecordingService.ts.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atualizarDocumento, carregarCache, extrairTituloPrompt, horario, listarArquivos, numero, registrarAtividade, salvarCache, type Cache, type EstadoArquivo, type Sessao } from './leitor.ts'
import { nomeDoProjeto } from './projeto.ts'

const ARQUIVO_CACHE = 'gemini-v1.json'
let cache: Cache<Record<string, never>> | null = null

function texto(conteudo: any): string {
  if (typeof conteudo === 'string') return conteudo
  if (Array.isArray(conteudo)) return conteudo.map((p) => typeof p === 'string' ? p : p?.text ?? '').join(' ')
  return ''
}

export function lerGemini(conteudo: string, caminho: string, projeto: string, arq: EstadoArquivo<Record<string, never>>): void {
  let meta: any = {}
  const mensagens = new Map<string, any>()
  const guardar = (m: any) => { if (m && typeof m.id === 'string') mensagens.set(m.id, { ...mensagens.get(m.id), ...m }) }
  if (caminho.endsWith('.json')) {
    meta = JSON.parse(conteudo)
    if (!meta.sessionId || !Array.isArray(meta.messages)) throw new Error('Sessão Gemini inválida')
    meta.messages.forEach(guardar)
  } else {
    // Ignora apenas a linha final que ainda está sendo escrita.
    const completo = conteudo.endsWith('\n') ? conteudo : conteudo.slice(0, conteudo.lastIndexOf('\n') + 1)
    for (const linha of completo.split('\n')) {
      if (!linha.trim()) continue
      const r = JSON.parse(linha)
      if (r.sessionId || r.$set) {
        const atual = r.$set ?? r
        meta = { ...meta, ...atual }
        if (Array.isArray(atual.messages)) atual.messages.forEach(guardar)
      } else if (r.$patch) {
        const patches = r.$patch.updates ?? [r.$patch]
        for (const patch of patches) if (mensagens.has(patch.id)) guardar(patch)
      } else guardar(r)
    }
  }
  if (typeof meta.sessionId !== 'string') throw new Error('Sem identificação Gemini')
  const cwd = meta.cwd ?? meta.projectPath
  const s: Sessao = { id: meta.sessionId, f: 'gemini', titulo: typeof meta.summary === 'string' ? meta.summary.slice(0, 120) : '', p: cwd ? nomeDoProjeto(cwd) : projeto, b: '', ts: [], tokensDisponiveis: false }
  arq.sessoes[s.id] = s
  const ordenadas = [...mensagens.values()].sort((a, b) => (horario(a.timestamp) ?? 0) - (horario(b.timestamp) ?? 0))
  for (const m of ordenadas) {
    const t = horario(m.timestamp)
    if (!t || !['user', 'gemini'].includes(m.type)) continue
    registrarAtividade(s, t)
    if (m.type === 'user' && !s.titulo) s.titulo = extrairTituloPrompt(m.content) || texto(m.content).trim().slice(0, 120)
    if (m.type !== 'gemini' || !m.tokens || typeof m.tokens.input !== 'number' || typeof m.tokens.output !== 'number') continue
    const u = m.tokens
    const entrada = numero(u.input)
    const cacheado = Math.min(entrada, numero(u.cached))
    s.tokensDisponiveis = true
    arq.usos.push({ k: `gemini:${s.id}:${m.id}`, t, f: 'gemini', p: s.p, m: typeof m.model === 'string' ? m.model : 'gemini', s: s.id,
      // O cache já faz parte de input; pensamento é contabilizado na saída uma única vez.
      u: [entrada - cacheado + numero(u.tool), numero(u.output) + numero(u.thoughts), 0, 0, cacheado] })
  }
  if (!s.ts.length) { const t = horario(meta.startTime); if (t) registrarAtividade(s, t) }
}

function projetosGemini(pasta: string, pastasProjetos: string[]): Map<string, string> {
  const nomes = new Map<string, string>()
  for (const p of pastasProjetos) nomes.set(createHash('sha256').update(p).digest('hex'), nomeDoProjeto(p))
  try {
    const r = JSON.parse(readFileSync(join(pasta, 'projects.json'), 'utf8'))
    for (const [cwd, identificador] of Object.entries(r.projects ?? {})) {
      if (typeof identificador === 'string') nomes.set(identificador, nomeDoProjeto(cwd))
    }
  } catch { /* versões antigas usam .project_root */ }
  return nomes
}

export function coletarGemini(pastas: string[], pastasProjetos: string[] = [], opcoes?: { usarCache?: boolean }): Cache<Record<string, never>> {
  const persistir = opcoes?.usarCache !== false
  const alvo: Cache<Record<string, never>> = persistir
    ? (cache ?? (cache = carregarCache(ARQUIVO_CACHE, 1)))
    : { versao: 1, arquivos: {} }
  let mudou = false
  for (const pasta of pastas) {
    const nomes = projetosGemini(pasta, pastasProjetos)
    for (const caminho of listarArquivos(join(pasta, 'tmp'), (n) => n.endsWith('.json') || n.endsWith('.jsonl'))) {
      if (!caminho.split(/[\\/]/).includes('chats')) continue
      const relativo = caminho.slice(join(pasta, 'tmp').length + 1).split(/[\\/]/)
      let projeto = nomes.get(relativo[0]) ?? '(sem pasta)'
      try { projeto = nomeDoProjeto(readFileSync(join(pasta, 'tmp', relativo[0], '.project_root'), 'utf8').trim()) } catch { /* sem marcador */ }
      mudou = atualizarDocumento(alvo, caminho, (texto, arq) => lerGemini(texto, caminho, projeto, arq), projeto) || mudou
    }
  }
  if (mudou && persistir) salvarCache(ARQUIVO_CACHE, alvo)
  return alvo
}
