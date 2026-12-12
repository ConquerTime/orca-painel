// Cursor CLI: metadados chats/<bucket>/<id>/meta.json e projects/*/agent-transcripts/**/*.jsonl.
// Não abre store.db nem credenciais. Só usa tokens quando o próprio histórico os informa.
import { basename, dirname, join } from 'node:path'
import { atualizarDocumento, carregarCache, extrairTituloPrompt, horario, listarArquivos, numero, registrarAtividade, salvarCache, type Cache, type EstadoArquivo, type Sessao } from './leitor.ts'
import { nomeDoProjeto } from './projeto.ts'

const ARQUIVO_CACHE = 'cursor-v1.json'
const VERSAO_CACHE = 2
let cache: Cache<Record<string, never>> | null = null

export function lerMetaCursor(texto: string, caminho: string, arq: EstadoArquivo<Record<string, never>>): void {
  const m = JSON.parse(texto)
  if (!m || typeof m !== 'object' || (!m.cwd && !m.title && !m.createdAtMs)) throw new Error('Metadados Cursor inválidos')
  const id = basename(dirname(caminho))
  const s: Sessao = { id, f: 'cursor', titulo: typeof m.title === 'string' ? m.title.slice(0, 120) : '', p: nomeDoProjeto(m.cwd), b: '', ts: [], tokensDisponiveis: false }
  for (const valor of [m.createdAtMs, m.updatedAtMs]) { const t = horario(valor); if (t) registrarAtividade(s, t) }
  arq.sessoes[id] = s
}

export function lerTranscricaoCursor(texto: string, caminho: string, metadados: Map<string, Sessao>, arq: EstadoArquivo<Record<string, never>>): void {
  const pai = basename(dirname(caminho))
  const idArquivo = basename(caminho, '.jsonl')
  let id = pai === 'agent-transcripts' ? idArquivo : pai
  const linhas: any[] = []
  const completo = texto.endsWith('\n') ? texto : texto.slice(0, texto.lastIndexOf('\n') + 1)
  for (const linha of completo.split('\n')) {
    if (!linha.trim()) continue
    const r = JSON.parse(linha)
    linhas.push(r)
    if (r.type === 'system' && r.session_id) id = String(r.session_id)
  }
  const meta = metadados.get(id)
  const s: Sessao = { id, f: 'cursor', titulo: meta?.titulo ?? '', p: meta?.p ?? '(sem pasta)', b: '', ts: [], tokensDisponiveis: false }
  arq.sessoes[id] = s
  let modelo = 'cursor'
  const usos = new Map<string, (typeof arq.usos)[number]>()
  for (let i = 0; i < linhas.length; i++) {
    const r = linhas[i]
    if (r.cwd) s.p = nomeDoProjeto(r.cwd)
    if (r.model || r.message?.model) modelo = String(r.model ?? r.message.model)
    const t = horario(r.timestamp ?? r.timestamp_ms)
    const papel = r.role ?? r.message?.role ?? r.type
    if (!['user', 'assistant'].includes(papel)) continue
    if (!s.titulo && papel === 'user') {
      const titulo = extrairTituloPrompt(r.message?.content ?? r.content)
      if (titulo) s.titulo = titulo
    }
    if (!t) continue
    registrarAtividade(s, t)
    const uso = r.message?.usage ?? r.usage
    if (papel !== 'assistant' || !uso || typeof uso.input_tokens !== 'number' || typeof uso.output_tokens !== 'number') continue
    const entrada = numero(uso.input_tokens)
    const cacheado = Math.min(entrada, numero(uso.cached_input_tokens))
    const k = `cursor:${id}:${r.message?.id ?? r.id ?? i}`
    s.tokensDisponiveis = true
    usos.set(k, { k, t, f: 'cursor', p: s.p, m: modelo, s: id, u: [entrada - cacheado, numero(uso.output_tokens), 0, 0, cacheado] })
  }
  arq.usos.push(...usos.values())
  // Sem horário no transcript, usa somente as datas explícitas dos metadados, nunca mtime.
  if (!s.ts.length && meta) s.ts = [...meta.ts]
}

export function coletarCursor(pastas: string[], opcoes?: { usarCache?: boolean }): Cache<Record<string, never>> {
  const persistir = opcoes?.usarCache !== false
  const alvo: Cache<Record<string, never>> = persistir
    ? (cache ?? (cache = carregarCache(ARQUIVO_CACHE, VERSAO_CACHE)))
    : { versao: VERSAO_CACHE, arquivos: {} }
  let mudou = false
  for (const pasta of pastas) {
    const metadados = new Map<string, Sessao>()
    for (const caminho of listarArquivos(join(pasta, 'chats'), (nome) => nome === 'meta.json')) {
      mudou = atualizarDocumento(alvo, caminho, (texto, arq) => lerMetaCursor(texto, caminho, arq)) || mudou
      for (const s of Object.values(alvo.arquivos[caminho]?.sessoes ?? {})) metadados.set(s.id, s)
    }
    for (const caminho of listarArquivos(join(pasta, 'projects'), (nome) => nome.endsWith('.jsonl'))) {
      if (!caminho.split(/[\\/]/).includes('agent-transcripts')) continue
      const pai = basename(dirname(caminho))
      const id = pai === 'agent-transcripts' ? basename(caminho, '.jsonl') : pai
      const meta = metadados.get(id)
      const assinatura = meta ? JSON.stringify([meta.p, meta.titulo, meta.ts]) : ''
      mudou = atualizarDocumento(alvo, caminho, (texto, arq) => lerTranscricaoCursor(texto, caminho, metadados, arq), assinatura) || mudou
    }
  }
  if (mudou && persistir) salvarCache(ARQUIVO_CACHE, alvo)
  return alvo
}
