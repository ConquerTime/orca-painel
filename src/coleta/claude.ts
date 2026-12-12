// Lê as transcrições do Claude Code (<pasta>/projects/**/*.jsonl): uso de tokens por mensagem,
// título das sessões (custom-title, ai-title, primeiro pedido digitado ou agent-name) e horários de atividade.
import { join } from 'node:path'
import { atualizarArquivo, carregarCache, extrairTituloPrompt, listarJsonl, registrarAtividade, salvarCache, type Cache, type Sessao } from './leitor.ts'
import { nomeDoProjeto } from './projeto.ts'

type Estado = Record<string, never>
const ARQUIVO_CACHE = 'claude-v1.json'
const VERSAO_CACHE = 2
let cache: Cache<Estado> | null = null

function pedidoHumano(linha: any): string | null {
  if (linha.isSidechain || linha.isMeta) return null
  const origem = linha.origin?.kind ?? linha.turnOrigin
  if (origem && origem !== 'human' && origem !== 'sdk') return null
  const titulo = extrairTituloPrompt(linha.message?.content)
  return titulo || null
}

function sessaoDe(arq: { sessoes: Record<string, Sessao> }, linha: any): Sessao | null {
  const id = linha.sessionId ?? linha.session_id
  if (!id) return null
  let sessao = arq.sessoes[id]
  if (!sessao) {
    sessao = { id, f: 'claude', titulo: '', p: nomeDoProjeto(linha.cwd), b: '', ts: [] }
    arq.sessoes[id] = sessao
  }
  if (linha.cwd && sessao.p === '(sem pasta)') sessao.p = nomeDoProjeto(linha.cwd)
  if (linha.gitBranch && linha.gitBranch !== 'HEAD') sessao.b = linha.gitBranch
  return sessao
}

export function coletarClaude(pastas: string[], opcoes?: { usarCache?: boolean }): Cache<Estado> {
  const persistir = opcoes?.usarCache !== false
  const alvo: Cache<Estado> = persistir
    ? (cache ?? (cache = carregarCache<Estado>(ARQUIVO_CACHE, VERSAO_CACHE)))
    : { versao: VERSAO_CACHE, arquivos: {} }
  let mudou = false
  for (const pasta of pastas) {
    for (const caminho of listarJsonl(join(pasta, 'projects'))) {
      mudou =
        atualizarArquivo(alvo, caminho, () => ({}), (linha, arq) => {
          const t = linha.timestamp ? Date.parse(linha.timestamp) : NaN
          const sessao = sessaoDe(arq, linha)
          if (linha.type === 'custom-title' && sessao && typeof linha.customTitle === 'string' && linha.customTitle.trim()) {
            sessao.titulo = linha.customTitle.replace(/\s+/g, ' ').trim().slice(0, 120)
            return
          }
          if (linha.type === 'ai-title' && sessao && typeof linha.aiTitle === 'string' && linha.aiTitle.trim()) {
            sessao.titulo = linha.aiTitle.replace(/\s+/g, ' ').trim().slice(0, 120)
            return
          }
          if (linha.type === 'agent-name' && sessao && !sessao.titulo && typeof linha.agentName === 'string' && linha.agentName.trim()) {
            sessao.titulo = linha.agentName.replace(/\s+/g, ' ').trim().slice(0, 120)
            return
          }
          if (Number.isNaN(t) || !sessao) return
          if (linha.type === 'user') {
            const pedido = pedidoHumano(linha)
            if (pedido) {
              registrarAtividade(sessao, t)
              if (!sessao.titulo) sessao.titulo = pedido
            }
            return
          }
          if (linha.type !== 'assistant') return
          const msg = linha.message
          const uso = msg?.usage
          registrarAtividade(sessao, t)
          if (!uso || !msg.model || msg.model === '<synthetic>') return
          const criacao = uso.cache_creation ?? {}
          const escrita1h = Number(criacao.ephemeral_1h_input_tokens ?? 0)
          const escritaTotal = Number(uso.cache_creation_input_tokens ?? 0)
          arq.usos.push({
            k: `${msg.id ?? ''}:${linha.requestId ?? linha.uuid ?? ''}`,
            t,
            f: 'claude',
            p: nomeDoProjeto(linha.cwd),
            m: String(msg.model),
            s: sessao.id,
            u: [
              Number(uso.input_tokens ?? 0),
              Number(uso.output_tokens ?? 0),
              Math.max(0, escritaTotal - escrita1h),
              escrita1h,
              Number(uso.cache_read_input_tokens ?? 0)
            ]
          })
        }) || mudou
    }
  }
  // Arquivos apagados continuam no cache de propósito: o Claude Code limpa transcrições antigas,
  // e assim o histórico do painel não some.
  if (mudou && persistir) salvarCache(ARQUIVO_CACHE, alvo)
  return alvo
}
