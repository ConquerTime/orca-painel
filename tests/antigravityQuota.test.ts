import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { join } from 'node:path'
import {
  cotaExpirada,
  criarGerenciadorCotaAntigravity,
  encontrarBinarioAgy,
  parsearCotaAntigravity,
  type CacheCotaAntigravity,
  type EstadoCotaAntigravity,
  type ResultadoBuscaCota
} from '../src/coleta/antigravityQuota.ts'

const SAIDA_PADRAO = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.685, reset_time: '2026-12-17T10:47:43Z' },
            { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.98, reset_time: '2026-12-12T17:47:43Z' }
          ]
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1 },
            { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0, reset_time: '' }
          ]
        },
        {
          name: 'Experimental Pool',
          buckets: [
            { id: 'exp-daily', name: 'Daily Limit Remaining', window: 'daily', remaining_fraction: 0.42, reset_time: '2026-12-13T00:00:00Z' }
          ]
        }
      ]
    }
  }
})

test('parsearCotaAntigravity lê os 4 buckets padrão e buckets extras dinâmicos', () => {
  const buckets = parsearCotaAntigravity(SAIDA_PADRAO)
  assert.ok(buckets)
  assert.equal(buckets.length, 5)
  assert.deepEqual(
    buckets.map((b) => [b.id, b.grupo, b.janela, b.restante]),
    [
      ['gemini-weekly', 'Gemini Models', 'weekly', 0.685],
      ['gemini-5h', 'Gemini Models', '5h', 0.98],
      ['3p-weekly', 'Claude and GPT models', 'weekly', 1],
      ['3p-5h', 'Claude and GPT models', '5h', 0],
      ['exp-daily', 'Experimental Pool', 'daily', 0.42]
    ]
  )
  assert.equal(buckets[0].resetEm, Date.parse('2026-12-17T10:47:43Z'))
  assert.equal(buckets[2].resetEm, null)
  assert.equal(buckets[3].resetEm, null)
})

test('parsearCotaAntigravity limita frações em [0, 1] e preserva timestamps já expirados', () => {
  const passado = '2025-01-01T00:00:00Z'
  const saida = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'baixo', name: 'Zero', window: '5h', remaining_fraction: -0.25, reset_time: passado },
              { id: 'alto', name: 'Cheio', window: 'weekly', remaining_fraction: 1.4, reset_time: 'invalido' }
            ]
          }
        ]
      }
    }
  })
  const buckets = parsearCotaAntigravity(saida)
  assert.ok(buckets)
  assert.equal(buckets[0].restante, 0)
  assert.equal(buckets[0].resetEm, Date.parse(passado))
  assert.equal(buckets[1].restante, 1)
  assert.equal(buckets[1].resetEm, null)
})

test('parsearCotaAntigravity rejeita JSON malformado, vazio ou status de erro', () => {
  assert.equal(parsearCotaAntigravity(''), null)
  assert.equal(parsearCotaAntigravity('{invalido'), null)
  assert.equal(parsearCotaAntigravity(JSON.stringify({ status: 'ERROR', command: { data: { groups: [] } } })), null)
  assert.equal(parsearCotaAntigravity(JSON.stringify({ status: 'SUCCESS', command: {} })), null)
})

test('encontrarBinarioAgy procura no PATH e faz fallback para ~/.local/bin e homebrew', () => {
  const home = '/Users/teste'
  const localBin = join(home, '.local', 'bin', 'agy')
  const achadoFallback = encontrarBinarioAgy({
    envPath: '/usr/bin:/bin',
    home,
    testar: (p) => p === localBin
  })
  assert.equal(achadoFallback, localBin)

  const emPath = '/custom/bin/agy'
  const achadoPath = encontrarBinarioAgy({
    envPath: '/custom/bin:/usr/bin',
    home,
    testar: (p) => p === emPath || p === localBin
  })
  assert.equal(achadoPath, emPath)

  assert.equal(encontrarBinarioAgy({ envPath: '/usr/bin', home, testar: () => false }), null)
})

test('TTL e leitura instantânea em cache não bloqueiam e respeitam modo offline', async () => {
  const base = 1_700_000_000_000
  assert.equal(cotaExpirada(null, 15, base), true)
  assert.equal(cotaExpirada(base - 14 * 60_000, 15, base), false)
  assert.equal(cotaExpirada(base - 15 * 60_000, 15, base), true)

  let agora = base
  let salvo: CacheCotaAntigravity | null = {
    fetchedAt: base - 5 * 60_000,
    lastAttemptAt: base - 5 * 60_000,
    lastError: null,
    buckets: [{ id: 'gemini-5h', grupo: 'Gemini Models', nome: '5h', janela: '5h', restante: 0.8, resetEm: null }]
  }
  let habilitada = true
  let chamadas = 0
  let resolverBusca!: (r: ResultadoBuscaCota) => void
  const eventos: EstadoCotaAntigravity[] = []

  const mgr = criarGerenciadorCotaAntigravity({
    lerCache: async () => salvo,
    gravarCache: async (c) => { salvo = c },
    obterConfig: async () => ({ habilitada, ttlMin: 15 }),
    buscar: () => {
      chamadas++
      return new Promise((resolve) => { resolverBusca = resolve })
    },
    aoMudar: (e) => eventos.push(e),
    agora: () => agora
  })

  // Cache fresco (5 min < 15 min): retorna imediatamente sem disparar busca.
  const fresco = await mgr.obter()
  assert.equal(fresco.carregando, false)
  assert.equal(fresco.buckets.length, 1)
  assert.equal(chamadas, 0)

  // Avança 15 min: obter() retorna cache imediatamente com carregando=true enquanto busca roda em paralelo.
  agora = base + 15 * 60_000
  const disparado = await mgr.obter()
  assert.equal(disparado.carregando, true)
  assert.equal(disparado.buckets[0].restante, 0.8)
  // Aguarda microtask para que a busca comece.
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(chamadas, 1)

  resolverBusca({
    ok: true,
    buckets: [{ id: 'gemini-5h', grupo: 'Gemini Models', nome: '5h', janela: '5h', restante: 0.5, resetEm: null }]
  })
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(salvo?.buckets[0].restante, 0.5)
  assert.equal(eventos[eventos.length - 1].carregando, false)

  // Modo offline (habilitada=false): nunca dispara busca.
  habilitada = false
  agora += 60 * 60_000
  const offline = await mgr.obter()
  assert.equal(offline.habilitada, false)
  assert.equal(offline.carregando, false)
  assert.equal(chamadas, 1)
})

test('erro ou timeout preserva cache anterior e deduplicação single-flight evita processos sobrepostos', async () => {
  const base = 1_700_000_000_000
  let agora = base
  const bucketAntigo = { id: 'gemini-weekly', grupo: 'Gemini Models', nome: 'Weekly', janela: 'weekly', restante: 0.72, resetEm: base + 3_600_000 }
  let salvo: CacheCotaAntigravity | null = {
    fetchedAt: base - 30 * 60_000,
    lastAttemptAt: base - 30 * 60_000,
    lastError: null,
    buckets: [bucketAntigo]
  }
  let chamadas = 0
  let resolverBusca!: (r: ResultadoBuscaCota) => void

  const mgr = criarGerenciadorCotaAntigravity({
    lerCache: async () => salvo,
    gravarCache: async (c) => { salvo = c },
    obterConfig: async () => ({ habilitada: true, ttlMin: 15 }),
    buscar: () => {
      chamadas++
      return new Promise((resolve) => { resolverBusca = resolve })
    },
    agora: () => agora
  })

  // Dispara 3 chamadas simultâneas (obter + 2 refreshes manuais): apenas 1 execução de `buscar`.
  const p1 = mgr.atualizar()
  const p2 = mgr.atualizar()
  const p3 = mgr.obter()
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(chamadas, 1)
  assert.equal(mgr.emProgresso(), true)

  resolverBusca({ ok: false, erro: 'timeout' })
  const [r1, r2, r3] = await Promise.all([p1, p2, p3])
  assert.equal(r1.erro, 'timeout')
  assert.equal(r2.erro, 'timeout')
  assert.equal(r3.carregando, true)
  // Cache anterior preservado intacto apesar do timeout.
  assert.deepEqual(r1.buckets, [bucketAntigo])
  assert.equal(r1.atualizadaEm, base - 30 * 60_000)
  assert.equal(r1.tentativaEm, base)
  assert.equal(mgr.emProgresso(), false)

  // Nova chamada imediata de obter() respeita lastAttemptAt e não martela a CLI com erro repetido.
  agora = base + 5_000
  const aposErro = await mgr.obter()
  assert.equal(aposErro.carregando, false)
  assert.equal(aposErro.erro, 'timeout')
  assert.deepEqual(aposErro.buckets, [bucketAntigo])
  assert.equal(chamadas, 1)
})
