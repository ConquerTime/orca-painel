import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  ehWorkspaceLocal,
  extrairIdSessaoEstruturada,
  iniciarChats,
  lerTitulosSessoesOrca,
  normalizarTituloChat,
  resolverWorkspaceIdEvento
} from '../src/chats.ts'

const raizRepo = dirname(dirname(fileURLToPath(import.meta.url)))

function criarBancoSessoes(dir: string, registros: Array<{ id: string; record: Record<string, unknown> }>): string {
  const sqlite = (process as unknown as { getBuiltinModule?: (id: string) => any }).getBuiltinModule?.('node:sqlite')
  const { DatabaseSync } = sqlite
  const caminho = join(dir, 'agent-session-domain.db')
  const db = new DatabaseSync(caminho)
  db.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT)')
  const ins = db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
  for (const r of registros) ins.run(r.id, JSON.stringify(r.record))
  db.close()
  return caminho
}

function criarMockOrca(config: {
  storageInicial?: Record<string, unknown>
  workspaces?: Array<{ id: string; kind: 'worktree' | 'folder'; name: string; path: string; branch: string | null; hostId: string | null }>
  agentsByWs?: Record<string, Array<{ terminalId: string | null; title: string | null; agent: string | null; state: 'working' | 'blocked' | 'waiting' | 'done'; stateStartedAt: number; sessionId?: string | null; task?: { title: string } | null }>>
  sessionsByWs?: Record<string, Array<{ sessionId: string; agent: string; title: string; workspaceId: string | null; hostId: string; branch: string | null; createdAt: number | null; updatedAt: number; messageCount: number; totalTokens: number; running: boolean }>>
  terminalsByWs?: Record<string, Array<{ id: string; title?: string }>>
}) {
  const eventos = new Map<string, Array<(payload: any) => void | Promise<void>>>()
  const handlers = new Map<string, (input: any) => any>()
  const storage = new Map<string, unknown>(Object.entries(config.storageInicial ?? {}))
  const metodos = new Set<string>(['workspace.list', 'workspace.open'])
  if (config.agentsByWs) metodos.add('agents.list')
  if (config.sessionsByWs) metodos.add('agent.listSessions')
  if (config.terminalsByWs) metodos.add('terminal.list')

  const orca = {
    api: { major: 1, minor: 10 },
    log: () => undefined,
    storage: {
      get: async (k: string) => storage.get(k) ?? null,
      set: async (k: string, v: unknown) => {
        storage.set(k, v)
      }
    },
    events: {
      on: (nome: string, fn: (payload: any) => void | Promise<void>) => {
        const lista = eventos.get(nome) ?? []
        lista.push(fn)
        eventos.set(nome, lista)
        return { dispose: () => undefined }
      }
    },
    panels: {
      handle: (nome: string, fn: (input: any) => any) => {
        handlers.set(nome, fn)
        return { dispose: () => undefined }
      },
      post: () => undefined
    },
    host: {
      has: (metodo: string) => metodos.has(metodo),
      call: async (metodo: string, params?: any) => {
        if (metodo === 'workspace.list') return { workspaces: config.workspaces ?? [], truncated: false }
        if (metodo === 'agents.list') return { agents: config.agentsByWs?.[params?.workspaceId] ?? [] }
        if (metodo === 'agent.listSessions') return { sessions: config.sessionsByWs?.[params?.workspaceId] ?? [], truncated: false }
        if (metodo === 'terminal.list') return { terminals: config.terminalsByWs?.[params?.workspaceId] ?? [], truncated: false }
        if (metodo === 'workspace.open') return { opened: true }
        throw new Error(`Método não suportado: ${metodo}`)
      }
    }
  } as unknown as OrcaWorkerApi

  return {
    orca,
    emitir: async (nome: string, payload: unknown) => {
      for (const fn of eventos.get(nome) ?? []) await fn(payload)
    },
    pedir: async <T = any>(nome: string, input?: unknown): Promise<T> => handlers.get(nome)!(input)
  }
}

test('helpers de chat extraem ID de sessão estruturada, normalizam títulos e filtram workspaces locais', () => {
  assert.equal(extrairIdSessaoEstruturada('structured-agent-session-11111111-2222-3333-4444-555555555555:aaaa-bbbb'), '11111111-2222-3333-4444-555555555555')
  assert.equal(extrairIdSessaoEstruturada('structured-agent-session:sess-42'), 'sess-42')
  assert.equal(extrairIdSessaoEstruturada('terminal-pane-1'), null)

  assert.equal(normalizarTituloChat('  Revisar   layout \n principal '), 'Revisar layout principal')
  assert.equal(normalizarTituloChat('   '), null)
  assert.equal(normalizarTituloChat(null), null)

  assert.equal(ehWorkspaceLocal({ hostId: null }), true)
  assert.equal(ehWorkspaceLocal({ hostId: 'local' }), true)
  assert.equal(ehWorkspaceLocal({ hostId: 'ssh:dev-box' }), false)
  assert.equal(ehWorkspaceLocal({ hostId: 'runtime:container-1' }), false)

  assert.equal(resolverWorkspaceIdEvento({ workspaceId: 'raw::/repo', workspaceListId: 'ws-list-1' }), 'ws-list-1')
  assert.equal(resolverWorkspaceIdEvento({ workspaceId: 'folder:1' }), 'folder:1')
  assert.equal(resolverWorkspaceIdEvento({ workspaceId: null }), null)
})

test('lerTitulosSessoesOrca respeita prioridade de título e trata banco ausente/corrompido com segurança', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-chats-db-'))
  try {
    assert.equal(lerTitulosSessoesOrca(['s1'], join(dir, 'inexistente.db')).size, 0)
    const corrupto = join(dir, 'corrupto.db')
    writeFileSync(corrupto, 'invalido')
    assert.equal(lerTitulosSessoesOrca(['s1'], corrupto).size, 0)

    const caminho = criarBancoSessoes(dir, [
      {
        id: 'sess-user',
        record: {
          conversationName: 'Título renomeado pelo usuário',
          conversationNameSource: 'user',
          providerConversationTitle: { providerSessionId: 'p1', title: 'Título automático do provedor' }
        }
      },
      {
        id: 'sess-provider',
        record: {
          conversationName: 'Nome inicial curto',
          conversationNameSource: null,
          providerConversationTitle: { providerSessionId: 'p2', title: 'Título detalhado do provedor' }
        }
      },
      {
        id: 'sess-conv-only',
        record: {
          conversationName: 'Ajustar ordem dos blocos',
          conversationNameSource: null
        }
      }
    ])

    const titulos = lerTitulosSessoesOrca(['sess-user', 'sess-provider', 'sess-conv-only', 'sess-inexistente'], caminho)
    assert.equal(titulos.get('sess-user'), 'Título renomeado pelo usuário')
    assert.equal(titulos.get('sess-provider'), 'Título detalhado do provedor')
    assert.equal(titulos.get('sess-conv-only'), 'Ajustar ordem dos blocos')
    assert.equal(titulos.has('sess-inexistente'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('iniciarChats resolve títulos faltantes via banco estruturado, agents.list, agent.listSessions e terminal.list', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-chats-live-'))
  try {
    const caminhoDb = criarBancoSessoes(dir, [
      {
        id: 'struct-persisted',
        record: {
          conversationName: 'Sessão estruturada salva',
          conversationNameSource: 'user'
        }
      },
      {
        id: 'struct-event',
        record: {
          conversationName: 'Fallback curto',
          providerConversationTitle: { title: 'Investigação de títulos ausentes' }
        }
      }
    ])

    const mock = criarMockOrca({
      storageInicial: {
        chatsAgentes: {
          'structured-agent-session-struct-persisted:run-1': {
            workspaceId: 'ws-folder',
            terminalId: null,
            titulo: null,
            estado: 'concluido',
            desde: 1_700_000_000_000,
            visto: Date.now()
          },
          'pane-legacy-path': {
            workspaceId: 'legacy-id::/dev/app',
            terminalId: 'term-legacy',
            titulo: null,
            estado: 'trabalhando',
            desde: 1_700_000_000_000,
            visto: Date.now()
          }
        }
      },
      workspaces: [
        { id: 'ws-folder', kind: 'folder', name: 'projeto-pasta', path: '/dev/pasta', branch: null, hostId: null },
        { id: 'ws-worktree', kind: 'worktree', name: 'feature-x', path: '/dev/app', branch: 'feat/x', hostId: 'local' },
        { id: 'ws-ssh', kind: 'worktree', name: 'remoto', path: '/srv/app', branch: 'main', hostId: 'ssh:box' }
      ],
      agentsByWs: {
        'ws-worktree': [
          { terminalId: 'term-agent', title: null, agent: 'claude', state: 'working', stateStartedAt: 1000, sessionId: 'sid-1', task: { title: 'Tarefa do agente' } },
          { terminalId: 'term-sess', title: null, agent: 'codex', state: 'waiting', stateStartedAt: 2000, sessionId: 'sid-2', task: null },
          { terminalId: 'term-legacy', title: null, agent: 'gemini', state: 'working', stateStartedAt: 3000, sessionId: null, task: null }
        ]
      },
      sessionsByWs: {
        'ws-worktree': [
          { sessionId: 'sid-2', agent: 'codex', title: 'Título vindo do histórico do Orca', workspaceId: 'ws-worktree', hostId: 'local', branch: 'feat/x', createdAt: 1000, updatedAt: 2000, messageCount: 4, totalTokens: 500, running: true }
        ]
      },
      terminalsByWs: {
        'ws-worktree': [
          { id: 'term-legacy', title: 'Terminal Gemini Refactor' }
        ]
      }
    })

    const chatsCtrl = iniciarChats(mock.orca, {
      avisar: () => undefined,
      querAviso: async () => false,
      contador: () => undefined,
      textos: () => ({ esperando: 'Waiting', chatSemTitulo: 'Untitled' }),
      caminhoBancoSessoes: caminhoDb
    })

    try {
      await mock.emitir('agent.status.changed', {
        workspaceId: 'raw-id::/dev/pasta',
        workspaceListId: 'ws-folder',
        paneKey: 'structured-agent-session-struct-event:run-2',
        state: 'working',
        receivedAt: Date.now()
      })
      await mock.emitir('agent.status.changed', {
        workspaceId: 'ws-worktree',
        paneKey: 'pane-agent-task',
        terminalId: 'term-agent',
        state: 'working',
        receivedAt: Date.now()
      })
      await mock.emitir('agent.status.changed', {
        workspaceId: 'ws-worktree',
        paneKey: 'pane-session-history',
        terminalId: 'term-sess',
        sessionId: 'sid-2',
        state: 'waiting',
        receivedAt: Date.now()
      })

      const res = await mock.pedir('chats.obter')
      const porId = new Map<string, any>(res.chats.map((c: any) => [c.id, c]))

      assert.equal(porId.get('structured-agent-session-struct-persisted:run-1')?.titulo, 'Sessão estruturada salva')
      assert.equal(porId.get('structured-agent-session-struct-event:run-2')?.titulo, 'Investigação de títulos ausentes')
      assert.equal(porId.get('pane-agent-task')?.titulo, 'Tarefa do agente')
      assert.equal(porId.get('pane-session-history')?.titulo, 'Título vindo do histórico do Orca')
      assert.equal(porId.get('pane-legacy-path')?.titulo, 'Terminal Gemini Refactor')
      assert.equal(porId.get('pane-legacy-path')?.workspaceId, 'ws-worktree')
      assert.equal(res.workspaces.some((w: any) => w.id === 'ws-ssh'), false)
    } finally {
      chatsCtrl.parar()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('layout da aba Trabalho posiciona participacaoProjeto no final da seção resumo (antes da nota)', () => {
  const html = readFileSync(join(raizRepo, 'panel', 'index.html'), 'utf8')
  const secMatch = html.match(/<section data-painel="resumo">([\s\S]*?)<\/section>/)
  assert.ok(secMatch, 'Seção resumo deve existir em panel/index.html')
  const resumo = secMatch[1]

  const idxUsoIA = resumo.indexOf('id="usoIA"')
  const idxCotaAgy = resumo.indexOf('id="blocoCotaAgy"')
  const idxTokensDetalhe = resumo.indexOf('id="tokensDetalhe"')
  const idxDonut = resumo.indexOf('id="donut"')
  const idxBarras = resumo.indexOf('id="barras"')
  const idxUltimas = resumo.indexOf('id="ultimasSessoes"')
  const idxModelos = resumo.indexOf('id="modelos"')
  const idxProjetosIA = resumo.indexOf('id="projetosIA"')
  const idxNota = resumo.indexOf('data-i18n="nota"')

  assert.ok(idxUsoIA > 0 && idxCotaAgy > idxUsoIA)
  assert.ok(idxTokensDetalhe > idxCotaAgy)
  assert.ok(idxDonut > idxTokensDetalhe)
  assert.ok(idxBarras > idxDonut)
  assert.ok(idxUltimas > idxBarras)
  assert.ok(idxModelos > idxUltimas)
  assert.ok(idxProjetosIA > idxModelos, 'participacaoProjeto (#projetosIA) deve aparecer após modelos')
  assert.ok(idxNota > idxProjetosIA, 'nota de rodapé deve permanecer após participacaoProjeto')

  // Garante que todos os 4 idiomas mantêm as chaves usadas pela aba Trabalho e seção各项目用量.
  const i18n = readFileSync(join(raizRepo, 'panel', 'i18n.js'), 'utf8')
  assert.match(i18n, /participacaoProjeto:\s*'各项目用量'/)
  assert.match(i18n, /participacaoProjeto:\s*'Usage by project'/)
  assert.match(i18n, /participacaoProjeto:\s*'Participação por projeto'/)
  assert.match(i18n, /participacaoProjeto:\s*'Uso por proyecto'/)
})
