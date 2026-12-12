// Chats abertos: os agentes que estão em terminais do Orca, agrupados pela pasta (repositório).
// O estado vem dos eventos `agent.status.changed` do Orca; a pasta, de `workspace.list`. No Linux,
// os processos de agente (e o cwd de cada um) confirmam quais chats seguem abertos e mostram os
// que o worker ainda não ouviu desde que ligou.
import { readlinkSync } from 'node:fs'
import { sep } from 'node:path'
import type { OrcaWorkerApi, PluginEvents } from 'orca/worker'
import { nomeDoProjeto } from './coleta/projeto.ts'
import type { Chat, Chats, EstadoChat } from './protocol.ts'
import { LINUX, camposStat, listarPids } from './sistema/util.ts'

type Agente = { workspaceId: string; terminalId: string | null; titulo: string | null; estado: EstadoChat; desde: number; visto: number; resposta?: string | null }
type Workspace = { id: string; kind: 'worktree' | 'folder'; name: string; path: string; branch: string | null }

const AGENTES = /^(claude|codex|opencode|gemini|aider|cursor-agent|goose|amp|qwen|copilot|agy)$/i
const CHAVE = 'chatsAgentes'
/** Um chat recém-ouvido não é removido por falta de processo (o agente pode estar subindo). */
const CARENCIA_MS = 90_000

function estadoDe(s: 'working' | 'blocked' | 'waiting' | 'done'): EstadoChat {
  return s === 'working' ? 'trabalhando' : s === 'done' ? 'concluido' : 'esperando'
}

/** cwd de cada processo de agente em execução (Linux); null quando não dá para saber. */
function pastasComAgente(): string[] | null {
  if (!LINUX) return null
  const pastas: string[] = []
  for (const pid of listarPids()) {
    const st = camposStat(pid)
    if (!st || !AGENTES.test(st.nome)) continue
    try {
      pastas.push(readlinkSync(`/proc/${pid}/cwd`))
    } catch {
      // processo de outro usuário ou que acabou de sair
    }
  }
  return pastas
}

/** Linhas que são moldura da TUI do agente (caixa do prompt, rodapé de atalhos), não resposta. */
const SO_MOLDURA = /^[\s─━│┃╭╮╰╯┌┐└┘├┤┬┴┼═║╔╗╚╝▔▁▏▕▌▐█░▒▓\-_=~·•.*]*$/
const RODAPE = /shortcuts|esc to|interrupt|bypass permissions|accept edits|auto-accept|context left|ctrl\+|shift\+tab|⏎|tokens? used|\? for /i
const PROMPT = /^[│┃▌]?\s*(>|❯|›)\s*/

/**
 * O fim da última resposta do agente a partir do texto do terminal: o último parágrafo antes da
 * caixa de entrada, sem moldura nem rodapé. Melhor esforço; null quando não acha texto.
 */
export function extrairResposta(linhas: string[]): string | null {
  const limpas = linhas.map((l) => l.replace(/^\s*[│┃]\s?/, '').replace(/\s?[│┃]\s*$/, '').trimEnd())
  const coletadas: string[] = []
  for (let i = limpas.length - 1; i >= 0 && coletadas.length < 4; i--) {
    const l = limpas[i]
    const vazia = !l.trim()
    if (vazia || SO_MOLDURA.test(l) || RODAPE.test(l) || PROMPT.test(l)) {
      if (coletadas.length && vazia) break
      continue
    }
    coletadas.unshift(l.trim().replace(/^[⏺●•✻✶✳◆◇▶►-]\s+/, ''))
  }
  const texto = coletadas.join(' ').replace(/\s+/g, ' ').trim()
  if (!texto) return null
  return texto.length > 240 ? `…${texto.slice(-239)}` : texto
}

const dentro = (pasta: string, raiz: string) => pasta === raiz || pasta.startsWith(raiz.endsWith(sep) ? raiz : raiz + sep)

export type OpcoesChats = {
  avisar: (titulo: string, corpo?: string) => void
  querAviso: () => Promise<boolean>
  /** Mostra (ou esconde, com 0) o contador de chats esperando na barra de status. */
  contador: (esperando: number) => void
  textos: () => { esperando: string; chatSemTitulo: string }
}

export function iniciarChats(orca: OrcaWorkerApi, opcoes: OpcoesChats) {
  const agentes = new Map<string, Agente>()
  let workspaces: Workspace[] = []
  let lidoEm = 0
  let gravarTimer: ReturnType<typeof setTimeout> | null = null

  const gravar = () => {
    if (gravarTimer) return
    gravarTimer = setTimeout(() => {
      gravarTimer = null
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      void orca.storage.set(CHAVE, Object.fromEntries(agentes) as any).catch(() => undefined)
    }, 2000)
  }

  const avisarPanel = () => orca.panels.post('chats.mudou', null)

  void (async () => {
    const salvo = (await orca.storage.get(CHAVE).catch(() => null)) as Record<string, Agente> | null
    if (salvo) for (const [k, a] of Object.entries(salvo)) if (!agentes.has(k)) agentes.set(k, a)
  })()

  const lerWorkspaces = async (): Promise<Workspace[]> => {
    if (Date.now() - lidoEm < 10_000) return workspaces
    try {
      const r = await orca.host.call('workspace.list')
      workspaces = r.workspaces.filter((w) => !w.hostId)
      lidoEm = Date.now()
    } catch (e) {
      orca.log(`workspace.list falhou: ${e}`)
    }
    return workspaces
  }

  /** Lê o fim da resposta no terminal do agente; espera um instante para a TUI terminar de desenhar. */
  const lerResposta = async (a: Agente): Promise<string | null> => {
    if (!a.terminalId || !orca.host.has('terminal.read')) return null
    await new Promise((r) => setTimeout(r, 700))
    try {
      const { lines } = await orca.host.call('terminal.read', { terminalId: a.terminalId, maxLines: 80 })
      return extrairResposta(lines)
    } catch {
      return null
    }
  }

  let ultimoContador = -1
  /** Atualiza o contador da barra; sem `total`, conta pelos eventos (a lista completa corrige depois). */
  const contar = (total?: number) => {
    let n = total ?? 0
    if (total === undefined) for (const a of agentes.values()) if (a.estado === 'esperando') n++
    if (n !== ultimoContador) {
      ultimoContador = n
      opcoes.contador(n)
    }
  }

  orca.events.on('agent.status.changed', async (p: PluginEvents['agent.status.changed']) => {
    if (!p.workspaceId) return
    const bruto = p.mainAgent?.state ?? p.state
    const estado = estadoDe(bruto)
    const antes = agentes.get(p.paneKey)
    const agente: Agente = {
      workspaceId: p.workspaceId,
      terminalId: p.terminalId ?? antes?.terminalId ?? null,
      titulo: p.title || antes?.titulo || null,
      estado,
      desde: antes?.estado === estado ? antes.desde : (p.mainAgent?.stateStartedAt ?? p.receivedAt ?? Date.now()),
      visto: Date.now(),
      resposta: antes?.estado === estado ? antes.resposta : null
    }
    agentes.set(p.paneKey, agente)
    gravar()
    avisarPanel()
    contar()
    if (estado !== 'esperando' || antes?.estado === 'esperando') return
    agente.resposta = await lerResposta(agente)
    if (agentes.get(p.paneKey) !== agente) return
    gravar()
    avisarPanel()
    if (antes && antes.estado === 'trabalhando' && (await opcoes.querAviso())) {
      const ws = (await lerWorkspaces()).find((w) => w.id === p.workspaceId)
      const tx = opcoes.textos()
      opcoes.avisar(`${tx.esperando}: ${ws ? nomeDoProjeto(ws.path) : ''}`.trim(), agente.resposta ?? agente.titulo ?? tx.chatSemTitulo)
    }
  })

  orca.events.on('workspace.removed', ({ workspaceId }) => {
    for (const [k, a] of agentes) if (a.workspaceId === workspaceId) agentes.delete(k)
    lidoEm = 0
    gravar()
    avisarPanel()
    contar()
  })

  orca.events.on('workspace.created', () => {
    lidoEm = 0
  })

  const obter = async (): Promise<Chats> => {
    const lista = await lerWorkspaces()
    const porId = new Map(lista.map((w) => [w.id, w]))
    const pastas = pastasComAgente()
    const agora = Date.now()
    // apaga os chats cujo workspace sumiu ou que não têm mais processo de agente na pasta
    for (const [k, a] of agentes) {
      const ws = porId.get(a.workspaceId)
      const semProcesso = pastas && ws && agora - a.visto > CARENCIA_MS && !pastas.some((p) => dentro(p, ws.path))
      if ((lista.length && !ws) || semProcesso) {
        agentes.delete(k)
        gravar()
      }
    }
    const chats: Chat[] = []
    const usados = new Map<string, number>()
    for (const [k, a] of agentes) {
      const ws = porId.get(a.workspaceId)
      if (!ws) continue
      usados.set(ws.id, (usados.get(ws.id) ?? 0) + 1)
      chats.push({ id: k, workspaceId: ws.id, terminalId: a.terminalId, titulo: a.titulo, estado: a.estado, desde: a.desde, resposta: a.estado === 'esperando' ? (a.resposta ?? null) : null })
    }
    // processos de agente em pastas de onde o worker ainda não ouviu nenhum evento
    if (pastas) {
      const ordem = [...lista].sort((a, b) => b.path.length - a.path.length)
      const sobra = new Map<string, number>()
      for (const p of pastas) {
        const ws = ordem.find((w) => dentro(p, w.path))
        if (ws) sobra.set(ws.id, (sobra.get(ws.id) ?? 0) + 1)
      }
      for (const [id, n] of sobra) {
        if (usados.has(id)) continue
        for (let i = 0; i < n; i++) chats.push({ id: `proc:${id}:${i}`, workspaceId: id, terminalId: null, titulo: null, estado: 'aberto', desde: null, resposta: null })
      }
    }
    contar(chats.filter((c) => c.estado === 'esperando').length)
    const ids = new Set(chats.map((c) => c.workspaceId))
    const pastaDe = (w: Workspace) => (w.kind === 'folder' ? w.name : nomeDoProjeto(w.path))
    const comChat = lista.filter((w) => ids.has(w.id))
    const todasPastas = new Set(lista.map(pastaDe))
    return {
      workspaces: comChat.map((w) => ({ id: w.id, nome: w.name, pasta: pastaDe(w), branch: w.branch, tipo: w.kind })),
      chats,
      podeAbrir: orca.host.has('workspace.open'),
      semChat: todasPastas.size - new Set(comChat.map(pastaDe)).size
    }
  }

  /** Vai ao terminal do chat; sem terminal conhecido (ou num Orca antigo), abre o workspace. */
  const irPara = async (workspaceId: string, terminalId?: string | null) => {
    if (terminalId && orca.host.has('terminal.focus')) {
      try {
        const { focused } = await orca.host.call('terminal.focus', { terminalId })
        if (focused) return
      } catch {
        // terminal fechado: cai para o workspace
      }
    }
    await orca.host.call('workspace.open', { workspaceId })
  }

  // Próximo chat esperando: do que espera há mais tempo ao mais novo, em rodízio a cada chamada.
  let ultimoIdo: string | null = null
  const irParaProximo = async () => {
    const { chats } = await obter()
    const fila = chats.filter((c) => c.estado === 'esperando').sort((a, b) => (a.desde ?? 0) - (b.desde ?? 0))
    if (!fila.length) return
    const i = fila.findIndex((c) => c.id === ultimoIdo)
    const alvo = fila[(i + 1) % fila.length]
    ultimoIdo = alvo.id
    await irPara(alvo.workspaceId, alvo.terminalId)
  }

  // Com chat esperando, confere de tempos em tempos se ele ainda existe, para o contador da barra não mentir.
  const conferir = setInterval(() => {
    if (ultimoContador > 0) void obter().catch(() => undefined)
  }, 30_000)

  orca.panels.handle('chats.obter', obter)
  orca.panels.handle('chats.abrir', async ({ workspaceId, terminalId }) => {
    await irPara(workspaceId, terminalId)
    return { ok: true }
  })

  // contador inicial, com o que ficou salvo da última vez
  setTimeout(() => void obter().catch(() => contar()), 3000)

  return { irParaProximo, parar: () => clearInterval(conferir) }
}
