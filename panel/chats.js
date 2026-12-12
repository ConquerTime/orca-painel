// Aba Chats: os chats abertos nos terminais do Orca, agrupados por pasta, quem espera você primeiro.
// Lê do worker a cada 3 s com a aba aberta, a cada 15 s nas outras abas (só para o contador) e na
// hora em que o Orca avisa que um agente mudou de estado.
;(() => {
  const orca = window.orca
  const t = (...a) => window.i18n.t(...a)
  const $ = (id) => document.getElementById(id)
  const loc = () => window.i18n.idioma

  const PESO = { esperando: 0, trabalhando: 1, aberto: 2, concluido: 3 }
  const COR = { esperando: 'var(--warn)', trabalhando: 'var(--acc)', concluido: 'var(--ok)', aberto: 'var(--dim)' }
  const ROTULO = { esperando: 'chEsperando', trabalhando: 'chTrabalhando', concluido: 'chConcluido', aberto: 'chAberto' }

  // Pastas começam recolhidas: quem espera você aparece na faixa do topo, e as fixadas em atalhos.
  const est = { visao: 'trabalho', dados: null, erro: null, filtro: 'todos', busca: '', pasta: null, abertos: carregar('painel.chatsAbertos'), fixadas: carregar('painel.chatsFixadas'), timer: null, lendo: false }

  function carregar(chave) {
    try {
      return new Set(JSON.parse(localStorage.getItem(chave) || '[]'))
    } catch {
      return new Set()
    }
  }

  function guardar(chave, conjunto) {
    try {
      localStorage.setItem(chave, JSON.stringify([...conjunto]))
    } catch {
      // sem armazenamento
    }
  }

  function el(tag, attrs = {}, ...filhos) {
    const n = document.createElement(tag)
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue
      if (k === 'class') n.className = v
      else if (k === 'style') n.setAttribute('style', v)
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v)
      else n.setAttribute(k, v === true ? '' : String(v))
    }
    for (const f of filhos.flat()) {
      if (f === undefined || f === null || f === false) continue
      n.append(f instanceof Node ? f : document.createTextNode(String(f)))
    }
    return n
  }

  function fmtHa(ms) {
    if (!ms) return ''
    const seg = Math.max(0, (Date.now() - ms) / 1000)
    const rtf = new Intl.RelativeTimeFormat(loc(), { numeric: 'auto', style: 'narrow' })
    if (seg < 60) return rtf.format(0, 'second')
    if (seg < 3600) return rtf.format(-Math.round(seg / 60), 'minute')
    if (seg < 86400) return rtf.format(-Math.round(seg / 3600), 'hour')
    return rtf.format(-Math.round(seg / 86400), 'day')
  }

  async function pedir(nome, entrada) {
    if (!orca?.plugin?.request) throw new Error(t('apiIndisponivel'))
    return orca.plugin.request(nome, entrada, { timeoutMs: 15000 })
  }

  // ---------- montagem ----------

  /** Chats com o workspace junto, só os que passam na busca e no atalho de pasta. */
  function visiveis() {
    const d = est.dados
    if (!d) return []
    const porWs = new Map(d.workspaces.map((w) => [w.id, w]))
    const q = est.busca.trim().toLowerCase()
    const lista = []
    for (const c of d.chats) {
      const ws = porWs.get(c.workspaceId)
      if (!ws) continue
      if (est.pasta && ws.pasta !== est.pasta) continue
      const texto = `${ws.pasta} ${ws.nome} ${ws.branch || ''} ${c.titulo || ''}`.toLowerCase()
      if (q && !texto.includes(q)) continue
      lista.push({ ...c, ws })
    }
    return lista
  }

  /** Grupos por pasta com os chats já filtrados e ordenados; fixadas primeiro, depois a mais urgente. */
  function grupos() {
    const mapa = new Map()
    for (const c of visiveis()) {
      const ws = c.ws
      if (est.filtro !== 'todos' && c.estado !== est.filtro) continue
      const g = mapa.get(ws.pasta) ?? { pasta: ws.pasta, chats: [] }
      g.chats.push(c)
      mapa.set(ws.pasta, g)
    }
    const ordem = (a, b) => PESO[a.estado] - PESO[b.estado] || (b.desde || 0) - (a.desde || 0)
    const fixa = (g) => (est.fixadas.has(g.pasta) ? 0 : 1)
    const lista = [...mapa.values()]
    for (const g of lista) g.chats.sort(ordem)
    return lista.sort((a, b) => fixa(a) - fixa(b) || ordem(a.chats[0], b.chats[0]) || a.pasta.localeCompare(b.pasta))
  }

  /** Quem espera você, do que espera há mais tempo ao mais novo (a mesma ordem da barra de status). */
  function esperando() {
    if (est.filtro !== 'todos' && est.filtro !== 'esperando') return []
    return visiveis()
      .filter((c) => c.estado === 'esperando')
      .sort((a, b) => (a.desde || 0) - (b.desde || 0))
  }

  function contar() {
    const n = { todos: 0, esperando: 0, trabalhando: 0, concluido: 0 }
    for (const c of est.dados?.chats ?? []) {
      n.todos++
      if (c.estado in n) n[c.estado]++
    }
    return n
  }

  function desenharContador() {
    const n = est.dados ? contar().esperando : 0
    const b = $('nEsperando')
    b.hidden = !n
    b.textContent = n
    b.title = t('chEsperando')
  }

  function desenharFiltros() {
    const n = contar()
    const itens = [
      ['todos', 'chTodos', null],
      ['esperando', 'chEsperandoCurto', COR.esperando],
      ['trabalhando', 'chTrabalhando', COR.trabalhando],
      ['concluido', 'chConcluidos', COR.concluido]
    ]
    $('chFiltros').replaceChildren(
      ...itens.map(([k, rot, cor]) =>
        el(
          'button',
          {
            class: est.filtro === k ? 'on' : '',
            'aria-pressed': String(est.filtro === k),
            onclick: () => {
              est.filtro = est.filtro === k && k !== 'todos' ? 'todos' : k
              desenhar()
            }
          },
          cor && el('i', { style: `background:${cor}` }),
          t(rot),
          el('span', { class: 'num' }, n[k])
        )
      )
    )
  }

  async function abrir(c) {
    try {
      await pedir('chats.abrir', { workspaceId: c.workspaceId, terminalId: c.terminalId ?? null })
    } catch (e) {
      est.erro = t('chErroAbrir', e?.message || String(e))
      desenhar()
    }
  }

  function item(c) {
    const podeAbrir = est.dados?.podeAbrir
    const titulo = c.titulo || (c.estado === 'aberto' ? c.ws.nome : t('chSemTitulo'))
    const sub = [t(ROTULO[c.estado]), c.ws.tipo === 'worktree' && c.ws.branch ? c.ws.branch : c.ws.tipo === 'worktree' ? c.ws.nome : null].filter(Boolean).join(' · ')
    return el(
      'button',
      { class: 'ch-item', disabled: !podeAbrir, title: podeAbrir ? `${t('chAbrir')}: ${titulo}` : titulo, onclick: () => abrir(c) },
      el('span', { class: `ch-st ${c.estado}` }),
      el('div', { style: 'min-width:0' }, el('div', { class: 'ch-tt', title: titulo }, titulo), el('div', { class: 'ch-sub' }, sub)),
      el('span', { class: 'ch-tempo num' }, fmtHa(c.desde))
    )
  }

  const ESTRELA = 'm12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z'
  function estrela(cheia) {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    s.setAttribute('viewBox', '0 0 24 24')
    s.setAttribute('aria-hidden', 'true')
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    p.setAttribute('d', ESTRELA)
    p.setAttribute('fill', cheia ? 'currentColor' : 'none')
    p.setAttribute('stroke', 'currentColor')
    p.setAttribute('stroke-width', '2')
    p.setAttribute('stroke-linejoin', 'round')
    s.append(p)
    return s
  }

  function alternarFixada(pasta) {
    if (est.fixadas.has(pasta)) est.fixadas.delete(pasta)
    else est.fixadas.add(pasta)
    guardar('painel.chatsFixadas', est.fixadas)
    desenhar()
  }

  /** Faixa do topo: cada chat que espera você, com o fim da resposta; um clique vai ao terminal dele. */
  function faixaEsperando(lista) {
    if (!lista.length) return null
    const podeAbrir = est.dados?.podeAbrir
    return el(
      'div',
      { class: 'ch-faixa' },
      el('div', { class: 'ch-faixa-cab' }, el('i', { class: 'ch-st esperando' }), t('chEsperando'), el('span', { class: 'num' }, lista.length)),
      lista.map((c) =>
        el(
          'button',
          { class: 'ch-esp', disabled: !podeAbrir, title: podeAbrir ? `${t('chAbrir')}: ${c.ws.nome}` : c.ws.nome, onclick: () => abrir(c) },
          el(
            'div',
            { class: 'ch-esp-cab' },
            el('b', {}, c.ws.pasta),
            el('span', { class: 'ch-sub' }, c.titulo || (c.ws.tipo === 'worktree' ? c.ws.branch || c.ws.nome : '')),
            el('span', { class: 'ch-esp-tempo num' }, fmtHa(c.desde))
          ),
          c.resposta && el('div', { class: 'ch-esp-resp' }, c.resposta)
        )
      )
    )
  }

  /** Atalhos das pastas fixadas: um clique mostra só aquela pasta, outro volta para todas. */
  function atalhosFixadas() {
    const d = est.dados
    if (!d || !est.fixadas.size) return null
    const porPasta = new Map()
    for (const c of d.chats) {
      const ws = d.workspaces.find((w) => w.id === c.workspaceId)
      if (!ws || !est.fixadas.has(ws.pasta)) continue
      const n = porPasta.get(ws.pasta) ?? { total: 0, esperando: 0 }
      n.total++
      if (c.estado === 'esperando') n.esperando++
      porPasta.set(ws.pasta, n)
    }
    if (!porPasta.size) return null
    return el(
      'div',
      { class: 'ch-fixadas', role: 'group', 'aria-label': t('chFixadas') },
      [...porPasta.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([pasta, n]) =>
          el(
            'button',
            {
              class: est.pasta === pasta ? 'on' : '',
              'aria-pressed': String(est.pasta === pasta),
              title: est.pasta === pasta ? t('chTodasPastas') : t('chSoPasta', pasta),
              onclick: () => {
                est.pasta = est.pasta === pasta ? null : pasta
                desenhar()
              }
            },
            estrela(true),
            pasta,
            el('span', { class: 'num' }, n.total),
            n.esperando ? el('i', { style: `background:${COR.esperando}` }) : null
          )
        )
    )
  }

  function grupo(g) {
    const forcado = !!est.pasta || !!est.busca.trim() || est.filtro !== 'todos'
    const aberto = forcado || est.abertos.has(g.pasta)
    const fixada = est.fixadas.has(g.pasta)
    return el(
      'div',
      { class: `ch-grupo${aberto ? '' : ' fechado'}` },
      el(
        'div',
        { class: 'ch-cab-linha' },
        el(
          'button',
          {
            class: 'ch-cab',
            'aria-expanded': String(aberto),
            onclick: () => {
              if (est.abertos.has(g.pasta)) est.abertos.delete(g.pasta)
              else est.abertos.add(g.pasta)
              guardar('painel.chatsAbertos', est.abertos)
              desenhar()
            }
          },
          el('span', { class: 'seta' }, '▼'),
          el('span', { class: 'nome' }, g.pasta),
          el('span', { class: 'ch-pontos' }, g.chats.map((c) => el('i', { style: `background:${COR[c.estado]}` }))),
          el('span', { class: 'cnt num' }, g.chats.length)
        ),
        el(
          'button',
          { class: `ch-fixar${fixada ? ' on' : ''}`, 'aria-pressed': String(fixada), 'aria-label': t(fixada ? 'chDesafixar' : 'chFixar'), title: t(fixada ? 'chDesafixar' : 'chFixar'), onclick: () => alternarFixada(g.pasta) },
          estrela(fixada)
        )
      ),
      el('div', { class: 'ch-itens' }, g.chats.map(item))
    )
  }

  function desenhar() {
    desenharContador()
    if (est.visao !== 'chats') return
    const erro = $('chErro')
    erro.hidden = !est.erro
    erro.textContent = est.erro || ''
    desenharFiltros()
    const lista = $('chLista')
    if (!est.dados) {
      lista.replaceChildren(est.erro ? '' : el('div', { class: 'ch-vazio' }, t('lendoSistema')))
      $('chNota').textContent = ''
      return
    }
    if (est.pasta && (!est.fixadas.has(est.pasta) || !est.dados.workspaces.some((w) => w.pasta === est.pasta))) est.pasta = null
    const gs = grupos()
    const topo = [faixaEsperando(esperando()), atalhosFixadas()].filter(Boolean)
    if (!gs.length) lista.replaceChildren(...topo, el('div', { class: 'ch-vazio' }, est.dados.chats.length ? t('chNenhumFiltro') : t('chNenhum')))
    else lista.replaceChildren(...topo, ...gs.map(grupo))
    const pastas = new Set(est.dados.workspaces.map((w) => w.pasta)).size
    $('chNota').textContent = est.dados.chats.length ? t('chNota', est.dados.chats.length, pastas, est.dados.semChat) : ''
  }

  // ---------- leitura ----------

  async function ler() {
    if (est.lendo) return
    est.lendo = true
    try {
      est.dados = await pedir('chats.obter')
      est.erro = null
    } catch (e) {
      est.erro = t('chErro', e?.message || String(e))
    } finally {
      est.lendo = false
    }
    desenhar()
  }

  async function ciclo() {
    clearTimeout(est.timer)
    est.timer = null
    if (document.hidden) return
    await ler()
    if (!document.hidden) est.timer = setTimeout(ciclo, est.visao === 'chats' ? 3000 : 15000)
  }

  let mudouTimer = null
  orca?.plugin?.on?.('chats.mudou', () => {
    clearTimeout(mudouTimer)
    mudouTimer = setTimeout(() => void ler(), 300)
  })

  $('chBusca').addEventListener('input', (e) => {
    est.busca = e.target.value
    desenhar()
  })
  window.addEventListener('painel:visao', (e) => {
    est.visao = e.detail
    if (est.visao === 'chats') est.erro = null
    desenhar()
    ciclo()
  })
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearTimeout(est.timer)
      est.timer = null
    } else ciclo()
  })

  window.chatsPainel = { redesenhar: desenhar }

  // sistema.js já abriu a visão salva antes deste arquivo carregar
  est.visao = $('visaoChats').hidden ? 'outra' : 'chats'
  ciclo()
})()
