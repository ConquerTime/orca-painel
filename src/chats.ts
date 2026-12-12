// Chats abertos: os agentes que estão em terminais e sessões estruturadas do Orca, agrupados pela
// pasta (repositório). O estado vem dos eventos `agent.status.changed`; títulos ausentes são
// enriquecidos via APIs do host (`agents.list`, `agent.listSessions`, `terminal.list`) e, para
// sessões estruturadas do Orca sem título no evento, pela leitura somente-leitura do nome da
// conversa em `agent-session-domain.db`. No Linux, os processos de agente confirmam quais chats
// seguem abertos.
import { existsSync, readlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import type { OrcaWorkerApi, PluginEvents } from 'orca/worker'
import { nomeDoProjeto } from './coleta/projeto.ts'
import type { Chat, Chats, EstadoChat } from './protocol.ts'
import { LINUX, camposStat, listarPids } from './sistema/util.ts'

type Agente = {
  workspaceId: string
  terminalId: string | null
  sessionId?: string | null
  titulo: string | null
  estado: EstadoChat
  desde: number
  visto: number
  resposta?: string | null
}
type Workspace = { id: string; kind: 'worktree' | 'folder'; name: string; path: string; branch: string | null; hostId?: string | null }

type SqliteModule = {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => {
    prepare(sql: string): { all(...params: unknown[]): Record<string, unknown>[] }
    close(): void
  }
}

const AGENTES = /^(claude|codex|opencode|gemini|aider|cursor-agent|goose|amp|qwen|copilot|agy)$/i
const CHAVE = 'chatsAgentes'
/** Um chat recém-ouvido não é removido por falta de processo (o agente pode estar subindo). */
const CARENCIA_MS = 90_000
/** Intervalo mínimo para reconsultar títulos já preenchidos (ex.: conversa renomeada no Orca). */
const REVALIDAR_TITULO_MS = 15_000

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

export function normalizarTituloChat(valor: unknown): string | null {
  if (typeof valor !== 'string') return null
  const limpo = valor.replace(/\s+/g, ' ').trim()
  if (!limpo) return null
  return limpo.length > 120 ? limpo.slice(0, 120) : limpo
}

export function ehWorkspaceLocal(w: { hostId?: string | null }): boolean {
  return !w.hostId || w.hostId === 'local'
}

export function resolverWorkspaceIdEvento(p: { workspaceId: string | null; workspaceListId?: string }): string | null {
  return p.workspaceListId || p.workspaceId || null
}

/** Extrai o session_id do Orca de um paneKey de sessão estruturada (`structured-agent-session-<id>:...`). */
export function extrairIdSessaoEstruturada(paneKey: string): string | null {
  const m = paneKey.match(/^structured-agent-session[-:]([^:]+)/)
  return m?.[1]?.trim() || null
}

export function caminhoBancoSessoesOrca(plataforma = process.platform, home = homedir(), env = process.env): string {
  if (plataforma === 'darwin') return join(home, 'Library', 'Application Support', 'orca', 'agent-session-domain.db')
  if (plataforma === 'win32') return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'orca', 'agent-session-domain.db')
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'orca', 'agent-session-domain.db')
}

/**
 * Lê apenas os campos de título (`conversationName` e `providerConversationTitle.title`) das
 * sessões estruturadas do Orca em modo somente-leitura, sem ler mensagens nem credenciais.
 */
export function lerTitulosSessoesOrca(ids: Iterable<string>, caminhoDb = caminhoBancoSessoesOrca()): Map<string, string> {
  const mapa = new Map<string, string>()
  const unicos = [...new Set([...ids].filter((id): id is string => typeof id === 'string' && id.trim().length > 0))]
  if (!unicos.length || !caminhoDb || !existsSync(caminhoDb)) return mapa
  const sqlite = obterSqlite()
  if (!sqlite) return mapa
  let db: InstanceType<SqliteModule['DatabaseSync']> | null = null
  try {
    db = new sqlite.DatabaseSync(caminhoDb, { readOnly: true })
    const TAM_LOTE = 200
    for (let i = 0; i < unicos.length; i += TAM_LOTE) {
      const lote = unicos.slice(i, i + TAM_LOTE)
      const placeholders = lote.map(() => '?').join(',')
      const linhas = db
        .prepare(
          `SELECT session_id,
                  json_extract(record_json, '$.conversationName') AS conversation_name,
                  json_extract(record_json, '$.conversationNameSource') AS name_source,
                  json_extract(record_json, '$.providerConversationTitle.title') AS provider_title
           FROM agent_session_records
           WHERE session_id IN (${placeholders})`
        )
        .all(...lote)
      for (const linha of linhas) {
        const id = typeof linha.session_id === 'string' ? linha.session_id : ''
        if (!id) continue
        const nome = normalizarTituloChat(linha.conversation_name)
        const prov = normalizarTituloChat(linha.provider_title)
        const titulo = linha.name_source === 'user' ? (nome ?? prov) : (prov ?? nome)
        if (titulo) mapa.set(id, titulo)
      }
    }
  } catch {
    // banco ausente, bloqueado ou esquema incompatível: ignora
  } finally {
    try {
      db?.close()
    } catch {
      // ignora erro ao fechar
    }
  }
  return mapa
}

function encontrarWorkspace(
  workspaceId: string,
  porId: Map<string, Workspace>,
  porCaminho: Map<string, Workspace>
): Workspace | undefined {
  const direto = porId.get(workspaceId)
  if (direto) return direto
  const sepIdx = workspaceId.indexOf('::')
  if (sepIdx >= 0) {
    const caminho = workspaceId.slice(sepIdx + 2)
    if (caminho) return porCaminho.get(caminho)
  }
  return undefined
}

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
  /** Caminho opcional do banco local de sessões do Orca (usado em testes). */
  caminhoBancoSessoes?: string
}

export function iniciarChats(orca: OrcaWorkerApi, opcoes: OpcoesChats) {
  const agentes = new Map<string, Agente>()
  let workspaces: Workspace[] = []
  let lidoEm = 0
  let titulosConsultadosEm = 0
  let gravarTimer: ReturnType<typeof setTimeout> | null = null
  const caminhoDb = opcoes.caminhoBancoSessoes

  const gravar = () => {
    if (gravarTimer) return
    gravarTimer = setTimeout(() => {
      gravarTimer = null
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      void orca.storage.set(CHAVE, Object.fromEntries(agentes) as any).catch(() => undefined)
    }, 2000)
  }

  const avisarPanel = () => orca.panels.post('chats.mudou', null)

  const pronto = (async () => {
    const salvo = (await orca.storage.get(CHAVE).catch(() => null)) as Record<string, Agente> | null
    if (salvo) for (const [k, a] of Object.entries(salvo)) if (!agentes.has(k)) agentes.set(k, a)
  })()

  const lerWorkspaces = async (): Promise<Workspace[]> => {
    if (Date.now() - lidoEm < 10_000) return workspaces
    try {
      const r = await orca.host.call('workspace.list')
      workspaces = r.workspaces.filter(ehWorkspaceLocal)
      lidoEm = Date.now()
    } catch (e) {
      orca.log(`workspace.list falhou: ${e}`)
    }
    return workspaces
  }

  /**
   * Preenche títulos ausentes (e revalida sessões estruturadas periodicamente) usando as APIs do
   * host (`agents.list`, `agent.listSessions`, `terminal.list`) e, em último caso, o nome da
   * conversa em `agent-session-domain.db`.
   */
  const enriquecerTitulos = async (
    alvo: [string, Agente][],
    porId: Map<string, Workspace>,
    porCaminho: Map<string, Workspace>,
    forcar = false
  ): Promise<boolean> => {
    if (!alvo.length) return false
    const agora = Date.now()
    const semTitulo = alvo.filter(([, a]) => !normalizarTituloChat(a.titulo))
    const revalidar = forcar || agora - titulosConsultadosEm >= REVALIDAR_TITULO_MS
    if (!semTitulo.length && !revalidar) return false

    let mudou = false
    const atualizar = (a: Agente, candidato: unknown) => {
      const limpo = normalizarTituloChat(candidato)
      if (!limpo || limpo === a.titulo) return
      a.titulo = limpo
      mudou = true
    }

    // 1) Consulta APIs do host apenas para workspaces que têm chats sem título.
    if (semTitulo.length) {
      const porWorkspace = new Map<string, [string, Agente][]>()
      for (const par of semTitulo) {
        const ws = encontrarWorkspace(par[1].workspaceId, porId, porCaminho)
        const wsId = ws?.id ?? par[1].workspaceId
        const lista = porWorkspace.get(wsId) ?? []
        lista.push(par)
        porWorkspace.set(wsId, lista)
      }

      const podeAgents = orca.host.has('agents.list')
      const podeSessions = orca.host.has('agent.listSessions')
      const podeTerminais = orca.host.has('terminal.list')

      for (const [wsId, pares] of porWorkspace) {
        if (podeAgents) {
          try {
            const { agents } = await orca.host.call('agents.list', { workspaceId: wsId })
            for (const [, a] of pares) {
              if (a.titulo) continue
              const achado =
                (a.terminalId ? agents.find((x) => x.terminalId === a.terminalId) : undefined) ??
                (a.sessionId ? agents.find((x) => x.sessionId === a.sessionId) : undefined) ??
                (agents.length === 1 && pares.length === 1 ? agents[0] : undefined)
              if (!achado) continue
              if (!a.sessionId && achado.sessionId) {
                a.sessionId = achado.sessionId
                mudou = true
              }
              atualizar(a, achado.title ?? achado.task?.title)
            }
          } catch {
            // host antigo sem suporte a workspaceId ou workspace indisponível
          }
        }

        const precisamSessao = pares.filter(([, a]) => !a.titulo && a.sessionId)
        if (podeSessions && precisamSessao.length) {
          try {
            const { sessions } = await orca.host.call('agent.listSessions', { workspaceId: wsId, limit: 50 })
            const porSessao = new Map(sessions.map((s) => [s.sessionId, s.title]))
            for (const [, a] of precisamSessao) {
              if (a.sessionId) atualizar(a, porSessao.get(a.sessionId))
            }
          } catch {
            // ignora se agent.listSessions não estiver disponível
          }
        }

        const precisamTerminal = pares.filter(([, a]) => !a.titulo && a.terminalId)
        if (podeTerminais && precisamTerminal.length) {
          try {
            const { terminals } = await orca.host.call('terminal.list', { workspaceId: wsId })
            const porTerminal = new Map(terminals.map((t) => [t.id, t.title]))
            for (const [, a] of precisamTerminal) {
              if (a.terminalId) atualizar(a, porTerminal.get(a.terminalId))
            }
          } catch {
            // ignora se terminal.list não estiver disponível
          }
        }
      }
    }

    // 2) Fallback para sessões estruturadas do Orca (`structured-agent-session-<id>:...`).
    const paresBanco = alvo.filter(([k, a]) => !normalizarTituloChat(a.titulo) || (revalidar && !!extrairIdSessaoEstruturada(k)))
    const idsBanco: string[] = []
    for (const [k, a] of paresBanco) {
      const id = extrairIdSessaoEstruturada(k) ?? a.sessionId ?? null
      if (id) idsBanco.push(id)
    }
    if (idsBanco.length) {
      const titulosDb = lerTitulosSessoesOrca(idsBanco, caminhoDb)
      for (const [k, a] of paresBanco) {
        const id = extrairIdSessaoEstruturada(k) ?? a.sessionId ?? null
        if (!id) continue
        const tituloDb = titulosDb.get(id)
        if (tituloDb) atualizar(a, tituloDb)
      }
      if (revalidar) titulosConsultadosEm = agora
    }

    if (mudou) gravar()
    return mudou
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
    const workspaceId = resolverWorkspaceIdEvento(p)
    if (!workspaceId) return
    const bruto = p.mainAgent?.state ?? p.state
    const estado = estadoDe(bruto)
    const antes = agentes.get(p.paneKey)
    const agente: Agente = {
      workspaceId,
      terminalId: p.terminalId ?? antes?.terminalId ?? null,
      sessionId: p.sessionId ?? antes?.sessionId ?? null,
      titulo: normalizarTituloChat(p.title) ?? antes?.titulo ?? null,
      estado,
      desde: antes?.estado === estado ? antes.desde : (p.mainAgent?.stateStartedAt ?? p.receivedAt ?? Date.now()),
      visto: Date.now(),
      resposta: antes?.estado === estado ? antes.resposta : null
    }
    agentes.set(p.paneKey, agente)
    if (!agente.titulo) {
      const lista = await lerWorkspaces()
      const porId = new Map(lista.map((w) => [w.id, w]))
      const porCaminho = new Map(lista.map((w) => [w.path, w]))
      await enriquecerTitulos([[p.paneKey, agente]], porId, porCaminho)
    }
    gravar()
    avisarPanel()
    contar()
    if (estado !== 'esperando' || antes?.estado === 'esperando') return
    agente.resposta = await lerResposta(agente)
    if (agentes.get(p.paneKey) !== agente) return
    gravar()
    avisarPanel()
    if (antes && antes.estado === 'trabalhando' && (await opcoes.querAviso())) {
      const lista = await lerWorkspaces()
      const porId = new Map(lista.map((w) => [w.id, w]))
      const porCaminho = new Map(lista.map((w) => [w.path, w]))
      const ws = encontrarWorkspace(workspaceId, porId, porCaminho)
      const tx = opcoes.textos()
      opcoes.avisar(`${tx.esperando}: ${ws ? nomeDoProjeto(ws.path) : ''}`.trim(), agente.resposta ?? agente.titulo ?? tx.chatSemTitulo)
    }
  })

  orca.events.on('workspace.removed', ({ workspaceId, workspaceListId, path }) => {
    for (const [k, a] of agentes) {
      if (
        a.workspaceId === workspaceId ||
        (workspaceListId && a.workspaceId === workspaceListId) ||
        (path && a.workspaceId.endsWith(`::${path}`))
      ) {
        agentes.delete(k)
      }
    }
    lidoEm = 0
    gravar()
    avisarPanel()
    contar()
  })

  orca.events.on('workspace.created', () => {
    lidoEm = 0
  })

  const obter = async (): Promise<Chats> => {
    await pronto
    const lista = await lerWorkspaces()
    const porId = new Map(lista.map((w) => [w.id, w]))
    const porCaminho = new Map(lista.map((w) => [w.path, w]))
    const pastas = pastasComAgente()
    const agora = Date.now()
    // apaga os chats cujo workspace sumiu ou que não têm mais processo de agente na pasta
    for (const [k, a] of agentes) {
      const ws = encontrarWorkspace(a.workspaceId, porId, porCaminho)
      const semProcesso = pastas && ws && agora - a.visto > CARENCIA_MS && !pastas.some((p) => dentro(p, ws.path))
      if ((lista.length && !ws) || semProcesso) {
        agentes.delete(k)
        gravar()
      }
    }
    const ativos: [string, Agente, Workspace][] = []
    for (const [k, a] of agentes) {
      const ws = encontrarWorkspace(a.workspaceId, porId, porCaminho)
      if (!ws) continue
      ativos.push([k, a, ws])
    }
    await enriquecerTitulos(
      ativos.map(([k, a]) => [k, a]),
      porId,
      porCaminho
    )
    const chats: Chat[] = []
    const usados = new Map<string, number>()
    for (const [k, a, ws] of ativos) {
      usados.set(ws.id, (usados.get(ws.id) ?? 0) + 1)
      chats.push({
        id: k,
        workspaceId: ws.id,
        terminalId: a.terminalId,
        titulo: a.titulo,
        estado: a.estado,
        desde: a.desde,
        resposta: a.estado === 'esperando' ? (a.resposta ?? null) : null
      })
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
  const inicioTimer = setTimeout(() => void obter().catch(() => contar()), 3000)

  return {
    irParaProximo,
    parar: () => {
      clearInterval(conferir)
      clearTimeout(inicioTimer)
      if (gravarTimer) {
        clearTimeout(gravarTimer)
        gravarTimer = null
      }
    }
  }
}
