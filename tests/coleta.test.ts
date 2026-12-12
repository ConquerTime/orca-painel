import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  coletarAntigravity,
  descobrirRaizesAntigravity,
  lerMetaBancoAntigravity,
  lerMetaJsonAntigravity,
  lerTranscricaoAntigravity
} from '../src/coleta/antigravity.ts'
import { coletarClaude } from '../src/coleta/claude.ts'
import { coletarCodex } from '../src/coleta/codex.ts'
import { lerGemini } from '../src/coleta/gemini.ts'
import { coletarCursor, lerMetaCursor, lerTranscricaoCursor } from '../src/coleta/cursor.ts'
import { atualizarDocumento, extrairTituloPrompt, reunirColetas, type Cache, type EstadoArquivo, type RegistroUso, type Sessao } from '../src/coleta/leitor.ts'
import { custoEstimado } from '../src/coleta/precos.ts'
import { calcularPeriodo, montarRelatorio } from '../src/relatorio.ts'

const arquivo = (): EstadoArquivo<Record<string, never>> => ({ tamanho: 0, mtime: 0, offset: 0, estado: {}, usos: [], sessoes: {} })
const t = '2026-11-14T12:00:00.000Z'
const meta = { sessionId: 'g1', projectHash: 'hash', startTime: t }
const mensagem = { id: 'm1', type: 'gemini', timestamp: t, model: 'gemini-test', content: [{ text: 'Resposta' }], tokens: { input: 1000, output: 50, cached: 100, thoughts: 10, tool: 20, total: 1080 } }
const jsonl = (...rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n'

test('Gemini JSON separa cache já incluído na entrada e inclui pensamento/ferramentas uma vez', () => {
  const a = arquivo()
  lerGemini(JSON.stringify({ ...meta, messages: [{ id: 'u1', type: 'user', timestamp: t, content: 'Corrigir cadastro' }, mensagem] }), '/session.json', 'projeto', a)
  assert.deepEqual(a.usos[0].u, [920, 60, 0, 0, 100])
  assert.equal(a.usos[0].u.reduce((a, b) => a + b), mensagem.tokens.total)
  assert.equal(a.sessoes.g1.titulo, 'Corrigir cadastro')
  assert.equal(a.sessoes.g1.tokensDisponiveis, true)
})

test('Gemini JSONL atualiza resposta repetida, checkpoint e linha final parcial sem duplicar uso', () => {
  const a = arquivo()
  lerGemini(jsonl(meta, { ...mensagem, tokens: null }, mensagem, { $set: { summary: 'Título novo', messages: [mensagem] } }) + '{"id":', '/session.jsonl', 'projeto', a)
  assert.equal(a.usos.length, 1)
  assert.equal(a.sessoes.g1.titulo, 'Título novo')
  assert.equal(a.usos[0].k, 'gemini:g1:m1')
})

test('Gemini registra sessão sem inventar tokens ou caminhos a partir do hash', () => {
  const a = arquivo()
  lerGemini(jsonl(meta, { ...mensagem, tokens: null }), '/session.jsonl', '(sem pasta)', a)
  assert.equal(a.usos.length, 0)
  assert.equal(a.sessoes.g1.tokensDisponiveis, false)
  assert.equal(a.sessoes.g1.p, '(sem pasta)')
})

test('Cursor usa datas explícitas e preserva tokens indisponíveis nos metadados', () => {
  const a = arquivo()
  lerMetaCursor(JSON.stringify({ title: 'Revisar layout', cwd: '/projetos/exemplo', createdAtMs: Date.parse(t), updatedAtMs: Date.parse(t) + 300000 }), '/cursor/chats/hash/c1/meta.json', a)
  assert.equal(a.sessoes.c1.p, 'exemplo')
  assert.equal(a.sessoes.c1.tokensDisponiveis, false)
  assert.deepEqual(a.sessoes.c1.ts, [Date.parse(t), Date.parse(t) + 300000])
  assert.deepEqual(a.usos, [])
})

test('Cursor transcript enriquece metadados sem usar mtime como atividade', () => {
  const a = arquivo()
  const s: Sessao = { id: 'c1', f: 'cursor', titulo: '', p: 'exemplo', b: '', ts: [Date.parse(t)], tokensDisponiveis: false }
  lerTranscricaoCursor(jsonl({ role: 'user', message: { content: [{ type: 'text', text: 'Revisar' }] } }), '/cursor/projects/hash/agent-transcripts/c1/c1.jsonl', new Map([['c1', s]]), a)
  assert.equal(a.sessoes.c1.tokensDisponiveis, false)
  assert.deepEqual(a.sessoes.c1.ts, s.ts)
  assert.equal(a.usos.length, 0)
  const vazio = arquivo()
  lerTranscricaoCursor(jsonl({ role: 'assistant', content: 'Sem data' }), '/agent-transcripts/c2.jsonl', new Map(), vazio)
  assert.deepEqual(vazio.sessoes.c2.ts, [])
})

test('Cursor só contabiliza uso explícito, separa cache e substitui mensagem repetida', () => {
  const a = arquivo()
  const response = { id: 'r1', role: 'assistant', timestamp: t, message: { model: 'cursor-test', usage: { input_tokens: 100, output_tokens: 20, cached_input_tokens: 40 } } }
  lerTranscricaoCursor(jsonl({ type: 'system', cwd: '/dev/app', session_id: 'c1' }, response, response), '/agent-transcripts/c1.jsonl', new Map(), a)
  assert.equal(a.usos.length, 1)
  assert.deepEqual(a.usos[0].u, [60, 20, 0, 0, 40])
  assert.equal(a.sessoes.c1.tokensDisponiveis, true)
})

test('snapshot inválido mantém os últimos dados válidos; assinatura de mesmo tamanho invalida cache', () => {
  const pasta = mkdtempSync(join(tmpdir(), 'orca-coleta-'))
  try {
    const caminho = join(pasta, 'session.json')
    const cache: Cache<Record<string, never>> = { versao: 1, arquivos: {} }
    writeFileSync(caminho, JSON.stringify({ ...meta, messages: [mensagem] }))
    assert.equal(atualizarDocumento(cache, caminho, (txt, a) => lerGemini(txt, caminho, 'a', a), 'a'), true)
    assert.equal(atualizarDocumento(cache, caminho, (txt, a) => lerGemini(txt, caminho, 'b', a), 'b'), true)
    assert.equal(cache.arquivos[caminho].sessoes.g1.p, 'b')
    writeFileSync(caminho, '{')
    assert.equal(atualizarDocumento(cache, caminho, (txt, a) => lerGemini(txt, caminho, 'b', a)), false)
    assert.equal(cache.arquivos[caminho].usos.length, 1)
  } finally { rmSync(pasta, { recursive: true, force: true }) }
})

test('coletas isolam IDs entre agentes e preferem a cópia mais recente após conversão/retomada', () => {
  const antigo = arquivo(), novo = arquivo(), cursor = arquivo()
  lerGemini(jsonl(meta, mensagem), '/old.jsonl', 'exemplo', antigo)
  lerGemini(jsonl(meta, { ...mensagem, tokens: { ...mensagem.tokens, output: 99 } }), '/new.jsonl', 'exemplo', novo)
  antigo.mtime = 1; novo.mtime = 2
  cursor.sessoes.g1 = { id: 'g1', f: 'cursor', titulo: 'Cursor', p: 'exemplo', b: '', ts: [Date.parse(t)], tokensDisponiveis: false }
  const c = reunirColetas([{ versao: 1, arquivos: { antigo, novo, cursor } }])
  assert.equal(c.usos.length, 1)
  assert.equal(c.usos[0].u[1], 109)
  assert.equal(c.sessoes.length, 2)
})

function entrada() {
  const periodo = calcularPeriodo('dia', 0, new Date(t))
  const anterior = calcularPeriodo('dia', -1, new Date(t))
  const sessoes: Sessao[] = ['claude', 'codex', 'gemini', 'cursor'].map((f) => ({ id: 'mesmo-id', f: f as Sessao['f'], titulo: f, p: 'app', b: '', ts: [Date.parse(t), Date.parse(t) + 300000], tokensDisponiveis: f !== 'cursor' }))
  const usos: RegistroUso[] = sessoes.filter((s) => s.f !== 'cursor').map((s) => ({ k: s.f, f: s.f, s: s.id, t: Date.parse(t), p: 'app', m: 'claude-sonnet', u: [100, 10, 0, 0, 20] }))
  return { periodo, usos, sessoes, commits: [], pomodoros: [], tarefas: [], anterior: { usos: [], sessoes: [], periodo: anterior } }
}

test('relatório distingue falta de tokens, preço ausente e sobreposição de atividade', () => {
  const r = montarRelatorio(entrada())
  assert.equal(r.totais.tokens, 390)
  assert.equal(r.totais.sessoesSemTokens, 1)
  assert.equal(r.totais.minutosAtivos, 6)
  assert.equal(r.totais.usosComPreco, 1)
  assert.equal(r.totais.tokensSemPreco, 260)
  assert.equal(r.modelos.length, 3)
  assert.equal(r.sessoes.find((s) => s.ferramenta === 'cursor')!.custo, null)
  assert.equal(r.projetos[0].ferramentas.length, 4)
})

test('filtro preserva ferramentas disponíveis e não atribui tokens de outra IA com mesmo ID', () => {
  const r = montarRelatorio({ ...entrada(), ferramenta: 'cursor' })
  assert.equal(r.sessoes.length, 1)
  assert.equal(r.totais.tokens, 0)
  assert.equal(r.sessoes[0].tokensDisponiveis, false)
  assert.equal(r.ferramentas[0].custo, null)
  assert.deepEqual(r.ferramentasDisponiveis, ['claude', 'codex', 'cursor', 'gemini'])
  assert.equal(r.totais.usosComPreco, 0)
})

test('Antigravity separa entrada não-cacheada de leitura de cache, herda modelo em CHECKPOINT e deduplica step_index', () => {
  const a = arquivo()
  const t1 = '2026-11-14T12:00:00.000Z'
  const t2 = '2026-11-14T12:01:00.000Z'
  const t3 = '2026-11-14T12:02:00.000Z'
  const conteudo =
    jsonl(
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: t1, content: '<meta>\nCorrigir parser de uso' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: t1, model: 'gemini-4-neon-high', input_tokens: 69000, output_tokens: 500, cache_read_tokens: 0 },
      // Atualização do mesmo step_index: deve substituir a leitura anterior sem somar duas vezes.
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: t2, model: 'gemini-4-neon-high', input_tokens: 2500, output_tokens: 1200, cache_read_tokens: 66500 },
      { step_index: 2, type: 'CHECKPOINT', source: 'SYSTEM', created_at: t3, input_tokens: 3000, output_tokens: 800, cache_read_tokens: 70000 }
    ) +
    'linha-corrompida\n' +
    '{"step_index":3,"type":"PLANNER_RESPONSE"'
  lerTranscricaoAntigravity(conteudo, 'conv-1', { titulo: '', p: 'orca-painel' }, a)
  assert.equal(a.usos.length, 2)
  assert.deepEqual(a.usos[0].u, [2500, 1200, 0, 0, 66500])
  assert.equal(a.usos[0].m, 'gemini-4-neon-high')
  assert.deepEqual(a.usos[1].u, [3000, 800, 0, 0, 70000])
  assert.equal(a.usos[1].m, 'gemini-4-neon-high')
  assert.equal(a.sessoes['conv-1'].titulo, 'Corrigir parser de uso')
  assert.equal(a.sessoes['conv-1'].p, 'orca-painel')
  assert.equal(a.sessoes['conv-1'].tokensDisponiveis, true)
})

test('Antigravity ignora arquivos vazios/corrompidos e lê metadados JSON e SQLite com fallback seguro', () => {
  const vazio = arquivo()
  lerTranscricaoAntigravity('{corrompido\n', 'conv-vazio', undefined, vazio)
  assert.equal(Object.keys(vazio.sessoes).length, 0)
  assert.equal(vazio.usos.length, 0)

  const semTokens = arquivo()
  lerTranscricaoAntigravity(jsonl({ step_index: 0, type: 'USER_INPUT', created_at: t, content: 'Apenas pergunta' }), 'conv-sem-tok', { titulo: 'Título salvo', p: 'demo' }, semTokens)
  assert.equal(semTokens.sessoes['conv-sem-tok'].titulo, 'Título salvo')
  assert.equal(semTokens.sessoes['conv-sem-tok'].tokensDisponiveis, false)
  assert.equal(semTokens.usos.length, 0)

  const metaJson = lerMetaJsonAntigravity(
    JSON.stringify({
      conversations: {
        c1: { summary: { Title: 'Sessão JSON', WorkspaceURIs: ['file:///projetos/meu%20app'] } }
      }
    })
  )
  assert.equal(metaJson.get('c1')?.titulo, 'Sessão JSON')
  assert.equal(metaJson.get('c1')?.p, 'meu app')
  assert.equal(lerMetaJsonAntigravity('{invalido').size, 0)

  const pasta = mkdtempSync(join(tmpdir(), 'orca-agy-meta-'))
  try {
    const dbCorrompido = join(pasta, 'corrupt.db')
    writeFileSync(dbCorrompido, 'nao-e-sqlite')
    assert.equal(lerMetaBancoAntigravity(dbCorrompido).size, 0)
    assert.equal(lerMetaBancoAntigravity(join(pasta, 'inexistente.db')).size, 0)

    const sqlite = (process as unknown as { getBuiltinModule?: (id: string) => any }).getBuiltinModule?.('node:sqlite')
    const { DatabaseSync } = sqlite
    const dbValido = join(pasta, 'conversation_summaries.db')
    const db = new DatabaseSync(dbValido)
    db.exec('CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text, workspace_uris text)')
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)').run('c2', 'Sessão SQLite', JSON.stringify(['file:///dev/meu-repo']))
    db.close()

    const metaDb = lerMetaBancoAntigravity(dbValido)
    assert.equal(metaDb.get('c2')?.titulo, 'Sessão SQLite')
    assert.equal(metaDb.get('c2')?.p, 'meu-repo')
  } finally {
    rmSync(pasta, { recursive: true, force: true })
  }
})

test('coletarAntigravity descobre CLI + agy-sessions e deduplica conversas sobrepostas sem duplicar tokens', () => {
  const pasta = mkdtempSync(join(tmpdir(), 'orca-agy-collect-'))
  try {
    const cliRoot = join(pasta, 'antigravity-cli')
    const orcaContainer = join(pasta, 'agy-sessions')
    const orcaSess = join(orcaContainer, 'hash1234')

    const criarTranscript = (raiz: string, cid: string, linhas: unknown[], mtimeSec: number) => {
      const dir = join(raiz, 'brain', cid, '.system_generated', 'logs')
      mkdirSync(dir, { recursive: true })
      const arquivoTranscricao = join(dir, 'transcript.jsonl')
      writeFileSync(arquivoTranscricao, jsonl(...linhas))
      utimesSync(arquivoTranscricao, mtimeSec, mtimeSec)
      return arquivoTranscricao
    }

    mkdirSync(join(cliRoot, 'cache'), { recursive: true })
    writeFileSync(
      join(cliRoot, 'cache', 'conversation_metadata.json'),
      JSON.stringify({
        conversations: {
          'shared-conv': { summary: { Title: 'Compartilhada', WorkspaceURIs: ['file:///dev/proj-a'] } },
          'cli-only': { summary: { Title: 'CLI Apenas', WorkspaceURIs: ['file:///dev/proj-b'] } }
        }
      })
    )

    const sqlite = (process as unknown as { getBuiltinModule?: (id: string) => any }).getBuiltinModule?.('node:sqlite')
    const { DatabaseSync } = sqlite
    mkdirSync(orcaSess, { recursive: true })
    const db = new DatabaseSync(join(orcaSess, 'conversation_summaries.db'))
    db.exec('CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text, workspace_uris text)')
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)').run('shared-conv', 'Compartilhada Orca', JSON.stringify(['file:///dev/proj-a']))
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)').run('orca-only', 'Orca Apenas', JSON.stringify(['file:///dev/proj-c']))
    db.close()

    criarTranscript(
      cliRoot,
      'shared-conv',
      [{ step_index: 1, type: 'PLANNER_RESPONSE', created_at: t, model: 'gemini-2.5-pro', input_tokens: 1000, output_tokens: 200, cache_read_tokens: 500 }],
      1_700_000_000
    )
    criarTranscript(
      cliRoot,
      'cli-only',
      [{ step_index: 1, type: 'PLANNER_RESPONSE', created_at: t, model: 'gemini-4-neon-high', input_tokens: 400, output_tokens: 100, cache_read_tokens: 600 }],
      1_700_000_000
    )
    // Cópia mais recente da mesma conversa em orca/agy-sessions deve prevalecer sem somar duas vezes.
    criarTranscript(
      orcaSess,
      'shared-conv',
      [{ step_index: 1, type: 'PLANNER_RESPONSE', created_at: t, model: 'gemini-2.5-pro', input_tokens: 1500, output_tokens: 300, cache_read_tokens: 500 }],
      1_700_000_100
    )
    criarTranscript(
      orcaSess,
      'orca-only',
      [{ step_index: 1, type: 'PLANNER_RESPONSE', created_at: t, model: 'claude-sonnet-4-6', input_tokens: 2000, output_tokens: 500, cache_read_tokens: 1000 }],
      1_700_000_100
    )

    const raizes = descobrirRaizesAntigravity([cliRoot, cliRoot, orcaContainer, join(pasta, 'nao-existe')])
    assert.equal(raizes.length, 2)

    const coletado = coletarAntigravity([cliRoot, orcaContainer, join(pasta, 'nao-existe')], { usarCache: false })
    const { usos, sessoes } = reunirColetas([coletado])
    assert.equal(sessoes.length, 3)
    assert.equal(usos.length, 3)
    const shared = usos.find((u) => u.s === 'shared-conv')!
    assert.deepEqual(shared.u, [1500, 300, 0, 0, 500])

    const periodo = calcularPeriodo('dia', 0, new Date(t))
    const anterior = calcularPeriodo('dia', -1, new Date(t))
    const rel = montarRelatorio({
      periodo,
      usos,
      sessoes,
      commits: [],
      pomodoros: [],
      tarefas: [],
      ferramenta: 'antigravity',
      anterior: { usos: [], sessoes: [], periodo: anterior }
    })
    assert.deepEqual(rel.ferramentasDisponiveis, ['antigravity'])
    assert.equal(rel.totais.sessoes, 3)
    assert.equal(rel.totais.tokens, 2300 + 1100 + 3500)
    // gemini-2.5-pro e claude-sonnet-4-6 têm preço conhecido; gemini-4-neon-high cai em tokensSemPreco.
    assert.equal(rel.totais.usosComPreco, 2)
    assert.equal(rel.totais.tokensSemPreco, 1100)
    assert.ok(rel.totais.custo > 0)
    assert.equal(custoEstimado('gemini-4-neon-high', { entrada: 400, saida: 100, escritaCache5m: 0, escritaCache1h: 0, leituraCache: 600 }), null)
    assert.ok((custoEstimado('gemini-2.5-pro', { entrada: 1_000_000, saida: 0, escritaCache5m: 0, escritaCache1h: 0, leituraCache: 0 }) ?? 0) === 1.25)
  } finally {
    rmSync(pasta, { recursive: true, force: true })
  }
})

test('extrairTituloPrompt limpa wrappers XML de agentes sem vazar metadados', () => {
  assert.equal(
    extrairTituloPrompt('<manually_attached_skills>\n# Skill\n</manually_attached_skills>\n<timestamp>2026-12-12</timestamp>\n<user_query>\nCorrigir layout da aba Trabalho\n</user_query>'),
    'Corrigir layout da aba Trabalho'
  )
  assert.equal(extrairTituloPrompt('<USER_REQUEST>Adicionar testes unitários</USER_REQUEST>'), 'Adicionar testes unitários')
  assert.equal(
    extrairTituloPrompt('<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>PR 12</command-args>'),
    '/review PR 12'
  )
  assert.equal(extrairTituloPrompt('<environment_context>\n<cwd>/dev/app</cwd>\n</environment_context>\nInvestigar títulos vazios'), 'Investigar títulos vazios')
  assert.equal(extrairTituloPrompt('<local-command-stdout>ok</local-command-stdout>'), '')
  assert.equal(extrairTituloPrompt('<system-reminder>interno</system-reminder>'), '')
})

test('Cursor extrai título de transcrições sem timestamp e com <user_query>', () => {
  const pasta = mkdtempSync(join(tmpdir(), 'orca-cursor-titles-'))
  try {
    const metaDir = join(pasta, 'chats', 'bucket', 'conv-cursor-1')
    const trDir = join(pasta, 'projects', 'hash-proj', 'agent-transcripts', 'conv-cursor-1')
    mkdirSync(metaDir, { recursive: true })
    mkdirSync(trDir, { recursive: true })

    writeFileSync(
      join(metaDir, 'meta.json'),
      JSON.stringify({ schemaVersion: 1, cwd: '/dev/demo', hasConversation: true, createdAtMs: Date.parse(t), updatedAtMs: Date.parse(t) + 60_000 })
    )
    writeFileSync(
      join(trDir, 'conv-cursor-1.jsonl'),
      jsonl(
        {
          role: 'user',
          message: {
            content: [{ type: 'text', text: '<timestamp>2026-11-14T12:00:00Z</timestamp>\n<user_query>\nCorrigir títulos no painel\n</user_query>' }]
          }
        },
        { role: 'assistant', message: { content: [{ type: 'text', text: 'Ok' }] } }
      )
    )

    const coletado = coletarCursor([pasta], { usarCache: false })
    const { sessoes } = reunirColetas([coletado])
    assert.equal(sessoes.length, 1)
    assert.equal(sessoes[0].titulo, 'Corrigir títulos no painel')
    assert.equal(sessoes[0].p, 'demo')
    assert.equal(new Set(sessoes[0].ts).size, 2)
  } finally {
    rmSync(pasta, { recursive: true, force: true })
  }
})

test('Claude extrai títulos de custom-title, origem sdk, comandos e fallback agent-name', () => {
  const pasta = mkdtempSync(join(tmpdir(), 'orca-claude-titles-'))
  try {
    const proj = join(pasta, 'projects', 'demo')
    mkdirSync(proj, { recursive: true })

    writeFileSync(
      join(proj, 's1.jsonl'),
      jsonl(
        { type: 'user', sessionId: 's1', cwd: '/dev/demo', timestamp: t, origin: { kind: 'sdk' }, message: { content: 'Corrigir prompt SDK' } },
        { type: 'assistant', sessionId: 's1', cwd: '/dev/demo', timestamp: t, message: { id: 'm1', model: 'claude-sonnet-4-6', usage: { input_tokens: 10, output_tokens: 5 } } }
      )
    )
    writeFileSync(
      join(proj, 's2.jsonl'),
      jsonl(
        { type: 'user', sessionId: 's2', cwd: '/dev/demo', timestamp: t, message: { content: '<command-message>plan</command-message><command-name>/plan</command-name>' } },
        { type: 'custom-title', sessionId: 's2', customTitle: 'Título personalizado' }
      )
    )
    writeFileSync(
      join(proj, 's3.jsonl'),
      jsonl(
        { type: 'agent-name', sessionId: 's3', agentName: 'Agente revisor' },
        { type: 'assistant', sessionId: 's3', cwd: '/dev/demo', timestamp: t, message: { id: 'm3', model: 'claude-sonnet-4-6', usage: { input_tokens: 10, output_tokens: 5 } } }
      )
    )

    const coletado = coletarClaude([pasta], { usarCache: false })
    const { sessoes } = reunirColetas([coletado])
    const porId = new Map(sessoes.map((s) => [s.id, s]))
    assert.equal(porId.get('s1')?.titulo, 'Corrigir prompt SDK')
    assert.equal(porId.get('s2')?.titulo, 'Título personalizado')
    assert.equal(porId.get('s3')?.titulo, 'Agente revisor')
  } finally {
    rmSync(pasta, { recursive: true, force: true })
  }
})

test('Codex extrai título mesmo quando o prompt vem precedido por bloco XML de contexto', () => {
  const pasta = mkdtempSync(join(tmpdir(), 'orca-codex-titles-'))
  try {
    const sessDir = join(pasta, 'sessions')
    mkdirSync(sessDir, { recursive: true })
    writeFileSync(
      join(sessDir, 'c1.jsonl'),
      jsonl(
        { type: 'session_meta', timestamp: t, payload: { id: 'codex-1', cwd: '/dev/demo' } },
        {
          type: 'response_item',
          timestamp: t,
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '<environment_context>\n<cwd>/dev/demo</cwd>\n</environment_context>\nAtualizar cabeçalho' }]
          }
        }
      )
    )
    const coletado = coletarCodex([pasta], { usarCache: false })
    const { sessoes } = reunirColetas([coletado])
    assert.equal(sessoes.length, 1)
    assert.equal(sessoes[0].titulo, 'Atualizar cabeçalho')
  } finally {
    rmSync(pasta, { recursive: true, force: true })
  }
})
