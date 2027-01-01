// ==UserScript==
// @name         Telegram Web - Chat fixo "Novas mensagens" + Rolagem automática
// @namespace    riasso.tools
// @version      9.2
// @description  Chat fixo no topo da lista com as mensagens novas e não lidas de todas as conversas (texto, links e fotos), mais rolagem automática
// @updateURL    https://raw.githubusercontent.com/maykcap/SCRIPT-PRECOS-TAMP/main/telegram-novas-mensagens.user.js
// @downloadURL  https://raw.githubusercontent.com/maykcap/SCRIPT-PRECOS-TAMP/main/telegram-novas-mensagens.user.js
// @match        https://web.telegram.org/*
// @grant        unsafeWindow
// @grant        GM_info
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      supabase.co
// @connect      lovable.app
// @connect      lovableproject.com
// @connect      pessoal.riasso.com.br
// @connect      api.github.com
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // unsafeWindow = acesso às APIs internas do Telegram Web K; GM_xmlhttpRequest = consulta ao seu sistema de estoque (Lovable) e à sincronização com o GitHub; GM_getValue/GM_setValue = guardam o token do GitHub fora da página.
  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  /* ---------------------------------------------------------
   * CONFIGURAÇÕES
   * ------------------------------------------------------- */
  const CFG = {
    chatTitle: 'Novas mensagens',
    scanInterval: 1000,     // ms - varredura da lista de conversas
    warmupMs: 4000,         // ms - (modo prévia) ao abrir, só memoriza a lista
    maxMessages: 600,       // máximo de mensagens guardadas no chat
    maxAlerts: 500,         // máximo de mensagens com alerta guardadas no histórico (botão 🔔)
    maxPerChat: 20,         // (antigo) mínimo de mensagens buscadas por conversa
    maxUnreadPerChat: 400,  // máximo de mensagens NÃO LIDAS buscadas por conversa (em páginas, da mais nova para a mais antiga)
    historyPage: 100,       // mensagens pedidas ao Telegram por página
    syncPerTick: 8,         // conversas sincronizadas por varredura
    scrollTick: 16,         // ms por tick da rolagem contínua
    rememberToggles: false, // false = rolagem sempre começa DESLIGADA; true = lembra os checkboxes
    openOnStart: true,        // true = ao abrir o Telegram, já abre o chat "Novas mensagens"
    startScroll: 'down',      // rolagem contínua já ligada ao abrir: 'down' (para baixo), 'up' (para cima) ou null (desligada)
    dedupeSimilarity: 0.8,    // 0 a 1: quão parecidas (palavras em comum) duas mensagens precisam ser para contar como repetidas
    dedupeByOffer: true,      // true = também considera repetida a MESMA OFERTA (mesmo preço + mesmo produto/cupom), mesmo com o texto bem diferente
    dedupeOnlyGroups: false,  // true = só esconde repetidas de grupos/canais (conversas privadas nunca são escondidas)
    thumbConcurrency: 8,      // fotos baixadas ao mesmo tempo (menos = mais estável)
    thumbSmall: 320,          // largura (px) da versão rápida da foto, que aparece primeiro
    thumbLarge: 640,          // largura (px) da versão nítida, que troca a rápida quando a foto está na tela
    sharpen: true,            // true = mostra primeiro a versão rápida e depois melhora a qualidade
    markEverythingBehind: true, // true = tudo de onde você está para trás (mais antigo) conta como visto e lido; false = só o que apareceu na tela
    markReadOnOriginal: true, // true = ao ver uma mensagem aqui, ela também é marcada como lida na conversa original (só Web K)
    redirectToK: true,      // true = se abrir o Web A (/a/) ou a raiz, vai automaticamente para o Web K (/k/)
    debug: false,           // true = detalhes no console (F12)
    storageKey: 'tgx_messages_v4',
    settingsKey: 'tgx_settings_v3',
  };

  /* ---------------------------------------------------------
   * REGISTRO DE ERROS, EXECUÇÃO PROTEGIDA E GRAVAÇÃO SEGURA
   * Um erro numa tarefa não derruba as outras: fica anotado (botão "Copiar diagnóstico" no painel).
   * ------------------------------------------------------- */
  const ERR = { list: [], timer: 0, total: 0 };
  try {
    const o = JSON.parse(localStorage.getItem('tgx_errlog_v1') || '[]');
    if (Array.isArray(o)) ERR.list = o.filter((x) => x && typeof x === 'object').slice(-40);
  } catch (e) { /* ignora */ }

  function errlog(where, e) {
    try {
      const msg = String((e && (e.message || e.type)) || e || '').slice(0, 300);
      const stack = String((e && e.stack) || '').split('\n').slice(0, 3).join(' | ').slice(0, 300);
      const i = ERR.list.findIndex((x) => x.w === where && x.m === msg); // o mesmo erro repetido vira uma linha só, com a contagem
      if (i >= 0) { const x = ERR.list.splice(i, 1)[0]; x.c = (x.c || 1) + 1; x.t = Date.now(); ERR.list.push(x); }
      else { ERR.list.push({ t: Date.now(), w: where, m: msg, s: stack, c: 1 }); if (ERR.list.length > 40) ERR.list.shift(); }
      ERR.total++;
      if (CFG.debug) console.warn('[TGX] erro em', where, e);
      if (!ERR.timer) { // grava no máximo uma vez a cada 2 s (um erro que se repete não pode travar o navegador)
        ERR.timer = setTimeout(() => {
          ERR.timer = 0;
          try { localStorage.setItem('tgx_errlog_v1', JSON.stringify(ERR.list)); } catch (x) { /* ignora */ }
        }, 2000);
      }
    } catch (x) { /* o registro de erros nunca pode causar outro erro */ }
  }

  // envolve uma tarefa repetida: se der erro (ou a promessa for rejeitada), anota e segue
  const guard = (name, fn) => function guarded(...a) {
    try {
      const r = fn.apply(this, a);
      if (r && typeof r.then === 'function') r.then(undefined, (e) => errlog(name, e));
      return r;
    } catch (e) { errlog(name, e); return undefined; }
  };

  /* ---------------------------------------------------------
   * ARMAZENAMENTO LOCAL
   * Se o navegador ficar sem espaço, libera o que é só memória de apoio e grava só as partes mais recentes,
   * em vez de perder a gravação em silêncio.
   * ------------------------------------------------------- */
  const QUOTA = { hits: 0, last: 0, key: '' };
  const isQuotaErr = (e) => !!e && (e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    e.code === 22 || e.code === 1014 || /quota/i.test(String(e.message || '')));
  // versão menor do valor: listas ficam só com o final (o mais novo), também as que estão dentro de um objeto
  const shrinkTail = (v, f) => {
    if (Array.isArray(v)) return v.slice(-Math.max(1, Math.ceil(v.length * f)));
    if (v && typeof v === 'object') {
      const o = {};
      Object.keys(v).forEach((k) => { o[k] = Array.isArray(v[k]) ? shrinkTail(v[k], f) : v[k]; });
      return o;
    }
    return v;
  };
  const store = {
    get(key, fallback) {
      try {
        const v = localStorage.getItem(key);
        return v ? JSON.parse(v) : fallback;
      } catch (e) { return fallback; }
    },
    set(key, value) {
      let json;
      try { json = JSON.stringify(value); } catch (e) { errlog('gravar ' + key, e); return false; }
      try { localStorage.setItem(key, json); return true; } catch (e) {
        if (!isQuotaErr(e)) { errlog('gravar ' + key, e); return false; }
      }
      QUOTA.hits++; QUOTA.last = Date.now(); QUOTA.key = key;
      if (QUOTA.hits === 1 || QUOTA.hits % 50 === 0) errlog('armazenamento cheio', 'sem espaço ao gravar ' + key);
      // 1) apaga o que é só apoio (memória das repetidas e registro de erros) e tenta de novo
      ['tgx_recent_v1', 'tgx_errlog_v1'].forEach((k) => { if (k !== key) { try { localStorage.removeItem(k); } catch (e) { /* ignora */ } } });
      try { localStorage.setItem(key, json); return true; } catch (e) { /* ainda sem espaço */ }
      // 2) grava só o final das listas (o mais novo), cada vez menos
      for (let f = 0.7; f >= 0.1; f -= 0.2) {
        try { localStorage.setItem(key, JSON.stringify(shrinkTail(value, f))); return true; } catch (e) { /* tenta menor */ }
      }
      return false;
    },
  };
  const log = (...a) => { if (CFG.debug) console.log('[TGX]', ...a); };

  // O modo completo (fotos, links, formatação) só funciona no Web K (/k/).
  const onWebK = () => /^\/k(\/|$)/.test(location.pathname);
  if (CFG.redirectToK && !onWebK()) {
    // trava anti-loop: se já redirecionou há poucos segundos e voltou, não insiste
    const last = Number(sessionStorage.getItem('tgx_redirected') || 0);
    if (Date.now() - last > 15000) {
      sessionStorage.setItem('tgx_redirected', String(Date.now()));
      location.replace('https://web.telegram.org/k/' + location.hash);
      return;
    }
  }

  const settings = Object.assign({
    speedPps: 40, minimized: false, follow: false, continuous: false, continuousUp: false,
    keywords: [], alertsOn: true, sound: true, wholeWord: false,
    dedupeOn: true, dedupeMinutes: 10, priceOn: true, minAlertOn: false,
    stockOn: true, stockUrl: '', stockKey: '', autoKeywords: [],
    recentDests: [], fwdOnlyGroups: true, fwdDropAuthor: false,
    quickForwardName: 'PROMO BR 203',
    histOn: true, histDays: 0, histPeople: false,
    autoFwdOn: true, autoFwdWords: true, autoFwdPrice: true,
  },
    store.get(CFG.settingsKey, {}));
  let onSettingsSaved = null; // a sincronização com o GitHub se liga aqui
  const saveSettings = () => { store.set(CFG.settingsKey, settings); if (onSettingsSaved) onSettingsSaved(); };

  /* ---------------------------------------------------------
   * ESTILOS
   * ------------------------------------------------------- */
  function addStyle(css) {
    const s = document.createElement('style');
    s.textContent = css;
    document.head.appendChild(s);
  }

  addStyle(`
    /* ----- item fixo na lista de conversas ----- */
    #tgx-item{position:sticky;top:0;z-index:5;height:72px;box-sizing:border-box;display:flex;align-items:center;
      gap:12px;padding:0 12px;cursor:pointer;user-select:none;font:14px/1.3 system-ui,-apple-system,sans-serif}
    #tgx-item[data-theme=dark]{background:#17212b;color:#fff;--sub:#7f91a4;--hover:#202b36;--active:#2b5278}
    #tgx-item[data-theme=light]{background:#fff;color:#000;--sub:#707579;--hover:#f4f4f5;--active:#3390ec}
    #tgx-item:hover{background:var(--hover)}
    #tgx-item.tgx-on{background:var(--active);color:#fff;--sub:#dbe9f7}
    #tgx-item[data-host=a] ~ .ListItem{margin-top:72px}
    .tgx-avatar{width:54px;height:54px;border-radius:50%;flex-shrink:0;display:flex;align-items:center;
      justify-content:center;font-size:26px;background:linear-gradient(135deg,#6ab3f3,#3a7bd5)}
    #tgx-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
    .tgx-row{display:flex;align-items:center;justify-content:space-between;gap:8px}
    #tgx-name{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    #tgx-time,#tgx-prev{color:var(--sub)}
    #tgx-time{font-size:12px;flex-shrink:0}
    #tgx-prev{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    #tgx-badge{min-width:22px;height:22px;border-radius:11px;padding:0 6px;box-sizing:border-box;background:#3390ec;
      color:#fff;font-size:13px;font-weight:600;display:none;align-items:center;justify-content:center;flex-shrink:0}
    #tgx-item.tgx-on #tgx-badge{background:#fff;color:#3390ec}
    #tgx-pin{font-size:13px;flex-shrink:0;opacity:.7}

    /* ----- conversa (sobreposta à coluna central) ----- */
    #tgx-overlay{position:fixed;z-index:9998;display:none;flex-direction:column;font:14px/1.4 system-ui,-apple-system,sans-serif}
    #tgx-overlay.open{display:flex}
    #tgx-overlay[data-theme=dark]{background:#0e1621;color:#fff;--head:#17212b;--bubble:#182533;--sub:#7f91a4;--line:#0b121a;--link:#6ab3f3;--code:#0e1621}
    #tgx-overlay[data-theme=light]{background:#dfe6ea;color:#000;--head:#fff;--bubble:#fff;--sub:#707579;--line:#d0d7db;--link:#168acd;--code:#eef1f3}
    #tgx-head{position:absolute;top:8px;right:14px;z-index:5;display:flex;flex-direction:column;align-items:flex-end;gap:6px}
    #tgx-head .tgx-btns{display:flex;align-items:center;gap:6px}
    #tgx-head button{position:relative;width:36px;height:36px;border-radius:50%;border:0;padding:0;display:flex;align-items:center;
      justify-content:center;background:var(--head);color:inherit;font-size:16px;cursor:pointer;opacity:.92;
      box-shadow:0 1px 4px rgba(0,0,0,.4)}
    #tgx-head button:hover{opacity:1;filter:brightness(1.15)}
    #tgx-unseen{display:none;padding:2px 10px;border-radius:12px;background:var(--head);color:var(--link);font-size:12px;
      font-weight:600;line-height:1.5;cursor:pointer;opacity:.92;box-shadow:0 1px 4px rgba(0,0,0,.35);white-space:nowrap;user-select:none}
    #tgx-unseen:hover{opacity:1;filter:brightness(1.15)}
    #tgx-overlay.searching #tgx-searchbar{padding-right:270px}
    #tgx-overlay.searching #tgx-msgs{padding-top:34px}
    #tgx-msgs{flex:1;overflow-y:auto;overflow-anchor:auto;overscroll-behavior:contain;padding:80px 16px 12px;display:flex;flex-direction:column;gap:6px}
    .tgx-empty{margin:auto;color:var(--sub);text-align:center}
    .tgx-bubble{position:relative;align-self:flex-start;max-width:min(520px,calc(100% - 56px));margin-right:48px;background:var(--bubble);border-radius:12px;
      border-bottom-left-radius:4px;padding:6px 10px;cursor:default;box-shadow:0 1px 2px rgba(0,0,0,.2)}
    .tgx-from{font-weight:600;font-size:13px;cursor:pointer;width:fit-content;max-width:100%}
    .tgx-from:hover{text-decoration:underline}
    .tgx-text,.tgx-card,.tgx-meta,.tgx-hit-tag{-webkit-user-select:text;user-select:text;cursor:text}
    .tgx-text a,.tgx-card a{cursor:pointer}
    .tgx-price{display:block;margin:0 0 4px;padding:0;font-size:12.5px;font-weight:600;line-height:1.35}
    .tgx-price.good{color:#4cd964}
    .tgx-price.ok{color:#f0b429}
    .tgx-price.bad{color:#ff6b6b}
    .tgx-price.new{color:var(--sub)}
    /* borda de todos os lados na cor da avaliação (verde = bom/menor preço, amarelo = normal, vermelho = acima, cinza = sem histórico) */
    .tgx-bubble.tgx-pv{border:2px solid var(--pvc);padding:4px 8px}
    .tgx-bubble.tgx-pv .tgx-fwd{right:-48px;bottom:-2px}
    .tgx-pv-good{--pvc:#4cd964}
    .tgx-pv-ok{--pvc:#f0b429}
    .tgx-pv-bad{--pvc:#ff6b6b}
    .tgx-pv-new{--pvc:var(--sub)}
    .tgx-sender{font-weight:400;color:var(--sub);font-size:12px;margin-left:6px}
    .tgx-text{white-space:pre-wrap;word-break:break-word}
    .tgx-text a,.tgx-card a{color:var(--link);text-decoration:none}
    .tgx-text a:hover,.tgx-card a:hover{text-decoration:underline}
    .tgx-text code{background:var(--code);border-radius:4px;padding:0 4px;font-family:ui-monospace,monospace;font-size:13px}
    .tgx-text pre{background:var(--code);border-radius:6px;padding:6px 8px;margin:4px 0;overflow-x:auto;font-family:ui-monospace,monospace;font-size:13px}
    .tgx-text blockquote{margin:2px 0;padding-left:8px;border-left:3px solid var(--link)}
    .tgx-tag{color:var(--link)}
    .tgx-spoiler{filter:blur(5px);cursor:pointer}
    .tgx-spoiler.shown{filter:none}
    .tgx-media{margin:2px 0 4px}
    .tgx-media img{display:block;max-width:100%;max-height:340px;border-radius:8px;background:var(--code)}
    .tgx-media .ph{width:220px;height:120px;border-radius:8px;background:var(--code)}
    .tgx-media .ph.err{display:flex;align-items:center;justify-content:center;text-align:center;box-sizing:border-box;padding:8px;
      font-size:12px;color:var(--sub);cursor:pointer}
    .tgx-label{color:var(--sub);font-size:13px;margin:2px 0}
    .tgx-card{border-left:3px solid var(--link);padding:2px 8px;margin:4px 0}
    .tgx-card .ct{font-weight:600}
    .tgx-card .cd{color:var(--sub);font-size:13px}
    .tgx-meta{display:flex;justify-content:flex-end;gap:6px;font-size:11px;color:var(--sub);margin-top:2px}

    /* ----- controles de rolagem ----- */
    /* painel translúcido: aberto ou fechado. Passando o mouse ou digitando, fica mais legível. */
    #tgx-ctrl{position:fixed;right:6px;bottom:10px;z-index:99999;width:250px;background:rgba(23,33,43,.5);color:#e8eef3;
      -webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px);border-radius:10px;box-shadow:0 4px 18px rgba(0,0,0,.25);
      font:12px/1.4 system-ui,sans-serif;overflow:hidden;transition:background .15s,opacity .15s}
    #tgx-ctrl:hover,#tgx-ctrl:focus-within{background:rgba(23,33,43,.9)}
    #tgx-ctrl .h{padding:6px 10px;background:rgba(36,47,61,.4);cursor:pointer;font-weight:600;user-select:none}
    /* fechado: menor, colado na direita e bem transparente */
    #tgx-ctrl.min{width:auto;right:4px;bottom:6px;opacity:.55;border-radius:8px;box-shadow:none}
    #tgx-ctrl.min:hover{opacity:1;background:rgba(23,33,43,.6)}
    #tgx-ctrl.min .h{padding:2px 8px;font-size:10px;font-weight:500;background:transparent;white-space:nowrap}
    #tgx-ctrl .b{padding:8px 10px;display:flex;flex-direction:column;gap:6px}
    #tgx-ctrl.min .b{display:none}
    #tgx-ctrl label{display:flex;align-items:center;gap:8px;cursor:pointer;font-size:13px}
    #tgx-ctrl label.sub{margin-left:22px}
    #tgx-ctrl .r{display:flex;align-items:center;gap:8px;font-size:13px}
    /* o Telegram esconde os controles nativos: desenhamos os nossos */
    #tgx-ctrl input[type=checkbox]{-webkit-appearance:none!important;appearance:none!important;display:inline-block!important;
      visibility:visible!important;opacity:1!important;position:relative!important;width:18px!important;height:18px!important;
      min-width:18px!important;margin:0!important;padding:0!important;border:2px solid #7f91a4!important;border-radius:4px!important;
      background:transparent!important;cursor:pointer;flex-shrink:0;pointer-events:auto!important}
    #tgx-ctrl input[type=checkbox]:checked{background:#3390ec!important;border-color:#3390ec!important}
    #tgx-ctrl input[type=checkbox]:checked::after{content:''!important;display:block!important;position:absolute;left:4px;top:0;
      width:5px;height:10px;border:solid #fff;border-width:0 2px 2px 0;transform:rotate(45deg)}
    #tgx-ctrl input[type=range]{-webkit-appearance:none!important;appearance:none!important;display:block!important;
      visibility:visible!important;opacity:1!important;flex:1;min-width:0;height:4px!important;margin:0!important;padding:0!important;
      border:0!important;border-radius:2px;background:#3a4756!important;outline:none;cursor:pointer}
    #tgx-ctrl input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:16px;height:16px;border-radius:50%;background:#3390ec;border:0}
    #tgx-ctrl input[type=range]::-moz-range-thumb{width:16px;height:16px;border-radius:50%;background:#3390ec;border:0}
    .tgx-hit{box-shadow:0 0 0 2px #f5a623,0 1px 2px rgba(0,0,0,.2)}
    .tgx-hit-tag{color:#f5a623;font-size:12px;font-weight:600;margin:1px 0 2px}
    .tgx-hit.tgx-hit-price{box-shadow:0 0 0 2px #3fb950,0 1px 2px rgba(0,0,0,.2)}
    .tgx-hit-price .tgx-hit-tag{color:#3fb950}
    .tgx-mark{background:rgba(245,166,35,.38);color:inherit;border-radius:3px;padding:0 1px}
    #tgx-ctrl .b{max-height:70vh;overflow-y:auto}
    #tgx-ctrl .hint{color:#7f91a4;font-size:11px}
    #tgx-speed-val{min-width:52px;text-align:right;font-size:11px;color:#9fb0c0;white-space:nowrap}
    #tgx-ctrl .sep{border-top:1px solid #0e1621;margin-top:2px}
    #tgx-ctrl .ttl{font-weight:600;font-size:13px}
    #tgx-kw-row{display:flex;gap:6px}
    #tgx-ctrl input[type=text],#tgx-ctrl input[type=password]{-webkit-appearance:none!important;appearance:none!important;display:block!important;visibility:visible!important;
      opacity:1!important;flex:1;min-width:0;height:28px!important;box-sizing:border-box;margin:0!important;padding:0 8px!important;
      background:#0e1621!important;color:#fff!important;border:1px solid #3a4756!important;border-radius:6px!important;outline:none;font:13px system-ui}
    #tgx-ctrl input[type=text]:focus,#tgx-ctrl input[type=password]:focus{border-color:#3390ec!important}
    #tgx-ctrl input[type=number]{-webkit-appearance:textfield!important;appearance:textfield!important;display:block!important;
      visibility:visible!important;opacity:1!important;flex:none;width:64px;height:28px!important;box-sizing:border-box;margin:0!important;
      padding:0 6px!important;background:#0e1621!important;color:#fff!important;border:1px solid #3a4756!important;border-radius:6px!important;
      outline:none;font:13px system-ui}
    #tgx-ctrl button{background:#2b5278;color:#fff;border:0;border-radius:6px;padding:0 10px;height:28px;cursor:pointer;font-size:13px}
    #tgx-ctrl button:hover{background:#3a6a9a}
    #tgx-chips{display:flex;flex-wrap:wrap;gap:4px}
    .tgx-chip{display:inline-flex;align-items:center;gap:2px;background:#2b5278;border-radius:12px;padding:1px 3px 1px 9px;font-size:12px}
    .tgx-chip button{background:none!important;height:auto;padding:0 5px;font-size:13px;opacity:.8}
    .tgx-chip button:hover{opacity:1}
    .tgx-chip.auto{background:#2f6b4a;padding-right:9px}
    #tgx-stock-status,#tgx-hist-status,#tgx-autofwd-status,#tgx-sync-status,#tgx-feed-status,#tgx-bk-status,#tgx-diag-status{color:#7f91a4;font-size:11px;white-space:pre-line;word-break:break-word}
    #tgx-ctrl details{font-size:11px;color:#7f91a4}
    #tgx-ctrl summary{cursor:pointer;font-size:12px;color:#9fb0c0}
    #tgx-ctrl ol{list-style:decimal;margin:4px 0 0 16px;padding:0}
    #tgx-ctrl li{margin:3px 0;list-style:decimal}
    #tgx-notif{color:#7f91a4;font-size:11px;display:flex;flex-direction:column;gap:4px;align-items:flex-start}
    #tgx-blue-cover{position:fixed;inset:0;z-index:99998;background:#1a56db;display:none}
    body.tgx-blue-on #tgx-toasts{display:none!important}
    #tgx-toasts{position:fixed;top:16px;right:16px;z-index:99999;display:flex;flex-direction:column;gap:8px}
    .tgx-toast{max-width:320px;background:#17212b;color:#fff;border-left:4px solid #f5a623;border-radius:8px;padding:10px 12px;
      box-shadow:0 6px 24px rgba(0,0,0,.45);cursor:pointer;font:13px/1.4 system-ui,sans-serif}
    .tgx-toast b{display:block;margin-bottom:2px}
    .tgx-toast div{white-space:pre-line}
    .tgx-bubble .tgx-fwd{position:absolute;right:-46px;bottom:0;width:38px;height:38px;border-radius:50%;border:0;padding:0;
      display:flex;align-items:center;justify-content:center;background:var(--bubble);color:var(--link);cursor:pointer;
      box-shadow:0 1px 3px rgba(0,0,0,.35)}
    .tgx-bubble .tgx-fwd:hover{filter:brightness(1.2);transform:scale(1.06)}
    .tgx-bubble .tgx-fwd.busy{opacity:.45;pointer-events:none}
    .tgx-bubble .tgx-fwd.done{color:#4caf50}
    .tgx-bubble .tgx-fwd svg{width:22px;height:22px;fill:currentColor;pointer-events:none}
    #tgx-picker-back{position:fixed;inset:0;z-index:100000;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center}
    #tgx-picker-back[data-theme=dark]{--bg:#17212b;--fg:#fff;--sub:#7f91a4;--line:#0e1621;--hover:#202b36;--field:#0e1621}
    #tgx-picker-back[data-theme=light]{--bg:#fff;--fg:#000;--sub:#707579;--line:#e4e6e8;--hover:#f1f3f4;--field:#f1f3f4}
    #tgx-picker{width:min(430px,92vw);max-height:82vh;display:flex;flex-direction:column;background:var(--bg);color:var(--fg);
      border-radius:12px;box-shadow:0 10px 40px rgba(0,0,0,.5);font:14px/1.4 system-ui,sans-serif;overflow:hidden}
    #tgx-picker .pk-h{padding:14px 16px 8px;font-weight:600;font-size:16px}
    #tgx-picker input[type=text]{-webkit-appearance:none!important;appearance:none!important;display:block!important;visibility:visible!important;
      opacity:1!important;box-sizing:border-box;width:calc(100% - 32px)!important;height:34px!important;margin:0 16px 8px!important;padding:0 10px!important;
      background:var(--field)!important;color:var(--fg)!important;border:1px solid var(--line)!important;border-radius:8px!important;outline:none;font:14px system-ui}
    #tgx-picker .pk-opt{display:flex;align-items:center;gap:8px;padding:3px 16px;cursor:pointer;font-size:13px;user-select:none}
    #tgx-picker .pk-chk{width:18px;height:18px;flex-shrink:0;border:2px solid var(--sub);border-radius:4px;box-sizing:border-box;position:relative}
    #tgx-picker .on>.pk-chk{background:#3390ec;border-color:#3390ec}
    #tgx-picker .on>.pk-chk::after{content:'';position:absolute;left:4px;top:0;width:5px;height:10px;border:solid #fff;border-width:0 2px 2px 0;transform:rotate(45deg)}
    #tgx-pk-list{flex:1;overflow-y:auto;margin-top:6px;border-top:1px solid var(--line);min-height:120px}
    #tgx-pk-list .pk-row{display:flex;align-items:center;gap:10px;padding:8px 16px;cursor:pointer}
    #tgx-pk-list .pk-row:hover{background:var(--hover)}
    #tgx-pk-list .pk-name{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    #tgx-pk-list .pk-tag{color:var(--sub);font-size:11px;flex-shrink:0}
    #tgx-pk-list .pk-msg{padding:20px;text-align:center;color:var(--sub)}
    #tgx-picker .pk-foot{display:flex;justify-content:flex-end;gap:8px;padding:10px 16px;border-top:1px solid var(--line)}
    #tgx-picker .pk-foot button{border:0;border-radius:8px;padding:0 14px;height:34px;cursor:pointer;font-size:14px;background:var(--hover);color:var(--fg)}
    #tgx-picker .pk-foot button.go{background:#3390ec;color:#fff}
    #tgx-picker .pk-foot button:disabled{opacity:.45;cursor:default}
    #tgx-head #tgx-search-btn.on{opacity:1;color:var(--link)}
    #tgx-searchbar{display:none;align-items:center;gap:6px;padding:6px 12px;background:var(--head);border-bottom:1px solid var(--line);flex-shrink:0}
    #tgx-searchbar.open{display:flex}
    #tgx-overlay #tgx-search-input{-webkit-appearance:none!important;appearance:none!important;display:block!important;visibility:visible!important;
      opacity:1!important;flex:1;min-width:0;height:32px!important;box-sizing:border-box;margin:0!important;padding:0 10px!important;
      background:var(--code)!important;color:inherit!important;border:1px solid var(--line)!important;border-radius:8px!important;outline:none;font:14px system-ui}
    #tgx-overlay #tgx-search-input:focus{border-color:var(--link)!important}
    #tgx-search-count{color:var(--sub);font-size:12px;white-space:nowrap;min-width:48px;text-align:center}
    #tgx-searchbar button{background:none;border:0;color:inherit;cursor:pointer;font-size:14px;opacity:.8;padding:4px 7px}
    #tgx-searchbar button:hover{opacity:1}
    .tgx-find{background:rgba(51,144,236,.5);color:inherit;border-radius:3px;padding:0 1px}
    .tgx-bubble.tgx-cur{box-shadow:0 0 0 2px var(--link),0 1px 2px rgba(0,0,0,.2)}
    #tgx-head .tgx-abdg{position:absolute;top:-4px;right:-4px;min-width:16px;height:16px;border-radius:8px;box-sizing:border-box;
      padding:0 3px;background:#f5a623;color:#000;font-size:10px;font-weight:700;line-height:1;display:none;align-items:center;justify-content:center}
    #tgx-alerts-back{position:fixed;inset:0;z-index:100000;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center}
    #tgx-alerts-back[data-theme=dark]{--bg:#0e1621;--fg:#fff;--bubble:#182533;--head:#17212b;--sub:#7f91a4;--line:#0b121a;--link:#6ab3f3;--code:#0e1621}
    #tgx-alerts-back[data-theme=light]{--bg:#dfe6ea;--fg:#000;--bubble:#fff;--head:#fff;--sub:#707579;--line:#d0d7db;--link:#168acd;--code:#eef1f3}
    #tgx-alerts-box{width:min(620px,94vw);height:min(88vh,920px);display:flex;flex-direction:column;background:var(--bg);color:var(--fg);
      border-radius:12px;box-shadow:0 10px 40px rgba(0,0,0,.5);font:14px/1.4 system-ui,sans-serif;overflow:hidden}
    #tgx-alerts-box .al-h{display:flex;align-items:center;gap:8px;padding:12px 16px;background:var(--head);border-bottom:1px solid var(--line)}
    #tgx-alerts-box .al-h b{flex:1;font-size:16px}
    #tgx-alerts-box .al-count{color:var(--sub);font-size:12px}
    #tgx-alerts-box .al-h button{background:none;border:0;color:inherit;font-size:16px;cursor:pointer;opacity:.8;padding:4px 6px}
    #tgx-alerts-box .al-h button:hover{opacity:1}
    #tgx-alerts-box .al-chips{display:flex;flex-wrap:wrap;gap:6px;padding:8px 16px 0}
    #tgx-alerts-box .al-chip{border-radius:12px;padding:2px 10px;font-size:12px;cursor:pointer;background:var(--head);border:1px solid var(--line);user-select:none}
    #tgx-alerts-box .al-chip.on{background:#f5a623;color:#000;border-color:#f5a623}
    #tgx-alerts-box .al-tabs{display:flex;gap:6px;padding:8px 16px 0}
    #tgx-alerts-box .al-tab{flex:1;text-align:center;border-radius:10px;padding:6px 8px;font-size:13px;cursor:pointer;background:var(--head);border:1px solid var(--line);user-select:none}
    #tgx-alerts-box .al-tab i{font-style:normal;color:var(--sub);margin-left:4px;font-size:12px}
    #tgx-alerts-box .al-tab.on{background:#f5a623;color:#000;border-color:#f5a623;font-weight:600}
    #tgx-alerts-box .al-tab.on i{color:#000;opacity:.7}
    #tgx-alerts-box .al-tab[data-k=price].on{background:#3fb950;border-color:#3fb950}
    #tgx-alerts-list{flex:1;overflow-y:auto;padding:10px 16px 16px;display:flex;flex-direction:column;gap:8px}
    #tgx-alerts-list .al-empty{margin:auto;padding:20px;text-align:center;color:var(--sub)}
    .tgx-alert-x{position:absolute;top:2px;right:6px;background:none;border:0;color:var(--sub);cursor:pointer;font-size:13px;padding:2px 4px;opacity:.7}
    .tgx-alert-x:hover{opacity:1;color:var(--fg)}
    .tgx-divider{align-self:stretch;text-align:center;color:var(--link);font-size:12px;font-weight:600;padding:5px 0;margin:6px 0;
      border-top:1px solid var(--line);border-bottom:1px solid var(--line);background:var(--head)}
    #tgx-status{color:#7f91a4;font-size:11px;border-top:1px solid #0e1621;padding-top:6px;white-space:pre-line;word-break:break-word}
    #tgx-k{display:none;color:#6ab3f3;font-size:12px;font-weight:600;text-decoration:none}
    #tgx-k:hover{text-decoration:underline}
  `);

  /* ---------------------------------------------------------
   * LEITURA DA LISTA DE CONVERSAS (Web K e Web A)
   * ------------------------------------------------------- */
  const txt = (el, sel) => {
    const n = el.querySelector(sel);
    return n ? n.textContent.replace(/\s+/g, ' ').trim() : '';
  };

  function unreadK(el) {
    const b = el.querySelector('.dialog-subtitle-badge-unread');
    if (!b) return 0;
    const r = b.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return 0;
    const hasDigits = /\d/.test(b.textContent);
    if (!hasDigits && !b.classList.contains('unread')) return 0;
    const n = parseInt(b.textContent.replace(/\D/g, ''), 10);
    return Number.isNaN(n) || n < 1 ? 1 : n;
  }

  function previewK(el) {
    const sub = el.querySelector('.dialog-subtitle');
    if (!sub) return txt(el, '.row-subtitle');
    const c = sub.cloneNode(true);
    c.querySelectorAll('.dialog-subtitle-badge, .badge, .message-status, .tgico, svg').forEach((n) => n.remove());
    return c.textContent.replace(/\s+/g, ' ').trim();
  }

  function unreadA(el) {
    const sub = el.querySelector('.subtitle');
    if (!sub) return 0;
    let max = 0;
    sub.querySelectorAll('div').forEach((d) => {
      const t = d.textContent.trim();
      if (/^\d[\d.,]*[KkMm]?$/.test(t)) {
        const v = parseInt(t.replace(/\D/g, ''), 10);
        if (v > max) max = v;
      }
    });
    return max;
  }

  function getChats() {
    const chats = [];

    document.querySelectorAll('ul.chatlist a.chatlist-chat').forEach((el) => {
      chats.push({
        el, kind: 'k',
        peerId: Number(el.dataset.peerId) || 0,
        title: txt(el, '.peer-title'),
        preview: previewK(el),
        unread: unreadK(el),
      });
    });

    document.querySelectorAll('.chat-list .ListItem').forEach((el) => {
      const title = txt(el, '.fullName') || txt(el, 'h3');
      if (!title) return;
      chats.push({
        el, kind: 'a', peerId: 0, title,
        preview: txt(el, '.last-message') || txt(el, '.subtitle'),
        unread: unreadA(el),
      });
    });

    return chats.filter((c) => c.title);
  }

  function clickLikeUser(el) {
    const target = el.querySelector('.ListItem-button') || el;
    ['mousedown', 'mouseup', 'click'].forEach((type) =>
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }))
    );
  }

  function findListHost() {
    const k = [...document.querySelectorAll('ul.chatlist')].find((u) => u.offsetParent);
    if (k) return { parent: k.parentElement, before: k, kind: 'k' };
    const a = document.querySelector('.chat-list');
    if (a) return { parent: a, before: a.firstChild, kind: 'a' };
    return null;
  }

  function getRealScroller() {
    return (
      document.querySelector('.bubbles .scrollable-y') ||
      document.querySelector('.MessageList') ||
      null
    );
  }

  function isDark() {
    const h = document.documentElement, b = document.body;
    if (h.classList.contains('night') || b.classList.contains('night') || b.classList.contains('theme-dark')) return true;
    if (h.classList.contains('theme-light') || b.classList.contains('theme-light')) return false;
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  }

  /* ---------------------------------------------------------
   * API INTERNA DO WEB K (mensagens completas, sem marcar como lidas)
   * ------------------------------------------------------- */
  const api = () => {
    const m = W.rootScope && W.rootScope.managers;
    return m && m.appMessagesManager && m.appPeersManager && W.appDownloadManager ? m : null;
  };

  // explica, em texto, por que o modo completo não está ativo
  function diagnose() {
    if (!onWebK()) return 'Web A detectado: o modo completo só funciona no Web K';
    if (!W.rootScope) return 'Web K carregando (rootScope indisponível)';
    if (!W.rootScope.managers) return 'Web K carregando (aguardando login/managers)';
    if (!W.appDownloadManager) return 'Web K sem appDownloadManager';
    return 'API indisponível';
  }

  let lastError = '';

  const nameCache = new Map();
  async function peerName(peerId) {
    if (nameCache.has(peerId)) return nameCache.get(peerId);
    let name = '';
    try {
      const p = await api().appPeersManager.getPeer(peerId);
      name = p.title || [p.first_name, p.last_name].filter(Boolean).join(' ');
    } catch (e) { /* ignora */ }
    nameCache.set(peerId, name);
    return name;
  }

  function mediaInfo(media) {
    const info = mediaInfoBase(media);
    const obj = media && (media.photo || media.document || (media.webpage && media.webpage.photo));
    if (info && obj && obj.id != null) info.fileId = String(obj.id);
    return info;
  }

  function mediaInfoBase(media) {
    if (!media) return null;
    switch (media._) {
      case 'messageMediaPhoto':
        return { kind: 'photo', label: '' };
      case 'messageMediaDocument': {
        const d = media.document;
        const at = (d && d.attributes) || [];
        const has = (t) => at.find((a) => a._ === t);
        const sticker = has('documentAttributeSticker');
        if (sticker) return { kind: 'sticker', label: 'Sticker ' + (sticker.alt || '') };
        const video = has('documentAttributeVideo');
        if (video) {
          const gif = has('documentAttributeAnimated');
          const round = video.pFlags && video.pFlags.round_message;
          return { kind: 'video', label: gif ? '🎞 GIF' : round ? '⚪ Vídeo redondo' : '🎬 Vídeo' };
        }
        const audio = has('documentAttributeAudio');
        if (audio) {
          const voice = audio.pFlags && audio.pFlags.voice;
          return { kind: 'audio', label: voice ? '🎤 Mensagem de voz' : '🎵 ' + (audio.title || 'Áudio') };
        }
        const fn = has('documentAttributeFilename');
        return { kind: 'file', label: '📎 ' + ((fn && fn.file_name) || 'Arquivo') };
      }
      case 'messageMediaWebPage': {
        const w = media.webpage;
        if (!w || w._ !== 'webPage') return null;
        return {
          kind: 'webpage', label: '',
          site: w.site_name || '', title: w.title || '', desc: w.description || '', url: w.url || '',
          hasPhoto: !!w.photo,
        };
      }
      case 'messageMediaGeo': case 'messageMediaGeoLive': case 'messageMediaVenue':
        return { kind: 'other', label: '📍 Localização' };
      case 'messageMediaContact':
        return { kind: 'other', label: '👤 Contato' };
      case 'messageMediaPoll': {
        const q = media.poll && media.poll.question;
        return { kind: 'other', label: '📊 Enquete: ' + ((q && q.text) || q || '') };
      }
      default:
        return { kind: 'other', label: '📎 Mídia' };
    }
  }

  function pickSize(sizes, target) {
    const list = (sizes || []).filter((s) => s && 'w' in s && s.type);
    if (!list.length) return null;
    list.sort((a, b) => a.w - b.w);
    return list.find((s) => s.w >= target) || list[list.length - 1];
  }

  const mediaCache = new Map(); // "peerId_mid_small|large" -> { url, w, h, type, bigType }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const withTimeout = (p, ms) =>
    Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('tempo esgotado')), ms))]);

  // espera a API do Telegram ficar pronta (logo ao abrir a página ela ainda está carregando)
  async function waitApi(maxMs) {
    const t0 = Date.now();
    while (!api()) {
      if (Date.now() - t0 > maxMs) throw new Error('API indisponível');
      await sleep(500);
    }
    return api();
  }

  function biggest(sizes) {
    const list = (sizes || []).filter((x) => x && 'w' in x && x.type);
    list.sort((a, b) => a.w - b.w);
    return list.length ? list[list.length - 1] : null;
  }

  // quality: 'small' (rápida, ~320px) ou 'large' (nítida, ~640px)
  async function loadThumb(m, force, quality) {
    quality = quality || 'small';
    const base = m.peerId + '_' + m.mid + '_';
    if (force) { mediaCache.delete(base + 'small'); mediaCache.delete(base + 'large'); }
    if (mediaCache.has(base + quality)) return mediaCache.get(base + quality);

    const mm = await waitApi(20000);

    // Mensagens de uma sessão anterior podem não estar na memória do Telegram: busca no servidor
    // (o Telegram junta vários pedidos desses em poucas requisições). Na nova tentativa, renova a referência do arquivo.
    let msg = await mm.appMessagesManager.getMessageByPeer(m.peerId, m.mid);
    if (!msg || force) {
      const fresh = await mm.appMessagesManager.reloadMessage(m.peerId, m.mid, !!force);
      if (fresh) msg = fresh;
    }

    const media = msg && msg.media;
    if (!media) return null; // mensagem apagada ou sem mídia
    let obj = null, sizes = null;
    if (media._ === 'messageMediaPhoto' && media.photo) {
      obj = media.photo; sizes = obj.sizes;
    } else if (media._ === 'messageMediaDocument' && media.document) {
      obj = media.document; sizes = obj.thumbs;
    } else if (media._ === 'messageMediaWebPage' && media.webpage && media.webpage.photo) {
      obj = media.webpage.photo; sizes = obj.sizes;
    }
    const big = obj && biggest(sizes);
    const thumb = big && pickSize(sizes, quality === 'large' ? CFG.thumbLarge : CFG.thumbSmall);
    if (!thumb) return null; // não tem miniatura para mostrar

    const url = await W.appDownloadManager.downloadMediaURL({ media: obj, thumb });
    const res = { url, w: big.w, h: big.h, type: thumb.type, bigType: big.type };
    mediaCache.set(base + quality, res);

    // O Telegram libera (revoga) os endereços das imagens quando você troca de conversa.
    // Guardamos uma cópia própria em segundo plano (sem atrasar a foto) para ela não sumir ao voltar.
    fetch(url).then((r) => r.blob()).then((blob) => {
      mediaCache.set(base + quality, { ...res, url: URL.createObjectURL(blob) });
    }).catch(() => { /* mantém o endereço original */ });

    return res;
  }

  // Várias fotos por vez, as que estão NA TELA primeiro, depois as próximas, e por último a melhora de qualidade
  const thumbQueue = [];
  let thumbActive = 0;
  function pumpThumbs() {
    while (thumbActive < CFG.thumbConcurrency && thumbQueue.length) {
      let bi = 0;
      for (let i = 1; i < thumbQueue.length; i++) if (thumbQueue[i].p < thumbQueue[bi].p) bi = i;
      const job = thumbQueue.splice(bi, 1)[0];
      thumbActive++;
      job.task().then(job.resolve, job.reject).finally(() => { thumbActive--; pumpThumbs(); });
    }
  }
  function queueThumb(task, priority) {
    return new Promise((resolve, reject) => {
      thumbQueue.push({ task, resolve, reject, p: priority == null ? 1 : priority });
      pumpThumbs();
    });
  }

  // tenta até 3 vezes (a partir da 2ª, renovando a mensagem no servidor)
  async function loadWithRetry(m, quality, priority) {
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await queueThumb(() => withTimeout(loadThumb(m, attempt > 0, quality), 25000), priority);
      } catch (e) {
        lastErr = e;
        log('foto: tentativa', attempt + 1, 'falhou', e);
        await sleep(1000 * (attempt + 1));
      }
    }
    throw lastErr;
  }

  // Busca de uma vez as mensagens que o Telegram ainda não tem na memória: ele junta tudo em poucas requisições,
  // em vez de uma ida ao servidor para cada foto.
  const prefetched = new Set();
  async function prefetchMedia(list) {
    try {
      const mm = await waitApi(20000);
      const kinds = ['photo', 'video', 'sticker', 'file', 'webpage'];
      const from = Math.max(0, firstUnseenIdx());
      const need = list
        .map((m, i) => ({ m, d: Math.abs(i - from) }))
        .filter((x) => x.m.peerId && x.m.mid && x.m.media && kinds.includes(x.m.media.kind) && !prefetched.has(x.m.uid))
        .sort((a, b) => a.d - b.d)
        .map((x) => x.m);
      need.forEach((m) => prefetched.add(m.uid));
      for (let i = 0; i < need.length; i += 60) {
        await Promise.all(need.slice(i, i + 60).map((m) =>
          Promise.resolve(mm.appMessagesManager.reloadMessage(m.peerId, m.mid)).catch(() => {})));
      }
    } catch (e) { log('prefetch erro', e); }
  }

  // carrega as fotos quando o balão chega perto da tela (2500px de antecedência); as que já estão na tela têm prioridade.
  // Cada lista com rolagem própria (chat ou histórico de alertas) tem o seu observador.
  let thumbRootOverride = null;
  const thumbObservers = new WeakMap();
  function observeThumb(el) {
    const root = thumbRootOverride || msgsEl;
    let obs = thumbObservers.get(root);
    if (!obs) {
      obs = new IntersectionObserver((entries) => {
        const rb = root.getBoundingClientRect();
        entries.forEach((en) => {
          if (!en.isIntersecting) return;
          obs.unobserve(en.target);
          const r = en.boundingClientRect;
          const onScreen = r.bottom > rb.top && r.top < rb.bottom;
          if (en.target._tgxLoad) en.target._tgxLoad(onScreen ? 0 : 1);
        });
      }, { root, rootMargin: '2500px 0px' });
      thumbObservers.set(root, obs);
    }
    obs.observe(el);
  }

  // quando a foto rápida já está quase na tela, troca pela versão nítida
  const sharpObservers = new WeakMap();
  function observeSharp(img) {
    const root = img.closest('#tgx-alerts-list') || msgsEl;
    let obs = sharpObservers.get(root);
    if (!obs) {
      obs = new IntersectionObserver((entries) => {
        entries.forEach((en) => {
          if (!en.isIntersecting) return;
          obs.unobserve(en.target);
          if (en.target._tgxSharp) en.target._tgxSharp();
        });
      }, { root, rootMargin: '300px 0px' });
      sharpObservers.set(root, obs);
    }
    obs.observe(img);
  }

  function sharpen(m, img) {
    loadWithRetry(m, 'large', 2).then((res) => {
      if (!res || !img.isConnected) return;
      const pre = new Image();
      pre.onload = () => { img.src = res.url; }; // só troca quando a nítida já carregou: sem piscar
      pre.src = res.url;
    }).catch(() => { /* fica com a versão rápida */ });
  }

  /* ---------------------------------------------------------
   * TEXTO FORMATADO (links, negrito, código...)
   * ------------------------------------------------------- */
  function safeHref(u) {
    return /^(https?:|tg:|mailto:)/i.test(u) ? u : null;
  }

  function wrapEntity(node, en, full) {
    const part = full.slice(en.offset, en.offset + en.length);
    const wrap = (tag, cls) => {
      const el = document.createElement(tag);
      if (cls) el.className = cls;
      el.appendChild(node);
      return el;
    };
    const link = (href) => {
      const safe = href && safeHref(href);
      if (!safe) return node;
      const a = wrap('a');
      a.href = safe;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      return a;
    };

    switch (en._) {
      case 'messageEntityBold': return wrap('b');
      case 'messageEntityItalic': return wrap('i');
      case 'messageEntityUnderline': return wrap('u');
      case 'messageEntityStrike': return wrap('s');
      case 'messageEntityCode': return wrap('code');
      case 'messageEntityPre': return wrap('pre');
      case 'messageEntityBlockquote': return wrap('blockquote');
      case 'tgxHit': return wrap('mark', 'tgx-mark');
      case 'tgxFind': return wrap('mark', 'tgx-find');
      case 'messageEntitySpoiler': {
        const el = wrap('span', 'tgx-spoiler');
        el.addEventListener('click', (e) => { e.stopPropagation(); el.classList.toggle('shown'); });
        return el;
      }
      case 'messageEntityTextUrl': return link(en.url);
      case 'messageEntityUrl': return link(/^[a-z][a-z0-9+.-]*:/i.test(part) ? part : 'https://' + part);
      case 'messageEntityEmail': return link('mailto:' + part);
      case 'messageEntityMention': return link('https://t.me/' + part.replace(/^@/, ''));
      case 'messageEntityHashtag':
      case 'messageEntityCashtag':
      case 'messageEntityBotCommand':
      case 'messageEntityMentionName': return wrap('span', 'tgx-tag');
      default: return node;
    }
  }

  function renderRich(text, entities) {
    const frag = document.createDocumentFragment();
    const ents = (entities || []).filter((e) => e && e.length > 0);
    const cuts = new Set([0, text.length]);
    ents.forEach((e) => {
      cuts.add(Math.min(e.offset, text.length));
      cuts.add(Math.min(e.offset + e.length, text.length));
    });
    const pts = [...cuts].sort((a, b) => a - b);
    for (let i = 0; i < pts.length - 1; i++) {
      const s = pts[i], e2 = pts[i + 1];
      if (s === e2) continue;
      let node = document.createTextNode(text.slice(s, e2));
      ents
        .filter((en) => en.offset <= s && en.offset + en.length >= e2)
        .forEach((en) => { node = wrapEntity(node, en, text); });
      frag.appendChild(node);
    }
    return frag;
  }

  /* ---------------------------------------------------------
   * ARMAZENAMENTO DAS MENSAGENS
   * ------------------------------------------------------- */
  const saved = store.get(CFG.storageKey, {});
  let messages = saved.messages || [];
  let unseen = saved.unseen || 0;
  let uidCounter = 0;
  const uidOf = (m) => {
    if (!m.uid) m.uid = m.peerId && m.mid ? m.peerId + '_' + m.mid : 'p_' + m.time + '_' + (++uidCounter);
    return m.uid;
  };
  messages.forEach(uidOf);
  // Migração: versões antigas guardavam só "até onde você leu". Agora cada mensagem tem a sua marca "seen".
  if (!messages.some((m) => 'seen' in m)) {
    const lastUid = store.get('tgx_lastseen_v1', null);
    const li = lastUid ? messages.findIndex((m) => m.uid === lastUid) : -1;
    for (let k = 0; k <= li; k++) messages[k].seen = true;
  }
  const seen = new Set(saved.seen || []); // chaves "peerId_mid" já importadas (mesmo as limpas)

  function save() {
    store.set(CFG.storageKey, { messages, unseen, seen: [...seen].slice(-3000) });
  }

  /* ---------------------------------------------------------
   * ITEM FIXO NA LISTA DE CONVERSAS
   * ------------------------------------------------------- */
  const item = document.createElement('div');
  item.id = 'tgx-item';
  item.innerHTML = `
    <div class="tgx-avatar">📥</div>
    <div id="tgx-main">
      <div class="tgx-row"><span id="tgx-name"></span><span id="tgx-time"></span></div>
      <div class="tgx-row"><span id="tgx-prev"></span><span id="tgx-pin">📌</span><span id="tgx-badge"></span></div>
    </div>`;
  item.querySelector('#tgx-name').textContent = CFG.chatTitle;
  const $i = (s) => item.querySelector(s);

  function fmtTime(ms) {
    const d = new Date(ms);
    const hm = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    if (d.toDateString() === new Date().toDateString()) return hm;
    return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }) + ' ' + hm;
  }

  function summary(m) {
    const body = m.text || (m.media && m.media.label) || (m.media && m.media.title) || '';
    return `${m.title}: ${body}`;
  }

  function updateItem() {
    item.dataset.theme = isDark() ? 'dark' : 'light';
    const last = messages[messages.length - 1];
    $i('#tgx-prev').textContent = last ? summary(last) : 'Nenhuma mensagem nova';
    $i('#tgx-time').textContent = last ? fmtTime(last.time) : '';
    const badge = $i('#tgx-badge');
    const n = unseenCount();
    badge.style.display = n > 0 ? 'flex' : 'none';
    badge.textContent = String(n);
    $i('#tgx-pin').style.display = n > 0 ? 'none' : '';
  }

  function ensureItem() {
    // já está na tela e visível: não mexe mais no HTML do Telegram
    if (item.isConnected && item.offsetParent !== null) return;
    const host = findListHost();
    if (!host) return;
    item.dataset.host = host.kind;
    host.parent.insertBefore(item, host.before);
  }

  /* ---------------------------------------------------------
   * CONVERSA "NOVAS MENSAGENS"
   * ------------------------------------------------------- */
  const overlay = document.createElement('div');
  overlay.id = 'tgx-overlay';
  overlay.innerHTML = `
    <div id="tgx-head">
      <div class="tgx-btns">
        <button id="tgx-alerts-btn" title="Mensagens com palavras de alerta">🔔<span class="tgx-abdg"></span></button>
        <button id="tgx-minalerts-btn" title="Produtos no menor preço já visto">💰<span class="tgx-abdg"></span></button>
        <button id="tgx-search-btn" title="Pesquisar nas mensagens">🔍</button>
        <button id="tgx-allseen" title="Marcar tudo como lido">☑</button>
        <button id="tgx-clear" title="Limpar mensagens">🗑</button>
        <button id="tgx-close" title="Fechar">✕</button>
      </div>
      <div id="tgx-unseen" title="Ir para a primeira mensagem não lida"></div>
    </div>
    <div id="tgx-searchbar">
      <input type="text" id="tgx-search-input" placeholder="Pesquisar nas mensagens" autocomplete="off" spellcheck="false">
      <span id="tgx-search-count"></span>
      <button id="tgx-search-prev" title="Mais antiga (Shift+Enter)">▲</button>
      <button id="tgx-search-next" title="Mais recente (Enter)">▼</button>
      <button id="tgx-search-close" title="Fechar pesquisa">✕</button>
    </div>
    <div id="tgx-msgs"></div>`;
  document.body.appendChild(overlay);
  const msgsEl = overlay.querySelector('#tgx-msgs');

  const PALETTE = ['#e17076', '#eda86c', '#a695e7', '#7bc862', '#6ec9cb', '#65aadd', '#ee7aae'];
  const colorFor = (name) => {
    let h = 0;
    for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return PALETTE[h % PALETTE.length];
  };

  function mediaNode(m) {
    const info = m.media;
    if (!info) return null;
    const box = document.createElement('div');
    box.className = 'tgx-media';

    if (info.kind === 'webpage') {
      const card = document.createElement('div');
      card.className = 'tgx-card';
      if (info.site) {
        const s = document.createElement('div');
        s.className = 'cd';
        s.textContent = info.site;
        card.appendChild(s);
      }
      if (info.title) {
        const t = document.createElement('div');
        t.className = 'ct';
        const href = safeHref(info.url);
        if (href) {
          const a = document.createElement('a');
          a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer';
          a.textContent = info.title;
          t.appendChild(a);
        } else {
          t.textContent = info.title;
        }
        card.appendChild(t);
      }
      if (info.desc) {
        const d = document.createElement('div');
        d.className = 'cd';
        d.textContent = info.desc.length > 220 ? info.desc.slice(0, 220) + '…' : info.desc;
        card.appendChild(d);
      }
      box.appendChild(card);
    }

    const canThumb = m.mid && m.peerId && (['photo', 'video', 'sticker'].includes(info.kind) ||
      (info.kind === 'webpage' && info.hasPhoto) || info.kind === 'file');
    if (canThumb) {
      const ph = document.createElement('div');
      ph.className = 'ph';
      box.appendChild(ph);

      let triedAgain = false;
      const fail = () => {
        ph.className = 'ph err';
        ph.textContent = '📷 Não carregou. Clique para tentar de novo';
      };
      const start = (priority) => {
        ph.className = 'ph';
        ph.textContent = '';
        loadWithRetry(m, 'small', priority == null ? 1 : priority).then((res) => {
          if (!res) { ph.remove(); return; }
          const img = document.createElement('img');
          img.alt = '';
          // tamanho final já definido pela foto grande: a troca de qualidade não muda o layout
          const scale = Math.min(480 / res.w, 340 / res.h, 1);
          img.style.width = Math.round(res.w * scale) + 'px';
          img.onload = () => {
            img.onload = null;
            ph.replaceWith(img);
            onImageLoaded();
            if (CFG.sharpen && res.bigType !== res.type) {
              img._tgxSharp = () => sharpen(m, img);
              observeSharp(img);
            }
          };
          img.onerror = () => {
            // endereço guardado deixou de valer: baixa de novo uma vez antes de desistir
            mediaCache.delete(m.peerId + '_' + m.mid + '_small');
            if (!triedAgain) { triedAgain = true; start(0); } else fail();
          };
          img.src = res.url;
        }).catch((e) => { log('thumb erro', e); fail(); });
      };
      ph.addEventListener('click', (e) => {
        if (!ph.classList.contains('err')) return;
        e.stopPropagation(); // não abre a conversa original
        triedAgain = false;
        start(0);
      });
      ph._tgxLoad = start;
      observeThumb(ph);
    }

    if (info.label) {
      const l = document.createElement('div');
      l.className = 'tgx-label';
      l.textContent = info.label;
      box.appendChild(l);
    }
    return box.childNodes.length ? box : null;
  }

  // desenha o texto do balão: formatação do Telegram + palavras de alerta + (opcional) resultado da pesquisa
  function fillText(el, m, findRanges) {
    el.textContent = '';
    const hits = findHits(m.text, extraTexts(m));
    const extra = [];
    if (hits) hits.ranges.forEach((r) => extra.push({ _: 'tgxHit', offset: r[0], length: r[1] - r[0] }));
    (findRanges || []).forEach((r) => extra.push({ _: 'tgxFind', offset: r[0], length: r[1] - r[0] }));
    el.appendChild(renderRich(m.text, (m.entities || []).concat(extra)));
  }

  function bubbleFor(m) {
    const b = document.createElement('div');
    b.className = 'tgx-bubble';

    const from = document.createElement('div');
    from.className = 'tgx-from';
    from.style.color = colorFor(m.title);
    from.textContent = m.title;
    if (m.sender) {
      const s = document.createElement('span');
      s.className = 'tgx-sender';
      s.textContent = m.sender;
      from.appendChild(s);
    }
    b.appendChild(from);

    // palavras cadastradas: destaca o balão e as palavras
    const isPriceEntry = m.alertKind === 'price';
    const hits = isPriceEntry ? null : findHits(m.text, extraTexts(m));
    const tagWords = hits ? hits.words : (m.alertWords && m.alertWords.length ? m.alertWords : null);
    if (tagWords) {
      b.classList.add('tgx-hit');
      if (isPriceEntry) b.classList.add('tgx-hit-price');
      const tag = document.createElement('div');
      tag.className = 'tgx-hit-tag';
      tag.textContent = (isPriceEntry ? '' : '🔔 ') + tagWords.join(', ');
      b.appendChild(tag);
    }

    if (settings.priceOn && m.pv) {
      b.classList.add('tgx-pv', 'tgx-pv-' + (['good', 'ok', 'bad', 'new'].includes(m.pv.cls) ? m.pv.cls : 'new')); // borda em volta da mensagem inteira
      const pt = document.createElement('div');
      pt.className = 'tgx-price ' + m.pv.cls;
      pt.textContent = m.pv.label;
      b.appendChild(pt);
    }

    const media = mediaNode(m);
    if (media) b.appendChild(media);

    if (m.text) {
      const text = document.createElement('div');
      text.className = 'tgx-text';
      fillText(text, m);
      b.appendChild(text);
    }

    const meta = document.createElement('div');
    meta.className = 'tgx-meta';
    if (m.more > 0) {
      const more = document.createElement('span');
      more.textContent = `+${m.more} anterior(es)`;
      meta.appendChild(more);
    }
    // botão de encaminhar (só nas mensagens completas, que têm o número da mensagem original)
    if (m.peerId && m.mid) {
      const fwd = document.createElement('button');
      fwd.className = 'tgx-fwd';
      fwd.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 5l7 7-7 7v-4.2c-5.2 0-8.6 1.5-11 5.2 .9-5.6 4.4-9.9 11-10.8V5z"/></svg>';
      const quickName = (settings.quickForwardName || '').trim();
      fwd.title = quickName
        ? `Encaminhar direto para "${quickName}" (Shift+clique: escolher outro destino)`
        : 'Encaminhar para outro grupo';
      if (m.fwd && m.fwd.length) { fwd.classList.add('done'); fwd.title = 'Já encaminhada. ' + fwd.title; }
      fwd.setAttribute('aria-label', fwd.title);
      fwd.addEventListener('click', (e) => {
        e.stopPropagation();
        if (e.shiftKey || !(settings.quickForwardName || '').trim()) openPicker(m);
        else quickForward(m, fwd);
      });
      b.appendChild(fwd);
    }
    const time = document.createElement('span');
    time.textContent = fmtTime(m.time);
    meta.appendChild(time);
    b.appendChild(meta);

    // Clicar no NOME DO GRUPO (em cima do balão) abre a conversa original.
    // O resto do balão não faz nada ao clicar, para você poder selecionar e copiar o texto.
    from.title = 'Abrir a conversa original';
    from.addEventListener('click', (e) => {
      e.stopPropagation();
      closeAlerts();
      closeOverlay();
      const chat = getChats().find((c) => (m.peerId && c.peerId === m.peerId) || c.title === m.title);
      if (chat) clickLikeUser(chat.el);
    });
    return b;
  }

  // --- posição de leitura do chat "Novas mensagens" ---
  // Cada mensagem tem a sua marca "seen": só é marcada quando o balão realmente apareceu na tela.
  const nodes = new Map();      // uid -> elemento do balão
  let dividerEl = null;         // divisor "N mensagens novas"
  let aligning = false;         // true = ainda posicionando a conversa ao abrir
  let alignTimer = null;

  const topOf = (el) => el.getBoundingClientRect().top - msgsEl.getBoundingClientRect().top + msgsEl.scrollTop;
  const unseenCount = () => {
    let n = 0;
    for (const m of messages) if (!m.seen) n++;
    return n;
  };
  const firstUnseenIdx = () => messages.findIndex((m) => !m.seen);

  // ao abrir: mostra a última mensagem vista, com as novas logo abaixo
  function align() {
    const f = firstUnseenIdx();
    if (f === -1) { msgsEl.scrollTop = msgsEl.scrollHeight; return; } // tudo visto: vai para a última
    if (f === 0) { msgsEl.scrollTop = 0; return; }                    // nada visto: começa da primeira
    const prev = nodes.get(messages[f - 1].uid);
    if (prev) msgsEl.scrollTop = Math.max(0, topOf(prev) - 8);
    else if (dividerEl) msgsEl.scrollTop = Math.max(0, topOf(dividerEl) - 40);
  }

  function beginAlign() {
    aligning = true;
    align();
    clearTimeout(alignTimer);
    // fotos ainda carregando mudam a altura: reposiciona por até 2s, a menos que você mexa na rolagem
    alignTimer = setTimeout(() => { aligning = false; markSeen(); }, 2000);
  }

  function stopAlign() {
    aligning = false;
    clearTimeout(alignTimer);
  }

  ['wheel', 'touchstart', 'mousedown', 'keydown'].forEach((t) =>
    msgsEl.addEventListener(t, () => { stopAlign(); pauseMark = false; }, { passive: true })
  );

  // ----- marcar como lida na conversa original -----
  // O Telegram só sabe marcar "até a mensagem X". Por isso só marcamos até onde TODAS as mensagens
  // anteriores daquela conversa (inclusive as repetidas que foram ignoradas) já foram vistas.
  const readSent = new Map(); // peerId -> maior mid já enviado como lido

  function entriesForPeer(peerId) {
    const out = [];
    messages.forEach((x) => {
      if (x.peerId === peerId && x.mid) out.push({ mid: x.mid, seen: !!x.seen });
      (x.dups || []).forEach((d) => { if (d.peerId === peerId) out.push({ mid: d.mid, seen: !!x.seen }); });
    });
    return out.sort((a, b) => a.mid - b.mid);
  }

  function syncReads(batch) {
    if (!CFG.markReadOnOriginal) return;
    const mm = api();
    if (!mm) return;

    const peers = new Set();
    batch.forEach((x) => {
      if (x.peerId && x.mid) peers.add(x.peerId);
      (x.dups || []).forEach((d) => peers.add(d.peerId)); // as repetidas ignoradas também ficam como lidas
    });

    peers.forEach((peerId) => {
      let upTo = 0;
      for (const e of entriesForPeer(peerId)) {
        if (!e.seen) break;
        upTo = e.mid;
      }
      if (!upTo || upTo <= (readSent.get(peerId) || 0)) return;
      readSent.set(peerId, upTo);
      let pending;
      try {
        pending = mm.appMessagesManager.readHistory({ peerId, maxId: upTo });
      } catch (e) {
        pending = Promise.reject(e);
      }
      Promise.resolve(pending).catch((e) => {
        lastError = (e && e.message) || String(e);
        log('erro ao marcar como lida', peerId, e);
      });
    });
  }

  // Depois de um salto da pesquisa, só volta a marcar quando você mexer na rolagem (roda do mouse, toque, barra).
  let pauseMark = false;

  // Marca como "vista" a mensagem mais embaixo que está na tela e TUDO que vem antes dela (de onde você está para trás).
  // Com markEverythingBehind desligado, marca só o que realmente apareceu na tela.
  function markSeen() {
    if (!isOpen() || aligning || pauseMark || !messages.length) return;
    const box = msgsEl.getBoundingClientRect();
    const isOnScreen = (n) => {
      const r = n.getBoundingClientRect();
      if (r.height === 0) return false;
      const visible = Math.min(r.bottom, box.bottom) - Math.max(r.top, box.top);
      return visible >= Math.min(r.height * 0.8, box.height * 0.5);
    };

    const newly = [];
    if (CFG.markEverythingBehind) {
      let maxIdx = -1;
      for (let i = messages.length - 1; i >= 0; i--) {
        const n = nodes.get(messages[i].uid);
        if (n && isOnScreen(n)) { maxIdx = i; break; }
      }
      for (let i = 0; i <= maxIdx; i++) if (!messages[i].seen) newly.push(messages[i]);
    } else {
      messages.forEach((m) => {
        const n = !m.seen && nodes.get(m.uid);
        if (n && isOnScreen(n)) newly.push(m);
      });
    }

    if (!newly.length) return;
    newly.forEach((m) => { m.seen = true; });
    save();
    syncReads(newly);
    updateItem();
    updateCount();
  }

  let seenDebounce = null;
  msgsEl.addEventListener('scroll', () => {
    clearTimeout(seenDebounce);
    seenDebounce = setTimeout(markSeen, 200);
  });

  // só rola sozinho se "Seguir novas mensagens" estiver ligado
  function keepBottom() {
    if (followNew) msgsEl.scrollTop = msgsEl.scrollHeight;
  }

  function onImageLoaded() {
    if (aligning && !continuous && !continuousUp) align();
    else keepBottom();
  }

  function goToFirstUnseen() {
    const m = messages.find((x) => !x.seen);
    const node = m && nodes.get(m.uid);
    if (!node) return;
    stopAlign();
    msgsEl.scrollTop = Math.max(0, topOf(node) - 60);
  }

  // o número de mensagens não lidas aparece embaixo dos botões do canto superior direito
  function updateCount() {
    const n = unseenCount();
    const lab = overlay.querySelector('#tgx-unseen');
    if (lab) {
      lab.style.display = n > 0 ? 'block' : 'none';
      lab.textContent = n === 1 ? '1 não lida' : `${n} não lidas`; // número exato, sem limite de 99+
    }
    const btn = overlay.querySelector('#tgx-allseen');
    if (btn) {
      btn.title = n > 0
        ? `Marcar as ${n} mensagens não lidas como lidas (também nas conversas originais)`
        : 'Tudo lido';
    }
  }

  function emptyNote() {
    const e = document.createElement('div');
    e.className = 'tgx-empty';
    e.textContent = 'As novas mensagens das suas conversas vão aparecer aqui.';
    return e;
  }

  function makeDivider(n) {
    const d = document.createElement('div');
    d.className = 'tgx-divider';
    d.textContent = n === 1 ? '1 mensagem nova' : `${n} mensagens novas`;
    return d;
  }

  // reconstrói tudo (só ao abrir o chat ou ao limpar)
  function renderAll() {
    msgsEl.textContent = '';
    nodes.clear();
    dividerEl = null;
    if (!messages.length) {
      msgsEl.appendChild(emptyNote());
    } else {
      const f = firstUnseenIdx();
      messages.forEach((m, i) => {
        if (f > 0 && i === f) {
          dividerEl = makeDivider(unseenCount());
          msgsEl.appendChild(dividerEl);
        }
        const n = bubbleFor(m);
        nodes.set(uidOf(m), n);
        msgsEl.appendChild(n);
      });
    }
    updateCount();
    prefetchMedia(messages); // busca de uma vez as mensagens com foto que o Telegram ainda não tem
    prevMatches = [];
    if (searchOpen() && searchInput.value.trim()) runSearch(false);
    else if (isOpen()) beginAlign();
  }

  let lastRect = '';
  function placeOverlay() {
    const leftCol = document.querySelector('#column-left') || document.querySelector('#LeftColumn');
    const center = document.querySelector('#column-center') || document.querySelector('#MiddleColumn');
    const L = leftCol ? leftCol.getBoundingClientRect() : null;
    const C = center ? center.getBoundingClientRect() : null;

    // começa onde a lista de conversas TERMINA (em algumas larguras o Telegram deixa a lista por cima da coluna central)
    let x0 = 0;
    let x1 = window.innerWidth;
    if (L && L.width > 0) x0 = Math.max(x0, L.right);
    if (C && C.width > 0) {
      x0 = Math.max(x0, C.left);
      x1 = Math.min(x1, C.right);
    }
    // janela estreita (lista ocupa quase tudo): o painel usa a tela inteira, como uma conversa aberta no celular
    if (x1 - x0 < 280) { x0 = 0; x1 = window.innerWidth; }

    // ocupa a altura inteira da janela (sem faixas do Telegram em cima e embaixo)
    const top = 0;
    const height = window.innerHeight;
    const r = { left: x0, top, width: x1 - x0, height };
    const key = [r.left, r.top, r.width, r.height].map(Math.round).join(',');
    if (key === lastRect) return; // nada mudou: não mexe no layout
    lastRect = key;
    Object.assign(overlay.style, {
      left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px',
    });
  }

  function isOpen() { return overlay.classList.contains('open'); }

  function openOverlay() {
    overlay.dataset.theme = isDark() ? 'dark' : 'light';
    placeOverlay();
    overlay.classList.add('open'); // precisa estar visível antes de posicionar a rolagem
    item.classList.add('tgx-on');
    renderAll();
    save();
    updateItem();
  }

  function closeOverlay() {
    closeSearch();
    stopAlign();
    markSeen(); // guarda até onde você leu
    overlay.classList.remove('open');
    item.classList.remove('tgx-on');
  }

  // O item fica dentro da barra lateral do Telegram. Para o Telegram não reagir aos nossos cliques
  // (seleção, menus, etc.), interceptamos os eventos antes de qualquer outro código da página.
  ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'dblclick', 'contextmenu', 'click']
    .forEach((type) => {
      window.addEventListener(type, (e) => {
        if (!item.contains(e.target)) return;
        e.stopPropagation();
        if (type === 'click') (isOpen() ? closeOverlay() : openOverlay());
      }, true);
    });
  overlay.querySelector('#tgx-close').addEventListener('click', closeOverlay);
  overlay.querySelector('#tgx-unseen').addEventListener('click', goToFirstUnseen);
  overlay.querySelector('#tgx-allseen').addEventListener('click', () => {
    const pending = messages.filter((m) => !m.seen);
    if (!pending.length) return;
    if (!window.confirm(`Marcar as ${pending.length} mensagens não vistas como vistas (e como lidas nas conversas originais)?`)) return;
    pending.forEach((m) => { m.seen = true; });
    save();
    syncReads(pending);
    updateItem();
    updateCount();
  });
  overlay.querySelector('#tgx-clear').addEventListener('click', () => {
    messages = [];
    unseen = 0;
    save(); // as chaves em "seen" continuam: o que você limpou não volta
    renderAll();
    updateItem();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && isOpen()) closeOverlay(); });

  document.addEventListener('click', (e) => {
    if (!isOpen()) return;
    if (item.contains(e.target) || overlay.contains(e.target)) return;
    if (e.target.closest && e.target.closest('ul.chatlist, .chat-list')) closeOverlay();
  }, true);

  window.addEventListener('resize', () => { if (isOpen()) placeOverlay(); });

  /* ---------------------------------------------------------
   * PESQUISA NO CHAT "NOVAS MENSAGENS"
   * Procura no texto, no nome do grupo/remetente e em links/títulos. Ignora maiúsculas e acentos.
   * ------------------------------------------------------- */
  const searchBar = overlay.querySelector('#tgx-searchbar');
  const searchInput = overlay.querySelector('#tgx-search-input');
  const searchCount = overlay.querySelector('#tgx-search-count');
  const searchBtn = overlay.querySelector('#tgx-search-btn');

  let searchTerm = '';      // termo já sem acento/maiúscula
  let matches = [];         // mensagens que combinam (da mais antiga para a mais recente)
  let curIdx = -1;
  let prevMatches = [];     // mensagens que estão com destaque na tela
  let searchTimer = null;

  const searchOpen = () => searchBar.classList.contains('open');

  function rangesFor(text, f) {
    const { s, map } = fold(text);
    const out = [];
    let from = 0, idx;
    while ((idx = s.indexOf(f, from)) !== -1) {
      const end = idx + f.length;
      from = end;
      let e = end;
      while (e < map.length && map[e] === map[e - 1]) e++;
      out.push([map[idx], e < map.length ? map[e] : text.length]);
    }
    return out;
  }

  function messageMatches(m, f) {
    if (fold(m.text || '').s.includes(f)) return true;
    if (fold(m.title || '').s.includes(f)) return true;
    if (m.sender && fold(m.sender).s.includes(f)) return true;
    return extraTexts(m).some((x) => fold(String(x)).s.includes(f));
  }

  function restoreHighlights() {
    prevMatches.forEach((m) => {
      const node = nodes.get(m.uid);
      if (!node) return;
      node.classList.remove('tgx-cur');
      const t = node.querySelector('.tgx-text');
      if (t && m.text) fillText(t, m);
    });
    prevMatches = [];
  }

  function paintCount() {
    if (!searchTerm) searchCount.textContent = '';
    else if (!matches.length) searchCount.textContent = 'Nada';
    else searchCount.textContent = `${curIdx + 1}/${matches.length}`;
  }

  function markCurrent(scroll) {
    matches.forEach((m, i) => {
      const node = nodes.get(m.uid);
      if (node) node.classList.toggle('tgx-cur', i === curIdx);
    });
    paintCount();
    if (!scroll || curIdx < 0) return;
    const node = nodes.get(matches[curIdx].uid);
    if (!node) return;
    stopAlign();
    pauseMark = true; // salto pela pesquisa: não marca nada até você rolar por conta própria
    msgsEl.scrollTop = Math.max(0, topOf(node) - Math.max(20, (msgsEl.clientHeight - node.offsetHeight) / 2));
  }

  function runSearch(keepCurrent) {
    const keepUid = keepCurrent && matches[curIdx] ? matches[curIdx].uid : null;
    restoreHighlights();
    searchTerm = fold(searchInput.value.trim()).s.trim();
    matches = [];
    curIdx = -1;

    if (searchTerm) {
      messages.forEach((m) => { if (nodes.has(m.uid) && messageMatches(m, searchTerm)) matches.push(m); });
      matches.forEach((m) => {
        const t = nodes.get(m.uid).querySelector('.tgx-text');
        if (t && m.text) {
          const r = rangesFor(m.text, searchTerm);
          if (r.length) fillText(t, m, r);
        }
      });
      prevMatches = matches.slice();
      if (matches.length) {
        const keep = keepUid ? matches.findIndex((x) => x.uid === keepUid) : -1;
        curIdx = keep >= 0 ? keep : matches.length - 1; // começa pela mais recente
      }
    }
    markCurrent(!keepCurrent);
  }

  function stepSearch(dir) {
    if (!matches.length) return;
    curIdx = (curIdx + dir + matches.length) % matches.length;
    markCurrent(true);
  }

  function openSearch() {
    searchBar.classList.add('open');
    overlay.classList.add('searching');
    searchBtn.classList.add('on');
    searchInput.focus();
    searchInput.select();
    if (searchInput.value) runSearch(false);
  }

  function closeSearch() {
    clearTimeout(searchTimer);
    restoreHighlights();
    searchBar.classList.remove('open');
    overlay.classList.remove('searching');
    searchBtn.classList.remove('on');
    searchInput.value = '';
    searchTerm = '';
    matches = [];
    curIdx = -1;
    paintCount();
  }

  searchBtn.addEventListener('click', () => (searchOpen() ? closeSearch() : openSearch()));
  overlay.querySelector('#tgx-search-close').addEventListener('click', closeSearch);
  overlay.querySelector('#tgx-search-prev').addEventListener('click', () => stepSearch(-1));
  overlay.querySelector('#tgx-search-next').addEventListener('click', () => stepSearch(1));
  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => runSearch(false), 150);
  });
  // o Telegram não deve reagir às teclas digitadas aqui
  ['keydown', 'keyup', 'keypress'].forEach((t) => searchInput.addEventListener(t, (e) => {
    e.stopPropagation();
    if (t !== 'keydown') return;
    if (e.key === 'Enter') { e.preventDefault(); stepSearch(e.shiftKey ? -1 : 1); }
    else if (e.key === 'Escape') { e.preventDefault(); closeSearch(); }
  }));

  /* ---------------------------------------------------------
   * ADICIONAR MENSAGENS AO CHAT
   * ------------------------------------------------------- */
  /* DEDUPE-START */
  // Mensagens repetidas entre grupos: mostra só a primeira e ignora as parecidas que chegarem dentro da janela.
  // Compara o CONTEÚDO (sem links, emojis, acentos e maiúsculas), então a mesma promoção com link diferente em cada grupo conta como repetida.
  let dupSkipped = 0;
  const sigCache = new WeakMap();

  // palavras que não ajudam a identificar o produto
  const STOP = new Set(('de da do das dos e ou a o as os um uma uns umas para por com sem em no na nos nas ao aos que se ja so mais ate ' +
    'cupom cupons codigo link links produto produtos compre compra comprar aqui app aplicativo moedas moeda frete gratis gratuito ' +
    'parcelado parcelas parcela juros cartao credito pix boleto desconto descontos oferta ofertas promocao promocoes promo preco precos estoque ' +
    'sujeitos sujeito alteracao verifique disponivel antes finalizar confira nossos nosso outros grupos grupo anuncio publicidade ' +
    'quero receber alerta deste desta este esta isso novo nova agora hoje corre aproveite imperdivel apenas somente ' +
    'ver clique acesse entrar canal loja oficial vendido entregue reais real off ate ainda tambem pelo pela pelos pelas seu sua seus suas ' +
    'r rs').split(' '));

  function parsePrice(str) {
    let t = str.trim();
    if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.');
    else if (/^\d{1,3}(\.\d{3})+$/.test(t)) t = t.replace(/\./g, '');
    return parseFloat(t);
  }

  // identifica o PRODUTO pelo link (mesmo que cada grupo use um link de afiliado diferente)
  function productIds(m) {
    const urls = (m.text || '').match(/https?:\/\/\S+/gi) || [];
    (m.entities || []).forEach((e) => { if (e && e.url) urls.push(e.url); });
    const ids = new Set();
    urls.forEach((u0) => {
      let u = u0;
      try { u = decodeURIComponent(u0); } catch (e) { /* mantém */ }
      let r;
      if ((r = u.match(/\/(?:dp|gp\/product|gp\/aw\/d|exec\/obidos\/ASIN)\/([A-Z0-9]{10})/i))) ids.add('az' + r[1].toUpperCase());
      if ((r = u.match(/MLB-?(\d{7,})/i))) ids.add('ml' + r[1]);
      if ((r = u.match(/aliexpress[^\s]*\/item\/(\d{8,})/i))) ids.add('ae' + r[1]);
      if ((r = u.match(/shopee[^\s]*[./-]i\.(\d+\.\d+)/i)) || (r = u.match(/shopee[^\s]*\/product\/(\d+\/\d+)/i))) ids.add('sp' + r[1]);
      if ((r = u.match(/kabum\.com\.br\/produto\/(\d+)/i))) ids.add('kb' + r[1]);
      if ((r = u.match(/magazine[a-z]*\.com\.br\/[^\s?#]*\/p\/([a-z0-9]+)/i))) ids.add('mg' + r[1].toLowerCase());
    });
    return ids;
  }

  // "oferta" = preços + palavras do produto + códigos de cupom
  function offerOf(rawText, m) {
    const prices = new Set();
    const priceRe = /(?:r\$|rs\$?)\s*(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)|(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*(?:\$|reais)/gi;
    let mm;
    while ((mm = priceRe.exec(rawText)) !== null) {
      const v = parsePrice(mm[1] || mm[2]);
      if (v > 0 && isFinite(v)) prices.add(Math.round(v * 100));
    }

    // cupons: tudo entre crases e códigos em maiúsculas com número (AESUPER5, AEMEGA8...)
    const coupons = new Set();
    (rawText.match(/`[^`\n]{3,30}`/g) || []).forEach((c) => {
      const k = c.replace(/`/g, '').replace(/\s+/g, '').toLowerCase();
      if (k.length >= 4) coupons.add(k);
    });
    (rawText.match(/\b[A-Z]{2,}[A-Z0-9]*\d[A-Z0-9]*\b/g) || []).forEach((c) => {
      if (c.length >= 5) coupons.add(c.toLowerCase());
    });

    const body = rawText
      .replace(/`[^`\n]*`/g, ' ')
      .replace(/https?:\/\/\S+|www\.\S+|\bt\.me\/\S+|\b[\w-]+\.(?:com|br|me|ly|to|link|app)(?:\.[a-z]{2})?\b\S*/gi, ' ')
      .replace(priceRe, ' ');
    const core = new Set(
      fold(body).s.split(/[^\p{L}\p{N}]+/u)
        .filter((w) => (w.length >= 2 || /^\d$/.test(w)) && !STOP.has(w) && !/^\d+x$/.test(w))
    );
    return { prices, coupons, core, ids: m ? productIds(m) : new Set() };
  }

  function sigOf(m) {
    if (sigCache.has(m)) return sigCache.get(m);
    const t = (m.text || '')
      .replace(/https?:\/\/\S+|www\.\S+|\bt\.me\/\S+|\b[\w-]+\.(?:com|br|me|ly|to|link|app)(?:\.[a-z]{2})?\/\S*/gi, ' ');
    const tokens = fold(t).s.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2 || /^\d$/.test(w));
    const set = new Set(tokens);
    const fileId = (m.media && m.media.fileId) || null;
    const sig = tokens.length || fileId
      ? {
          key: tokens.join(' '), set, n: set.size, fileId, hasDigit: /\d/.test(tokens.join(' ')),
          nums: new Set(tokens.filter((w) => /^\d+$/.test(w) && w !== '00')),
          offer: CFG.dedupeByOffer && m.text ? offerOf(m.text, m) : null,
        }
      : null;
    sigCache.set(m, sig);
    return sig;
  }

  function jaccard(a, b) {
    let inter = 0;
    a.set.forEach((w) => { if (b.set.has(w)) inter++; });
    const union = a.n + b.n - inter;
    return union ? inter / union : 0;
  }

  function sameNums(a, b) {
    if (a.nums.size !== b.nums.size) return false;
    for (const x of a.nums) if (!b.nums.has(x)) return false;
    return true;
  }

  // mesma oferta: mesmo preço + mesmo produto (ou mesmo cupom), mesmo que o resto do texto seja bem diferente
  function sameOffer(a, b) {
    const A = a.offer, B = b.offer;
    if (!A || !B) return false;
    // mesmo produto pelo link: igual se o preço bate (ou se algum dos dois não traz preço)
    let sameId = false;
    A.ids.forEach((x) => { if (B.ids.has(x)) sameId = true; });
    if (sameId) {
      if (!A.prices.size || !B.prices.size) return true;
      let pm = false;
      A.prices.forEach((p) => { if (B.prices.has(p)) pm = true; });
      return pm;
    }
    if (!A.prices.size || !B.prices.size) return false;
    let priceMatch = false;
    A.prices.forEach((p) => { if (B.prices.has(p)) priceMatch = true; });
    if (!priceMatch) return false;

    let shared = 0;
    A.core.forEach((w) => { if (B.core.has(w)) shared++; });
    let sharedCoupon = false;
    A.coupons.forEach((c) => { if (B.coupons.has(c)) sharedCoupon = true; });
    const small = Math.min(A.core.size, B.core.size);

    if (sharedCoupon && shared >= 2) return true;           // mesmo preço + mesmo cupom + 2 palavras do produto
    if (shared >= 3) return true;                           // mesmo preço + 3 palavras do produto em comum
    if (shared >= 2 && small > 0 && shared / small >= 0.6) return true; // textos curtos
    if (shared >= 2 && shared / Math.max(A.core.size, B.core.size, 1) >= 0.4) return true; // mesmo preço e boa parte do texto
    return false;
  }

  function similar(a, b) {
    if (!a || !b) return false;
    // texto idêntico (precisa ter conteúdo suficiente para não esconder "bom dia", "obrigado"...)
    if (a.key && a.key === b.key && (a.n >= 4 || (a.n >= 2 && a.hasDigit))) return true;
    // mesma imagem/arquivo encaminhado
    if (a.fileId && a.fileId === b.fileId && (!a.n || !b.n || jaccard(a, b) >= 0.5)) return true;
    // texto quase igual (preço escrito diferente, emoji diferente, uma palavra a mais...)
    // (os números precisam ser os mesmos: "por 399" e "por 299" são ofertas diferentes)
    if (a.n >= 4 && b.n >= 4 && sameNums(a, b) && jaccard(a, b) >= CFG.dedupeSimilarity) return true;
    // mesma oferta com texto diferente
    if (CFG.dedupeByOffer && sameOffer(a, b)) return true;
    return false;
  }

  // Memória das últimas mensagens aceitas: continua valendo mesmo depois de limpar o chat ou de a mensagem sair da lista.
  let recent = (store.get('tgx_recent_v1', []) || []).filter((r) => r && r.time);
  function rememberRecent(m) {
    recent.push({
      peerId: m.peerId, mid: m.mid, time: m.time, text: (m.text || '').slice(0, 1500),
      entities: (m.entities || []).filter((e) => e && e.url).map((e) => ({ url: e.url })),
      media: m.media && m.media.fileId ? { fileId: m.media.fileId } : null,
    });
    const lim = Date.now() - 6 * 3600000;
    recent = recent.filter((r) => r.time >= lim).slice(-300);
    store.set('tgx_recent_v1', recent);
  }

  const dedupeApplies = (m) => !CFG.dedupeOnlyGroups || !m.peerId || m.peerId < 0;

  function removeFromFeed(o) {
    const i = messages.indexOf(o);
    if (i >= 0) messages.splice(i, 1);
    const n = nodes.get(o.uid);
    if (n) { n.remove(); nodes.delete(o.uid); }
  }

  function dedupeBatch(batch) {
    if (!settings.dedupeOn) return batch;
    const windowMs = Math.max(1, Number(settings.dedupeMinutes) || 10) * 60000;
    const accepted = [];
    const alreadySeen = []; // mensagens mantidas que já foram vistas e ganharam uma repetida nova

    [...batch].sort((a, b) => a.time - b.time).forEach((m) => {
      const sig = dedupeApplies(m) ? sigOf(m) : null;
      if (!sig) { accepted.push(m); return; }

      const dup = messages.concat(accepted).find((o) =>
        o !== m && dedupeApplies(o) && Math.abs(o.time - m.time) <= windowMs && similar(sigOf(o), sig));
      if (!dup) {
        const old = recent.find((o) => !(o.peerId === m.peerId && o.mid === m.mid) &&
          Math.abs(o.time - m.time) <= windowMs && similar(sigOf(o), sig));
        if (old) { // a primeira já saiu da lista (limpa/antiga): ignora a repetida e só marca como lida
          dupSkipped++;
          if (m.peerId && m.mid) setTimeout(() => syncReads([{ peerId: m.peerId, mid: m.mid, seen: true, dups: [] }]), 0);
          return;
        }
        accepted.push(m);
        return;
      }

      dupSkipped++;
      const ref = (x) => (x.peerId && x.mid ? [{ peerId: x.peerId, mid: x.mid }] : []);

      // Repetida ignorada: guardamos onde ela está, para marcá-la como lida na conversa original
      // junto com a mensagem que ficou (e já, se essa mensagem já foi vista).
      if (dup.time <= m.time || dup.seen) {
        dup.dups = (dup.dups || []).concat(ref(m));
        if (dup.seen) alreadySeen.push(dup);
        return;
      }

      // esta é anterior à que já estava no chat (acontece ao carregar as não lidas antigas): fica ela
      m.dups = (m.dups || []).concat(dup.dups || [], ref(dup));
      if (messages.indexOf(dup) >= 0) removeFromFeed(dup);
      else { const ai = accepted.indexOf(dup); if (ai >= 0) accepted.splice(ai, 1); }
      accepted.push(m);
    });
    if (alreadySeen.length) setTimeout(() => syncReads(alreadySeen), 0);
    accepted.forEach(rememberRecent);
    return accepted;
  }
  /* DEDUPE-END */

  /* ---------------------------------------------------------
   * O PREÇO COMPENSA? Compara com os preços do MESMO produto que o script já viu.
   * Os preços ficam no banco do navegador (IndexedDB), que aguenta muito mais coisa que o localStorage.
   * Entram por dois caminhos: as mensagens que chegam e a leitura do histórico das conversas (seção mais abaixo).
   * ------------------------------------------------------- */
  const PDB_NAME = 'tgx-precos';
  const PDB_MAX = 60000;     // máximo de produtos guardados (os que não aparecem há mais tempo saem primeiro)
  const PDB_POINTS = 80;     // preços guardados por produto (os mais recentes); o MENOR de todos é sempre lembrado
  const PDB_SAME_MIN = 360;  // minutos: o mesmo preço repetido nessa janela conta como a mesma oferta (uma vez só)
  const PDB_MIN_DROP = 100;  // centavos: os centavos não contam; só é "menor preço" se for pelo menos R$ 1,00 mais barato que o menor já visto
  const PRICE_T0 = Date.UTC(2020, 0, 1);
  const toMin = (ms) => Math.round((ms - PRICE_T0) / 60000);
  const fromMin = (t) => PRICE_T0 + t * 60000;

  const PDB = {
    ready: false, failed: false, err: '', stage: 'opening', db: null,
    items: new Map(),   // n -> produto
    byId: new Map(),    // código do produto no link (Amazon, Mercado Livre...) -> produto
    byWord: new Map(),  // palavra do título -> conjunto de produtos
    next: 1, dirty: new Set(), dels: new Set(), metaDirty: false, timer: 0, migrated: false, fails: 0,
    sd: new Set(), track: false, // sd = produtos esperando para ir ao GitHub; track = a sincronização está em uso
  };
  // progresso da leitura do histórico (fica guardado junto, na tabela "meta" do mesmo banco)
  let histState = { chats: {}, read: 0, priced: 0 };
  const pdbWait = []; // mensagens que chegaram antes do banco abrir

  const idbReq = (r) => new Promise((res, rej) => {
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error || new Error('erro no banco'));
  });
  const idbDone = (tx) => new Promise((res, rej) => {
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error || new Error('erro ao gravar'));
    tx.onabort = () => rej(tx.error || new Error('gravação cancelada'));
  });

  // mesma palavra = mesmo texto na memória (economiza bastante com dezenas de milhares de produtos)
  const WORDS = new Map();
  const intern = (w) => { let x = WORDS.get(w); if (x === undefined) { WORDS.set(w, w); x = w; } return x; };

  function pdbIndex(e) {
    e.words = e.words.map(intern);
    e.ids.forEach((i) => { if (!PDB.byId.has(i)) PDB.byId.set(i, e); });
    e.words.forEach((w) => {
      let s = PDB.byWord.get(w);
      if (!s) PDB.byWord.set(w, (s = new Set()));
      s.add(e);
    });
  }

  function pdbUnindex(e) {
    e.ids.forEach((i) => { if (PDB.byId.get(i) === e) PDB.byId.delete(i); });
    e.words.forEach((w) => {
      const s = PDB.byWord.get(w);
      if (s) { s.delete(e); if (!s.size) PDB.byWord.delete(w); }
    });
  }

  function pdbNew(ids, words) {
    const e = { n: PDB.next++, ids: ids.slice(0, 6), words: words.slice(0, 14), h: [], min: 0, minAt: 0, last: 0, cnt: 0 };
    PDB.items.set(e.n, e);
    pdbIndex(e);
    return e;
  }

  function pdbReady() {
    PDB.ready = true;
    pdbWait.splice(0).forEach((b) => { try { addMessages(b); } catch (e) { log('erro nas mensagens em espera', e); } });
  }

  async function pdbInit() {
    try {
      if (typeof indexedDB === 'undefined' || !indexedDB) throw new Error('este navegador não tem banco de dados (IndexedDB)');
      const db = await new Promise((res, rej) => {
        let r;
        try { r = indexedDB.open(PDB_NAME, 1); } catch (e) { rej(e); return; }
        r.onupgradeneeded = () => {
          r.result.createObjectStore('products', { keyPath: 'n' });
          r.result.createObjectStore('meta');
        };
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error || new Error('não consegui abrir o banco'));
        r.onblocked = () => rej(new Error('o banco está em uso por outra aba'));
      });
      if (PDB.ready) { try { db.close(); } catch (e) { /* ignora */ } return; } // passou do tempo: segue só na memória
      PDB.stage = 'loading';
      const tx = db.transaction(['products', 'meta'], 'readonly');
      const [all, hs] = await Promise.all([
        idbReq(tx.objectStore('products').getAll()),
        idbReq(tx.objectStore('meta').get('hist')),
      ]);
      if (hs && typeof hs === 'object' && hs.chats) {
        histState = { chats: hs.chats, read: hs.read || 0, priced: hs.priced || 0, me: hs.me || 0 };
      }
      for (let i = 0; i < all.length; i++) {
        const e = all[i];
        if (!e || !e.n || !Array.isArray(e.words) || !Array.isArray(e.h)) continue;
        if (!Array.isArray(e.ids)) e.ids = [];
        PDB.items.set(e.n, e);
        pdbIndex(e);
        if (e.sd) PDB.sd.add(e.n);
        if (e.n >= PDB.next) PDB.next = e.n + 1;
        if (i % 8000 === 7999) await sleep(0); // respira: não trava a tela enquanto carrega
      }
      PDB.db = db;
      if (!all.length) pdbMigrateV1();
    } catch (e) {
      PDB.failed = true;
      PDB.err = (e && e.message) || String(e);
    }
    if (!PDB.ready) pdbReady();
  }

  // versão antiga (7.8 e anteriores) guardava os preços no localStorage: traz para o banco novo
  function pdbMigrateV1() {
    const old = store.get('tgx_prices_v1', null);
    if (!Array.isArray(old) || !old.length) return;
    old.forEach((o) => {
      if (!o || !Array.isArray(o.words) || !Array.isArray(o.hist) || !o.hist.length) return;
      const e = pdbNew(Array.isArray(o.ids) ? o.ids.filter((x) => typeof x === 'string') : [], o.words.filter((x) => typeof x === 'string'));
      o.hist.forEach((h) => { if (Array.isArray(h) && h[0] > 0 && h[1] > 0) pdbAddPoint(e, toMin(h[0]), h[1]); });
      PDB.dirty.add(e.n);
    });
    PDB.migrated = true;
    pdbFlushSoon();
  }

  function pdbFlushSoon() {
    if (PDB.timer || !PDB.db || PDB.failed) return;
    PDB.timer = setTimeout(pdbFlush, 3000);
  }

  async function pdbFlush() {
    clearTimeout(PDB.timer);
    PDB.timer = 0;
    if (!PDB.db || PDB.failed || (!PDB.dirty.size && !PDB.dels.size && !PDB.metaDirty)) return;
    const put = [...PDB.dirty], del = [...PDB.dels], meta = PDB.metaDirty;
    PDB.dirty.clear(); PDB.dels.clear(); PDB.metaDirty = false;
    try {
      const tx = PDB.db.transaction(['products', 'meta'], 'readwrite');
      const ps = tx.objectStore('products');
      put.forEach((n) => { const e = PDB.items.get(n); if (e) ps.put(e); });
      del.forEach((n) => ps.delete(n));
      if (meta) tx.objectStore('meta').put(histState, 'hist');
      await idbDone(tx);
      PDB.fails = 0;
      if (PDB.migrated) {
        PDB.migrated = false;
        try { localStorage.removeItem('tgx_prices_v1'); } catch (e) { /* ignora */ }
      }
    } catch (e) {
      put.forEach((n) => PDB.dirty.add(n));
      del.forEach((n) => PDB.dels.add(n));
      if (meta) PDB.metaDirty = true;
      PDB.err = (e && e.message) || String(e);
      if (++PDB.fails >= 5) PDB.failed = true; // desiste: não adianta insistir
      else pdbFlushSoon();
    }
  }

  async function pdbClear() {
    PDB.items.clear(); PDB.byId.clear(); PDB.byWord.clear(); PDB.dirty.clear(); PDB.dels.clear(); PDB.sd.clear();
    PDB.next = 1;
    histState = { chats: {}, read: 0, priced: 0 };
    if (PDB.db) {
      try {
        const tx = PDB.db.transaction(['products', 'meta'], 'readwrite');
        tx.objectStore('products').clear();
        tx.objectStore('meta').clear();
        await idbDone(tx);
      } catch (e) { PDB.err = (e && e.message) || String(e); }
    }
    try { localStorage.removeItem('tgx_prices_v1'); } catch (e) { /* ignora */ }
  }

  // salva o que ficou pendente quando a aba é fechada ou escondida
  window.addEventListener('pagehide', () => { pdbFlush(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) pdbFlush(); });

  // passou muito tempo sem abrir o banco: segue só na memória (os preços valem até fechar a página)
  setTimeout(() => {
    if (!PDB.ready && PDB.stage === 'opening') {
      PDB.failed = true;
      PDB.err = 'o banco do navegador demorou demais para abrir';
      pdbReady();
    }
  }, 15000);

  /* ----- como achar o preço e o produto dentro do texto ----- */
  const plain = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

  // R$ 1.299,90 · R$1299 · rs 99 · 99,90$ · 50 reais
  const NUM = '\\d{1,3}(?:\\.\\d{3})+(?:,\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?';
  const PRICE_RE = new RegExp('(?<![\\p{L}\\d])(?:r\\$|rs\\$?)\\s*(' + NUM + ')|(?<![\\p{L}\\d.,])(' + NUM + ')\\s*(?:reais\\b|\\$)', 'giu');

  // o que vem ANTES do número e mostra que ele NÃO é o preço do produto
  const PRICE_SKIP_BEFORE = new RegExp('(?:' + [
    '\\d\\s*x\\s*(?:de\\s*)?',                 // 10x de R$ 89 (parcela)
    'parcelas?\\s*(?:de\\s*)?',
    '\\d\\s*vezes\\s*(?:de\\s*)?',
    '(?:acima|abaixo|minimo|maximo|compras|pedidos?)\\s+de\\s*',  // frete grátis acima de R$ 99
    '(?:frete|cupom|cupon|cashback|taxa|desconto|descontos|economia|bonus|credito|reembolso|abatimento|vale|moedas?)\\s+(?:de|do|da|no valor de|ate|de ate)\\s+',
    '(?:economize|economizando|ganhe|ganhando|frete)\\s*:?\\s*',
  ].join('|') + ')$');
  // o que vem DEPOIS do número: "R$ 20 OFF", "R$ 15 de frete", "R$ 30 de cashback"
  const PRICE_SKIP_AFTER = /^\s*(?:de\s+)?(?:off\b|desconto|cashback|de volta|de frete|de economia|\/\s*mes|por mes|ao mes)/;
  // preço antigo: "de R$ 1.299 por R$ 899", "antes: R$ ..."
  const PRICE_OLD_BEFORE = /(?:(?:^|[\s(\[])de|antes|era|valor original|preco original|preco normal|preco anterior|de tabela|tabela)\s*:?\s*$/;
  const PRICE_FROM_BEFORE = /partir\s+de\s*$/; // "a partir de R$ 49" é preço de verdade
  // preço de verdade: "por R$ 899", "apenas R$ 899", "R$ 1.299 ➡️ R$ 899"
  const PRICE_STRONG_BEFORE = /(?:\b(?:por|apenas|somente|so|agora|ficou|ficando|saindo|saiu|para)|->|=>|→|➡\uFE0F?|⇒|>>)\s*(?:(?:por|so|apenas|somente)\s*)?:?\s*$/;

  // Preço principal da oferta, em centavos (0 = não achei). Ignora parcelas, descontos, frete e o preço antigo.
  function mainPrice(text) {
    const re = new RegExp(PRICE_RE.source, PRICE_RE.flags);
    let strong = 0, normal = 0, old = 0, r;
    while ((r = re.exec(text)) !== null) {
      const v = parsePrice(r[1] || r[2]);
      const cents = Math.round(v * 100);
      if (!(v > 0) || !isFinite(v) || cents < 100 || cents > 50000000) continue;
      const before = plain(text.slice(Math.max(0, r.index - 34), r.index));
      const after = plain(text.slice(re.lastIndex, re.lastIndex + 26));
      if (PRICE_SKIP_BEFORE.test(before) || PRICE_SKIP_AFTER.test(after)) continue;
      if (PRICE_OLD_BEFORE.test(before) && !PRICE_FROM_BEFORE.test(before)) { if (!old) old = cents; continue; }
      if (PRICE_STRONG_BEFORE.test(before)) { strong = cents; break; }
      if (!normal) normal = cents;
    }
    return strong || normal || old; // o preço antigo só vale se for o único ("Preço de R$ 899")
  }

  // palavras de chamada e nomes de loja: não fazem parte do produto (só usadas aqui, não nas repetidas)
  const HEAD_STOP = new Set(('super mega relampago urgente imperdivel bomba explodiu corre aproveita aproveite liberado liberou voltou ' +
    'caiu baixou historico recorde queima saldao liquidacao top ultimas unidades exclusivo lancamento ' +
    'amazon magalu magazine americanas shopee kabum aliexpress submarino shoptime netshoes centauro carrefour mercado livre ' +
    'casasbahia fastshop pichau shein temu').split(' '));

  // palavras de uma linha (sem link, preço, %, parcelas e datas)
  function lineWords(line) {
    const t = line.replace(/https?:\/\/\S+|www\.\S+/gi, ' ')
      .replace(/(?<![\p{L}\d])(?:r\$|rs\$?)\s*[\d.,]+/giu, ' ')
      .replace(/\b\d+(?:[.,]\d+)?\s*(?:%|reais\b)/gi, ' ')
      .replace(/\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g, ' ');
    return plain(t).split(/[^\p{L}\p{N}]+/u)
      .filter((x) => (x.length >= 2 || /^\d$/.test(x)) && !STOP.has(x) && !/^\d+x$/.test(x));
  }

  // Nome do produto: palavras do título (normalmente a 1ª linha que tem texto de verdade)
  function titleWords(text) {
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 3);
    const cut = (arr) => [...new Set(arr)].slice(0, 14);
    const clean = (l) => lineWords(l).filter((x) => !HEAD_STOP.has(x));
    const real = (w) => w.filter((x) => /\p{L}{2,}/u.test(x)).length;
    for (const l of lines) {
      const w = clean(l);
      if (w.length >= 3 && real(w) >= 2) return cut(w); // a linha do título sozinha já diz o produto
    }
    return cut(lines.flatMap(clean)); // título quebrado em várias linhas ("iPhone 13" / "128GB Preto"): junta
  }

  // lista com vários produtos (3 ou mais linhas com preço e nome): não dá para saber qual preço é de qual
  function looksLikeList(text) {
    let n = 0;
    for (const l of text.split('\n')) {
      if (!/(?<![\p{L}\d])(?:r\$|rs\$?)\s*\d/iu.test(l)) continue;
      if (lineWords(l).filter((x) => /\p{L}{3,}/u.test(x)).length >= 2) n++;
    }
    return n >= 3;
  }

  function priceInfo(text, entities) {
    if (!text || text.length < 8) return null;
    const price = mainPrice(text);
    if (!price || looksLikeList(text)) return null;
    const words = titleWords(text);
    const ids = [...productIds({ text, entities })];
    if (words.length < 2 && !ids.length) return null;
    return { price, words, ids };
  }

  /* ----- achar o mesmo produto no banco ----- */
  // "iPhone 13 128GB" e "iPhone 13 256GB" NÃO são o mesmo produto: os números (capacidade, modelo, quantidade) precisam combinar
  function digitsCompatible(msgDigits, eWords) {
    if (!msgDigits.length) return true;
    const b = eWords.filter((w) => /\d/.test(w));
    if (!b.length) return true;
    const sa = new Set(msgDigits), sb = new Set(b);
    let aInB = true, bInA = true;
    sa.forEach((x) => { if (!sb.has(x)) aInB = false; });
    sb.forEach((x) => { if (!sa.has(x)) bInA = false; });
    return aInB || bInA;
  }

  // "iPhone 13" e "iPhone 13 Pro" também são produtos diferentes: palavras de versão (pro, max, plus...) têm que ser as mesmas
  const VARIANT = new Set('pro max plus ultra mini lite xl fe neo air slim turbo gt ti prime premium elite'.split(' '));
  function variantsCompatible(words, eWords) {
    const a = words.filter((w) => VARIANT.has(w)), b = eWords.filter((w) => VARIANT.has(w));
    return a.length === b.length && a.every((w) => b.includes(w));
  }

  function pdbFind(ids, words) {
    for (const i of ids) { const e = PDB.byId.get(i); if (e) return e; }
    if (words.length < 3) return null;
    const lists = [];
    for (const w of words) { const s = PDB.byWord.get(w); if (s) lists.push(s); }
    if (lists.length < 3) return null; // precisa dividir pelo menos 3 palavras com um produto guardado
    lists.sort((a, b) => a.size - b.size);
    // quem tem 3 ou mais palavras em comum aparece em pelo menos uma das (N-2) listas mais curtas
    const use = lists.length - 2;
    const mine = new Set(words);
    const digits = words.filter((w) => /\d/.test(w));
    const looked = new Set();
    let best = null, bestSh = 0;
    for (let li = 0; li < use && looked.size < 500; li++) {
      for (const e of lists[li]) {
        if (looked.has(e)) continue;
        looked.add(e);
        let sh = 0;
        for (const w of e.words) if (mine.has(w)) sh++;
        if (sh >= 3 && sh > bestSh &&
            sh / Math.min(words.length, e.words.length) >= 0.7 &&
            sh / Math.max(words.length, e.words.length) >= 0.4 &&
            digitsCompatible(digits, e.words) && variantsCompatible(words, e.words)) { best = e; bestSh = sh; }
        if (looked.size >= 500) break;
      }
    }
    return best;
  }

  // registra um preço (t em minutos, c em centavos). false = já estava registrado (mesma oferta)
  function pdbAddPoint(e, t, c) {
    const h = e.h;
    for (let i = 0; i < h.length; i += 2) if (h[i + 1] === c && Math.abs(h[i] - t) <= PDB_SAME_MIN) return false;
    e.cnt++;
    if (!e.min || c < e.min) { e.min = c; e.minAt = t; } else if (c === e.min && t > e.minAt) e.minAt = t;
    if (t > e.last) e.last = t;
    let i = h.length;
    while (i > 0 && h[i - 2] > t) i -= 2; // mantém em ordem de data
    if (h.length / 2 >= PDB_POINTS) {
      if (i === 0) return true;           // mais antigo que tudo que está guardado: só conta (o mínimo e o total já foram atualizados)
      h.splice(i, 0, t, c);
      h.splice(0, 2);                     // sai o mais antigo
    } else {
      h.splice(i, 0, t, c);
    }
    return true;
  }

  function pdbRecord(e, q, ts) {
    let changed = false;
    if (!e) { e = pdbNew(q.ids, q.words); changed = true; }
    q.ids.forEach((i) => {
      if (!e.ids.includes(i) && e.ids.length < 6) { e.ids.push(i); if (!PDB.byId.has(i)) PDB.byId.set(i, e); changed = true; }
    });
    if (pdbAddPoint(e, ts, q.price)) changed = true;
    if (changed) {
      PDB.dirty.add(e.n);
      if (PDB.track) { e.sd = (e.sd || 0) + 1; PDB.sd.add(e.n); } // vai para o GitHub na próxima sincronização
      pdbFlushSoon();
    }
    if (PDB.items.size > PDB_MAX) pdbEvict();
    return e;
  }

  function pdbLearn(q, ts) { return pdbRecord(pdbFind(q.ids, q.words), q, ts); }

  function pdbEvict() {
    const drop = [...PDB.items.values()].sort((a, b) => a.last - b.last).slice(0, Math.ceil(PDB_MAX * 0.1));
    drop.forEach((e) => {
      pdbUnindex(e);
      PDB.items.delete(e.n);
      PDB.dirty.delete(e.n);
      PDB.sd.delete(e.n);
      PDB.dels.add(e.n);
    });
    pdbFlushSoon();
  }

  const brl = (c) => 'R$ ' + (c / 100).toLocaleString('pt-BR', { minimumFractionDigits: c % 100 ? 2 : 0, maximumFractionDigits: 2 });
  const fmtDay = (t) => new Date(fromMin(t)).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit' });

  // Compara o preço com o que já foi visto ANTES desta mensagem (assim o resultado não depende da ordem em que as coisas foram lidas).
  function judge(e, price, ts) {
    const h = e.h;
    const prev = [];
    let min = 0, minAt = 0;
    for (let i = 0; i < h.length; i += 2) {
      if (h[i] >= ts) break; // a lista está em ordem de data
      const c = h[i + 1];
      prev.push(c);
      if (!min || c < min) { min = c; minAt = h[i]; } else if (c === min) minAt = h[i];
    }
    // o menor preço de todos pode ter saído da lista curta: o banco lembra dele
    if (e.min && e.minAt < ts && (!min || e.min < min || (e.min === min && e.minAt > minAt))) { min = e.min; minAt = e.minAt; }
    if (!min) return { cls: 'new', label: '⚪ Primeira vez que vejo este produto (sem histórico)', minHit: false };

    const sorted = prev.length ? [...prev].sort((a, b) => a - b) : [min];
    const med = sorted[Math.floor(sorted.length / 2)];
    const n = prev.length === h.length / 2 ? Math.max(e.cnt, prev.length) : Math.max(prev.length, 1);
    const reg = `${n} registro${n > 1 ? 's' : ''}`;
    const low = `menor: ${brl(min)} em ${fmtDay(minAt)}`;
    // só vale para produto que já tinha histórico. Os centavos não contam: precisa ser pelo menos R$ 1,00 mais barato que o menor já visto.
    // (17,10 -> 17,00 ou 16,99 não é novo mínimo; preço igual ao mínimo também não avisa)
    const cheaper = price <= min - PDB_MIN_DROP;
    const minHit = cheaper;
    let cls, label;
    if (cheaper) { cls = 'good'; label = `🟢 Menor preço que já vi! Antes: ${brl(min)} em ${fmtDay(minAt)} (${reg})`; }
    else if (price <= min) { cls = 'good'; label = `🟢 Igual ao menor preço visto (sem contar centavos): ${brl(min)} (${reg})`; }
    else if (price <= med * 0.95) { cls = 'good'; label = `🟢 Abaixo do preço comum (${brl(med)}) · ${low} (${reg})`; }
    else if (price <= med * 1.05) { cls = 'ok'; label = `🟡 Preço normal (comum ${brl(med)}) · ${low} (${reg})`; }
    else { cls = 'bad'; label = `🔴 Acima do preço comum (${brl(med)}) · ${low} (${reg})`; }
    return { cls, label, minHit };
  }

  function evaluatePrice(m) {
    if (!m.text || m.pv !== undefined) return;
    const q = priceInfo(m.text, m.entities);
    if (!q) { m.pv = null; return; }
    const ts = toMin(m.time);
    const e = pdbFind(q.ids, q.words);
    m.pv = e ? judge(e, q.price, ts) : { cls: 'new', label: '⚪ Primeira vez que vejo este produto (sem histórico)', minHit: false };
    pdbRecord(e, q, ts); // registra este preço no histórico do produto
  }

  pdbInit();

  function addMessages(batch) {
    if (!PDB.ready) { pdbWait.push(batch); return; } // o banco de preços ainda está abrindo: trata logo em seguida
    batch = dedupeBatch(batch);
    if (!batch.length) { save(); return; } // (guarda as repetidas ignoradas)
    batch.forEach((m) => { try { evaluatePrice(m); } catch (e) { m.pv = null; } });
    batch.forEach(uidOf);

    messages.push(...batch);
    // Só reordena o que vem DEPOIS da última mensagem vista. Assim, uma mensagem nova com horário mais antigo
    // não é encaixada no meio do que você já leu (onde você nunca a veria e ela ficaria pendente para sempre).
    let lastSeenIdx = -1;
    for (let k = messages.length - 1; k >= 0; k--) {
      if (messages[k].seen) { lastSeenIdx = k; break; }
    }
    messages = messages.slice(0, lastSeenIdx + 1)
      .concat(messages.slice(lastSeenIdx + 1).sort((a, b) => a.time - b.time));
    let removed = [];
    if (messages.length > CFG.maxMessages) removed = messages.splice(0, messages.length - CFG.maxMessages);

    if (isOpen()) {
      // só acrescenta os balões novos: o que já está na tela não é refeito, então a rolagem não pula
      removed.forEach((m) => {
        const n = nodes.get(m.uid);
        if (n) { n.remove(); nodes.delete(m.uid); }
      });
      const empty = msgsEl.querySelector('.tgx-empty');
      if (empty) empty.remove();

      batch.forEach((m) => {
        const idx = messages.indexOf(m);
        if (idx < 0 || nodes.has(m.uid)) return;
        let ref = null;
        for (let i = idx + 1; i < messages.length; i++) {
          const n = nodes.get(messages[i].uid);
          if (n) { ref = n; break; }
        }
        const node = bubbleFor(m);
        nodes.set(m.uid, node);
        msgsEl.insertBefore(node, ref);
      });
      updateCount();
      keepBottom();
      if (searchOpen() && searchInput.value.trim()) runSearch(true); // mantém a pesquisa atualizada
    } else {
      unseen += batch.length;
    }
    save();
    log('novas mensagens:', batch.length);
    try { feedEnqueue(batch); } catch (e) { errlog('envio', e); }
    batch.forEach(alertFor);
    batch.forEach(minPriceAlert);
  }

  /* ---------------------------------------------------------
   * MODO COMPLETO (Web K): busca as mensagens reais não lidas
   * Buscar o histórico NÃO marca as mensagens como lidas.
   * ------------------------------------------------------- */
  const syncedKey = new Map(); // peerId -> "contagem|prévia" da última sincronização
  const queue = new Map();     // peerId -> chat
  let busy = false;

  async function syncChat(c) {
    const m = api();
    if (!m) return;

    const dialog = await m.appMessagesManager.getDialogOnly(c.peerId);
    const readMax = (dialog && dialog.read_inbox_max_id) || 0;
    const unread = (dialog && dialog.unread_count) || c.unread;
    // Busca as não lidas em páginas (da mais nova para a mais antiga) até chegar no que já foi lido.
    // Antes vinham só as 20 mais recentes: num grupo com 150 não lidas, as mais antigas nunca entravam.
    const want = Math.min(Math.max(unread, 1), Math.max(CFG.maxPerChat, CFG.maxUnreadPerChat));
    const mids = [];
    const got = new Set();
    let offsetId = 0;
    for (let page = 0; page < 12 && mids.length < want; page++) {
      const lim = Math.max(1, Math.min(CFG.historyPage, want - mids.length));
      // (+1 depois da primeira página: se o Telegram devolver também a mensagem do ponto de partida, ela não ocupa o lugar de uma nova)
      const res = await m.appMessagesManager.getHistory({ peerId: c.peerId, limit: lim + (offsetId ? 1 : 0), offsetId });
      const list = ((res && res.history) || []).map((x) => (typeof x === 'number' ? x : x && x.mid)).filter(Boolean);
      const fresh = list.filter((x) => !got.has(x));
      if (!fresh.length) break; // não veio nada novo: acabou (ou o Telegram ignorou o ponto de partida)
      fresh.forEach((x) => { got.add(x); mids.push(x); });
      const oldest = Math.min(...fresh);
      if ((readMax && oldest <= readMax) || list.length < lim) break; // chegou no que já foi lido, ou no começo da conversa
      offsetId = oldest;
    }
    mids.sort((a, b) => b - a);
    if (mids.length > want) mids.length = want; // o limite vale mesmo com o "+1"

    const batch = [];
    for (const mid of mids) {
      const key = c.peerId + '_' + mid;
      if (seen.has(key)) continue;

      const msg = await m.appMessagesManager.getMessageByPeer(c.peerId, mid);
      if (!msg || msg._ !== 'message') continue;
      if (msg.pFlags && msg.pFlags.out) continue;
      if (readMax && msg.mid <= readMax) continue;

      let sender = '';
      if (c.peerId < 0 && msg.fromId && msg.fromId !== c.peerId) sender = await peerName(msg.fromId);

      seen.add(key);
      batch.push({
        peerId: c.peerId,
        mid: msg.mid,
        title: c.title,
        sender,
        text: msg.message || '',
        entities: msg.entities || [],
        media: mediaInfo(msg.media),
        time: (msg.date || Math.floor(Date.now() / 1000)) * 1000,
      });
    }

    batch.sort((a, b) => a.mid - b.mid);
    addMessages(batch);
  }

  async function processQueue() {
    if (busy || !queue.size) return;
    busy = true;
    try {
      let n = 0;
      for (const [peerId, c] of [...queue]) {
        if (n++ >= CFG.syncPerTick) break;
        queue.delete(peerId);
        try {
          await syncChat(c);
        } catch (e) {
          lastError = (e && e.message) || String(e);
          log('erro ao sincronizar', c.title, e);
        }
      }
    } finally {
      busy = false;
    }
  }

  /* ---------------------------------------------------------
   * MODO PRÉVIA (fallback, ex.: Web A): só texto da lista
   * ------------------------------------------------------- */
  const previewState = new Map();
  const startedAt = Date.now();

  function previewMode(c, idx) {
    const prev = previewState.get(c.title);
    const warm = Date.now() - startedAt > CFG.warmupMs;

    if (warm && c.unread > 0 && c.preview) {
      const isNew = prev ? c.preview !== prev.preview || c.unread > prev.unread : idx < 5;
      if (isNew) {
        const delta = prev ? c.unread - prev.unread : 1;
        addMessages([{
          title: c.title, text: c.preview, entities: [], media: null,
          time: Date.now(), more: delta > 1 ? delta - 1 : 0,
        }]);
      }
    }
    previewState.set(c.title, { preview: c.preview, unread: c.unread });
  }

  /* ---------------------------------------------------------
   * VARREDURA
   * ------------------------------------------------------- */
  let statusEl = null;
  let kLink = null;

  function scanChats() {
    const chats = getChats();
    const full = !!api();

    if (statusEl) {
      if (!chats.length) {
        statusEl.textContent = 'Lista de conversas não encontrada';
      } else {
        const unreadN = chats.filter((c) => c.unread > 0).length;
        let s = `Script v9.2 · Conversas: ${chats.length} · com não lidas: ${unreadN}${settings.dedupeOn ? ` · repetidas ignoradas: ${dupSkipped}` : ''}\n`;
        s += full ? 'Modo completo (fotos, links e formatação)' : `Modo prévia (só texto) — ${diagnose()}`;
        if (lastError) s += `\nÚltimo erro: ${lastError}`;
        statusEl.textContent = s;
      }
    }
    if (kLink) kLink.style.display = !full && !onWebK() ? 'block' : 'none';
    if (!chats.length) return;

    chats.forEach((c, idx) => {
      if (full && c.kind === 'k' && c.peerId) {
        if (c.unread > 0) {
          const key = c.unread + '|' + c.preview;
          if (syncedKey.get(c.peerId) !== key) {
            syncedKey.set(c.peerId, key);
            queue.set(c.peerId, c);
          }
        } else {
          syncedKey.delete(c.peerId);
        }
      } else {
        previewMode(c, idx);
      }
    });

    processQueue();
    updateItem();
  }

  /* ---------------------------------------------------------
   * VARREDURA COMPLETA: todas as conversas com não lidas (grupos, canais, bots, arquivadas...),
   * mesmo as que ainda não apareceram na lista da tela. Dispensa rolar a lista para carregar.
   * ------------------------------------------------------- */
  const dlgKey = new Map(); // peerId -> "não lidas|última mensagem"
  let dlgBusy = false;
  let allDialogsCount = 0;

  async function scanAllDialogs() {
    const mm = api();
    if (!mm || dlgBusy) return;
    dlgBusy = true;
    try {
      let total = 0;
      for (const folder of [0, 1]) { // 0 = principal, 1 = arquivadas
        let list = [];
        try { list = (await mm.dialogsStorage.getFolderDialogs(folder)) || []; } catch (e) { log('dialogs erro', e); }
        total += list.length;
        for (const d of list) {
          if (!d || !d.peerId) continue;
          const unread = d.unread_count || 0;
          if (unread <= 0) { dlgKey.delete(d.peerId); continue; }
          const key = unread + '|' + (d.top_message || '');
          if (dlgKey.get(d.peerId) === key) continue;
          dlgKey.set(d.peerId, key);
          if (queue.has(d.peerId)) continue;
          const title = (await peerName(d.peerId)) || String(d.peerId);
          queue.set(d.peerId, { kind: 'k', peerId: d.peerId, title, preview: '', unread });
        }
      }
      allDialogsCount = total;
    } catch (e) {
      lastError = (e && e.message) || String(e);
    } finally {
      dlgBusy = false;
    }
    processQueue();
  }

  // Ao abrir, o Telegram só carrega as primeiras conversas. Rola a lista sozinho até o fim (e volta ao topo)
  // para ele carregar todas, como você fazia manualmente.
  let loadAllStarted = false;
  let loadAllDone = false;
  async function loadAllDialogs() {
    if (loadAllStarted || !api()) return;
    const ul = [...document.querySelectorAll('ul.chatlist')].find((u) => u.offsetParent);
    const sc = ul && (ul.closest('.scrollable') || ul.parentElement);
    if (!sc) return;
    loadAllStarted = true;
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    let last = -1, same = 0;
    for (let i = 0; i < 80 && same < 4; i++) {
      sc.scrollTop = sc.scrollHeight;
      await wait(350);
      await scanAllDialogs();
      const n = document.querySelectorAll('ul.chatlist a.chatlist-chat').length + allDialogsCount;
      if (n === last) same++; else { same = 0; last = n; }
    }
    sc.scrollTop = 0;
    loadAllDone = true;
  }

  /* ---------------------------------------------------------
   * ROLAGEM AUTOMÁTICA (começa sempre desligada)
   * ------------------------------------------------------- */
  let followNew = CFG.rememberToggles ? !!settings.follow : false;
  let continuous = CFG.rememberToggles ? !!settings.continuous : false;
  let continuousUp = CFG.rememberToggles && !continuous ? !!settings.continuousUp : false;
  let lastScrollHeight = 0;

  const getScroller = () => (isOpen() ? msgsEl : getRealScroller());

  function followTick() {
    if (!followNew || isOpen()) return; // com o chat "Novas mensagens" aberto, keepBottom cuida disso
    const sc = getScroller();
    if (!sc) return;
    if (sc.scrollHeight !== lastScrollHeight) {
      lastScrollHeight = sc.scrollHeight;
      sc.scrollTo({ top: sc.scrollHeight, behavior: 'smooth' });
    }
  }

  // Velocidade em pixels por SEGUNDO. O navegador só move a rolagem em pixels inteiros, então as frações
  // são acumuladas: assim velocidades bem baixas (ex.: 10 px/s) continuam suaves e funcionam em qualquer tela.
  let lastTickT = 0;
  let accPx = 0;
  function autoScrollTick() {
    const now = performance.now();
    const dt = lastTickT ? Math.min(now - lastTickT, 100) : CFG.scrollTick;
    lastTickT = now;
    if (!continuous && !continuousUp) { accPx = 0; return; }
    const sc = getScroller();
    if (!sc) return;
    accPx += (continuous ? 1 : -1) * settings.speedPps * (dt / 1000);
    const whole = Math.trunc(accPx);
    if (whole !== 0) {
      sc.scrollTop += whole;
      accPx -= whole;
    }
  }

  /* ---------------------------------------------------------
   * CONTROLES DE ROLAGEM
   * ------------------------------------------------------- */
  const ctrl = document.createElement('div');
  ctrl.id = 'tgx-ctrl';
  ctrl.innerHTML = `
    <div class="h"></div>
    <div class="b">
      <label><input type="checkbox" id="tgx-follow"> Seguir novas mensagens</label>
      <label><input type="checkbox" id="tgx-cont"> Rolagem contínua para baixo ↓</label>
      <label><input type="checkbox" id="tgx-contup"> Rolagem contínua para cima ↑</label>
      <div class="r"><span>Velocidade</span>
        <input type="range" id="tgx-speed" min="5" max="300" step="5"><span id="tgx-speed-val"></span></div>
      <div class="hint">Atalhos: Ctrl+↓ rola para baixo · Ctrl+↑ para cima (aperte de novo para parar)</div>
      <div class="sep"></div>
      <div class="ttl">🔔 Alertas de palavras</div>
      <div id="tgx-kw-row">
        <input type="text" id="tgx-kw-input" placeholder="Palavra (ou várias, separadas por vírgula)" autocomplete="off" spellcheck="false">
        <button id="tgx-kw-add" title="Adicionar">+</button>
      </div>
      <div id="tgx-chips"></div>
      <label><input type="checkbox" id="tgx-alerts"> Alertas ligados</label>
      <label><input type="checkbox" id="tgx-sound"> Tocar som</label>
      <label title="Cobre toda a página do Telegram com uma tela azul. As mensagens ficam escondidas, mas o script continua funcionando por baixo."><input type="checkbox" id="tgx-blue"> 🟦 Tela azul (esconder as mensagens)</label>
      <label><input type="checkbox" id="tgx-whole"> Só palavra inteira</label>
      <div class="sep"></div>
      <div class="ttl">💰 Alertas de menor preço</div>
      <label><input type="checkbox" id="tgx-minalert"> Avisar quando o produto estiver no menor preço já visto</label>
      <div class="hint">Os centavos não contam: só avisa se o preço for pelo menos R$ 1,00 mais barato que o menor já visto. 17,10 → 17,00 não avisa, e preço igual ao menor também não. Os produtos ficam guardados no botão 💰 do topo (separado do 🔔 das palavras). O som segue a opção "Tocar som" acima.</div>
      <div class="sep"></div>
      <div class="ttl">📦 Estoque mínimo (sistema Riasso)</div>
      <label><input type="checkbox" id="tgx-stock-on"> Criar alertas dos produtos em estoque mínimo</label>
      <input type="text" id="tgx-stock-url" placeholder="Endereço da API (https://...)" autocomplete="off" spellcheck="false">
      <input type="password" id="tgx-stock-key" placeholder="Chave da API" autocomplete="off">
      <div class="r"><button id="tgx-stock-sync">Sincronizar agora</button></div>
      <div id="tgx-stock-status"></div>
      <div class="hint">O alerta usa só o código do modelo (ex.: "Potencia Modulo Ts400" vira "ts400") e some sozinho quando o produto sai do estoque mínimo.</div>
      <div class="sep"></div>
      <div class="ttl">📚 Histórico de preços</div>
      <label><input type="checkbox" id="tgx-hist-on"> Ler o histórico de todas as conversas (em segundo plano)</label>
      <div class="r"><span>Voltar até</span><input type="number" id="tgx-hist-days" min="0" max="3650"><span>dias (0 = até o início)</span></div>
      <label><input type="checkbox" id="tgx-hist-people"> Incluir conversas com pessoas</label>
      <div class="r"><button id="tgx-hist-clear">🗑 Apagar preços guardados</button></div>
      <div id="tgx-hist-status"></div>
      <div class="hint">Lê da mensagem mais nova para a mais antiga e guarda só os preços. Não marca nada como lido. Se você fechar o Telegram, continua de onde parou. Funciona enquanto o Telegram estiver aberto.</div>
      <div class="sep"></div>
      <div class="ttl">↪ Encaminhar direto</div>
      <input type="text" id="tgx-quick-name" placeholder="Nome do grupo de destino" autocomplete="off" spellcheck="false">
      <label><input type="checkbox" id="tgx-quick-noauthor"> Sem mostrar o autor original</label>
      <label><input type="checkbox" id="tgx-autofwd"> Encaminhar automaticamente as mensagens com alerta</label>
      <label class="sub"><input type="checkbox" id="tgx-autofwd-words"> 🔔 de palavras (e de estoque mínimo)</label>
      <label class="sub"><input type="checkbox" id="tgx-autofwd-price"> 💰 de menor preço</label>
      <div id="tgx-autofwd-status"></div>
      <div class="hint">O botão ↪ envia direto para esse grupo. Shift+clique escolhe outro destino. Deixe vazio para sempre escolher. O envio automático manda para esse mesmo grupo cada mensagem NOVA com alerta (palavra, menor preço ou estoque), uma vez só, só de grupos, canais e bots, e só se tiver até 20 min.</div>
      <div class="sep"></div>
      <div class="ttl">🔄 Sincronizar com o GitHub</div>
      <label><input type="checkbox" id="tgx-sync-on"> Sincronizar configurações e preços entre computadores</label>
      <input type="text" id="tgx-sync-repo" placeholder="Repositório privado (usuario/nome)" autocomplete="off" spellcheck="false">
      <input type="password" id="tgx-sync-token" placeholder="Token de acesso (fica só neste computador)" autocomplete="off">
      <input type="text" id="tgx-sync-name" placeholder="Nome deste computador" autocomplete="off" spellcheck="false">
      <div class="r"><button id="tgx-sync-test">Testar conexão</button><button id="tgx-sync-now">Sincronizar agora</button></div>
      <div id="tgx-sync-status"></div>
      <details id="tgx-sync-help"><summary>Como configurar (passo a passo)</summary>
        <ol>
          <li>No GitHub, crie um repositório <b>privado</b> (marque "Add a README file").</li>
          <li>Em Settings → Developer settings → Personal access tokens → Fine-grained tokens, gere um token <b>só para esse repositório</b> ("Only select repositories") com a permissão <b>Contents: Read and write</b>.</li>
          <li>Cole aqui o repositório (usuario/nome) e o token, clique em "Testar conexão" e depois marque "Sincronizar".</li>
          <li>Nos outros computadores, repita com o mesmo repositório (cada um com o seu token, ou o mesmo).</li>
        </ol>
      </details>
      <div class="hint">Vão para o GitHub: as palavras, as opções de alerta e de preço e o banco de preços (todos os computadores juntam os preços, nada se perde). Ficam só em cada computador: o token, a chave do estoque, o som, a velocidade da rolagem e o envio automático. Ligue o envio automático em UM computador só: se dois ficarem abertos juntos, a mesma mensagem é encaminhada duas vezes.</div>
      <div class="sep"></div>
      <div class="ttl">💾 Configurações em outro computador</div>
      <div class="r"><button id="tgx-bk-save">⬆️ Salvar no GitHub</button><button id="tgx-bk-load">⬇️ Baixar do GitHub</button></div>
      <div id="tgx-bk-status"></div>
      <div class="hint">Salva e baixa suas palavras, som, velocidade, histórico e o endereço e a chave da API do estoque, no repositório PRIVADO. Em um computador novo: preencha o repositório e o token acima (só isso), clique em "Baixar do GitHub" e pronto. O token do GitHub e o envio automático não são salvos.</div>
      <div class="sep"></div>
      <div class="ttl">🌐 Enviar mensagens para a página web</div>
      <label><input type="checkbox" id="tgx-feed-on"> Enviar todas as novas mensagens ao GitHub (mesmo repositório privado e token acima)</label>
      <label><input type="checkbox" id="tgx-feed-photos"> Enviar as fotos (reduzidas para economizar espaço)</label>
      <label><input type="checkbox" id="tgx-feed-people"> Incluir conversas com pessoas (por padrão só grupos e canais)</label>
      <label><input type="checkbox" id="tgx-feed-clean"> Apagar do GitHub as mensagens e fotos com mais de 24 horas (só as da página)</label>
      <div class="r"><button id="tgx-feed-now">Enviar agora</button></div>
      <div id="tgx-feed-status"></div>
      <div class="hint">Cada mensagem nova vai com texto, links, foto e a avaliação do preço para o repositório PRIVADO, e a página web mostra tudo. Se o repositório for público, nada é enviado. Tudo com mais de 24 h é apagado do repositório (só a pasta da página). O limite do GitHub é de cerca de 500 gravações por hora.</div>
      <div class="sep"></div>
      <div class="ttl">🧹 Mensagens repetidas</div>
      <label><input type="checkbox" id="tgx-price"> Avaliar se o preço compensa</label>
      <label><input type="checkbox" id="tgx-dedupe"> Mostrar só a primeira (grupos)</label>
      <div class="r"><span>Ignorar repetidas por</span><input type="number" id="tgx-dedupe-min" min="1" max="120"><span>min</span></div>
      <div id="tgx-notif"></div>
      <div class="sep"></div>
      <div class="ttl">🩺 Diagnóstico</div>
      <div class="r"><button id="tgx-diag-copy">Copiar diagnóstico</button></div>
      <div id="tgx-diag-status"></div>
      <div class="hint">Se algo não funcionar, clique aqui e cole o texto na conversa comigo. Mostra a versão, o que o Telegram Web oferece, os erros recentes e o espaço usado. Não inclui senhas, chaves, token nem o texto das mensagens.</div>
      <div class="sep"></div>
      <div id="tgx-status">Iniciando…</div>
      <a id="tgx-k" href="https://web.telegram.org/k/">➜ Abrir no Web K (modo completo)</a>
    </div>`;
  document.body.appendChild(ctrl);
  statusEl = ctrl.querySelector('#tgx-status');
  kLink = ctrl.querySelector('#tgx-k');

  const head = ctrl.querySelector('.h');
  const followBox = ctrl.querySelector('#tgx-follow');
  const contBox = ctrl.querySelector('#tgx-cont');
  const contUpBox = ctrl.querySelector('#tgx-contup');
  const speedBox = ctrl.querySelector('#tgx-speed');
  const speedVal = ctrl.querySelector('#tgx-speed-val');

  function paintHead() {
    ctrl.classList.toggle('min', settings.minimized);
    head.textContent = 'Rolagem e alertas ' + (settings.minimized ? '▸' : '▾');
  }

  followBox.checked = followNew;
  contBox.checked = continuous;
  contUpBox.checked = continuousUp;
  speedBox.value = settings.speedPps;
  speedVal.textContent = settings.speedPps + ' px/s';
  paintHead();

  head.addEventListener('click', () => {
    settings.minimized = !settings.minimized;
    paintHead();
    saveSettings();
  });
  followBox.addEventListener('change', (e) => {
    followNew = e.target.checked;
    lastScrollHeight = 0;
    settings.follow = followNew;
    saveSettings();
  });
  // para baixo e para cima não rodam juntos
  function setDirection(dir) { // 'down' | 'up' | null
    continuous = dir === 'down';
    continuousUp = dir === 'up';
    contBox.checked = continuous;
    contUpBox.checked = continuousUp;
    settings.continuous = continuous;
    settings.continuousUp = continuousUp;
    saveSettings();
  }
  contBox.addEventListener('change', (e) => setDirection(e.target.checked ? 'down' : null));
  contUpBox.addEventListener('change', (e) => setDirection(e.target.checked ? 'up' : null));

  // Atalhos: Ctrl+↓ começa a rolar para baixo, Ctrl+↑ para cima. Apertar o mesmo de novo para parar.
  // Capturamos antes do Telegram para ele não reagir à combinação.
  window.addEventListener('keydown', (e) => {
    if (!e.ctrlKey || e.altKey || e.shiftKey || e.metaKey) return;
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    if (e.target && e.target.closest && e.target.closest('#tgx-kw-input')) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return; // segurar a tecla não liga e desliga várias vezes
    const dir = e.key === 'ArrowDown' ? 'down' : 'up';
    const current = continuous ? 'down' : continuousUp ? 'up' : null;
    setDirection(current === dir ? null : dir);
  }, true);

  speedBox.addEventListener('input', (e) => {
    settings.speedPps = Number(e.target.value);
    speedVal.textContent = settings.speedPps + ' px/s';
    saveSettings();
  });

  /* ---------------------------------------------------------
   * ALERTAS DE PALAVRAS
   * Procura em QUALQUER parte da mensagem (texto, legenda, links, título/descrição de link, nome de arquivo).
   * Ignora maiúsculas/minúsculas e acentos: "promocao" encontra "Promoção".
   * ------------------------------------------------------- */
  const pageStart = Date.now();

  // texto sem acento e minúsculo, guardando de onde veio cada caractere (para destacar no texto original)
  function fold(text) {
    let s = '';
    const map = [];
    let i = 0;
    for (const ch of text) {
      const f = ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
      for (let k = 0; k < f.length; k++) {
        const ws = /\s/.test(f[k]);
        if (ws && s.endsWith(' ')) continue; // vários espaços/quebras de linha valem como um só
        s += ws ? ' ' : f[k];
        map.push(i);
      }
      i += ch.length;
    }
    return { s, map };
  }

  const LETTER = /[\p{L}\p{N}]/u;
  function boundaryOk(s, a, b) {
    const before = a > 0 ? s[a - 1] : '';
    const after = b < s.length ? s[b] : '';
    return !(before && LETTER.test(before)) && !(after && LETTER.test(after));
  }

  // jeitos com que um código de modelo costuma aparecer escrito: ts400 · ts 400 · ts-400
  function variantsOf(word) {
    const f = fold(word).s.trim();
    const m = f.match(/^([a-z]{1,6})(\d{2,5}[a-z]{0,3}\d{0,2})$/);
    return m ? [f, m[1] + ' ' + m[2], m[1] + '-' + m[2]] : (f ? [f] : []);
  }

  function keywordList() {
    const out = (settings.keywords || [])
      .map((raw) => ({ raw, f: fold(raw).s.trim() }))
      .filter((k) => k.f);
    // palavras criadas sozinhas a partir do estoque mínimo
    (settings.autoKeywords || []).forEach((a) =>
      variantsOf(a.word).forEach((f) => out.push({ raw: a.word, f, auto: true })));
    return out;
  }

  function occurrences(s, kf, auto) {
    const out = [];
    let from = 0, idx;
    while ((idx = s.indexOf(kf, from)) !== -1) {
      const end = idx + kf.length;
      from = end;
      if (settings.wholeWord && !boundaryOk(s, idx, end)) continue;
      // alerta automático: "ts400" não vale dentro de "ts4000" nem de "xts400"
      if (auto && (/[\p{L}\p{N}]/u.test(s[idx - 1] || '') || /\d/.test(s[end] || ''))) continue;
      out.push([idx, end]);
    }
    return out;
  }

  // textos "escondidos" da mensagem onde a palavra também vale (links, títulos, nome de arquivo...)
  function extraTexts(m) {
    const out = [];
    const md = m.media;
    if (md) [md.title, md.desc, md.site, md.url, md.label].forEach((t) => t && out.push(t));
    (m.entities || []).forEach((e) => { if (e && e.url) out.push(e.url); });
    return out;
  }

  // retorna { words: [...palavras encontradas], ranges: [[ini, fim], ...] no texto original } ou null
  function findHits(text, extras) {
    const kws = keywordList();
    if (!kws.length) return null;
    const words = new Set();
    const ranges = [];

    const t = text || '';
    const { s, map } = fold(t);
    kws.forEach((k) => {
      occurrences(s, k.f, k.auto).forEach(([a, b]) => {
        words.add(k.raw);
        let e = b;
        while (e < map.length && map[e] === map[e - 1]) e++;
        ranges.push([map[a], e < map.length ? map[e] : t.length]);
      });
    });

    (extras || []).forEach((x) => {
      const f = fold(String(x)).s;
      kws.forEach((k) => { if (occurrences(f, k.f, k.auto).length) words.add(k.raw); });
    });

    return words.size ? { words: [...words], ranges } : null;
  }

  // ----- aviso sonoro e na tela -----
  let audioCtx = null;
  function beep() {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      [0, 0.22].forEach((delay) => {
        const o = audioCtx.createOscillator();
        const g = audioCtx.createGain();
        o.type = 'sine';
        o.frequency.value = 880;
        g.gain.value = 0.08;
        o.connect(g);
        g.connect(audioCtx.destination);
        o.start(audioCtx.currentTime + delay);
        o.stop(audioCtx.currentTime + delay + 0.16);
      });
    } catch (e) { /* ignora */ }
  }

  let toastBox = null;
  function toast(title, body, onClick, ttl) {
    if (!toastBox) {
      toastBox = document.createElement('div');
      toastBox.id = 'tgx-toasts';
      document.body.appendChild(toastBox);
    }
    const t = document.createElement('div');
    t.className = 'tgx-toast';
    const b = document.createElement('b');
    b.textContent = title;
    const d = document.createElement('div');
    d.textContent = body;
    t.append(b, d);
    t.addEventListener('click', () => { t.remove(); if (onClick) onClick(); });
    toastBox.appendChild(t);
    setTimeout(() => t.remove(), ttl || 12000);
  }

  function snippet(m) {
    const base = m.text || (m.media && (m.media.label || m.media.title)) || '';
    const flat = base.replace(/\s+/g, ' ').trim();
    return flat.length > 180 ? flat.slice(0, 180) + '…' : flat;
  }

  function goToChat(m) {
    window.focus();
    const chat = getChats().find((c) => (m.peerId && c.peerId === m.peerId) || c.title === m.title);
    if (chat) { closeOverlay(); clickLikeUser(chat.el); } else { openOverlay(); }
  }

  function notify(m, words) {
    const title = '🔔 ' + words.join(', ');
    let body = `${m.title}${m.sender ? ' · ' + m.sender : ''}: ${snippet(m)}`;
    const info = stockInfoFor(words);
    if (info) {
      body += `\n📦 Estoque baixo: ${info.nome}` +
        (info.estoque != null ? ` (${info.estoque} un.${info.minimo != null ? ', mín. ' + info.minimo : ''})` : '');
    }
    if (settings.sound) beep();

    if ('Notification' in window && Notification.permission === 'granted') {
      try {
        const n = new Notification(title, { body, tag: 'tgx_' + m.uid, silent: true });
        n.onclick = () => { goToChat(m); n.close(); };
        return;
      } catch (e) { /* cai para o aviso na tela */ }
    }
    toast(title, body, () => goToChat(m));
  }

  // só avisa de mensagens que chegaram agora, não das não lidas antigas
  function alertFor(m) {
    if (!settings.alertsOn) return;
    const hits = findHits(m.text, extraTexts(m));
    if (!hits) return;
    saveAlert(m, hits.words);                // todas as mensagens com palavra cadastrada ficam guardadas
    if (m.time < pageStart - 15000) return;  // as antigas só são guardadas; o aviso é só para as que chegaram agora
    notify(m, hits.words);
    autoForward(m, 'words');
  }

  // aviso: produto que já tinha histórico chegou no menor preço já visto (produto novo nunca avisa)
  function minPriceAlert(m) {
    if (!settings.minAlertOn || !m.pv || !m.pv.minHit) return;
    savePriceAlert(m);                       // fica no histórico 💰 (separado do 🔔 das palavras)
    if (m.time < pageStart - 15000) return;
    autoForward(m, 'price');
    const body = `${m.title}${m.sender ? ' · ' + m.sender : ''}: ${snippet(m)}\n${m.pv.label}`;
    if (settings.sound) beep();
    if ('Notification' in window && Notification.permission === 'granted') {
      try {
        const n = new Notification('💰 Menor preço já visto', { body, tag: 'tgxmin_' + m.uid, silent: true });
        n.onclick = () => { goToChat(m); n.close(); };
        return;
      } catch (e) { /* cai para o aviso na tela */ }
    }
    toast('💰 Menor preço já visto', body, () => goToChat(m));
  }

  // ----- interface das palavras -----
  const kwInput = ctrl.querySelector('#tgx-kw-input');
  const chipsEl = ctrl.querySelector('#tgx-chips');
  const alertsBox = ctrl.querySelector('#tgx-alerts');
  const soundBox = ctrl.querySelector('#tgx-sound');
  const wholeBox = ctrl.querySelector('#tgx-whole');
  const minAlertBox = ctrl.querySelector('#tgx-minalert');
  const priceBox = ctrl.querySelector('#tgx-price');
  const dedupeBox = ctrl.querySelector('#tgx-dedupe');
  const dedupeMin = ctrl.querySelector('#tgx-dedupe-min');
  const quickName = ctrl.querySelector('#tgx-quick-name');
  const quickNoAuthor = ctrl.querySelector('#tgx-quick-noauthor');
  const notifEl = ctrl.querySelector('#tgx-notif');

  function renderChips() {
    chipsEl.textContent = '';
    (settings.keywords || []).forEach((w, i) => {
      const chip = document.createElement('span');
      chip.className = 'tgx-chip';
      chip.appendChild(document.createTextNode(w));
      const x = document.createElement('button');
      x.textContent = '✕';
      x.title = 'Remover';
      x.addEventListener('click', () => {
        settings.keywords.splice(i, 1);
        saveSettings();
        renderChips();
      });
      chip.appendChild(x);
      chipsEl.appendChild(chip);
    });
    // alertas criados pelo estoque mínimo (saem sozinhos; não têm botão de remover)
    (settings.autoKeywords || []).forEach((a) => {
      const chip = document.createElement('span');
      chip.className = 'tgx-chip auto';
      chip.title = 'Criado pelo estoque mínimo: ' + (a.nome || a.word);
      chip.appendChild(document.createTextNode('📦 ' + a.word));
      chipsEl.appendChild(chip);
    });
  }

  function addWords(raw) {
    const have = new Set((settings.keywords || []).map((w) => fold(w).s.trim()));
    raw.split(/[,;\n]+/).map((w) => w.trim()).filter(Boolean).forEach((w) => {
      const f = fold(w).s.trim();
      if (f && !have.has(f)) {
        have.add(f);
        settings.keywords.push(w);
      }
    });
    saveSettings();
    renderChips();
    retroScanAlerts(); // guarda também as mensagens que já estão no chat e têm a palavra nova
    // pede permissão das notificações no primeiro cadastro (precisa ser num clique/tecla do usuário)
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().then(paintNotif);
    }
  }

  function paintNotif() {
    notifEl.textContent = '';
    const line = document.createElement('span');
    if (!('Notification' in window)) {
      line.textContent = 'Este navegador não suporta notificações: usarei avisos na tela.';
    } else if (Notification.permission === 'granted') {
      line.textContent = 'Notificações do navegador: ativas ✓';
    } else if (Notification.permission === 'denied') {
      line.textContent = 'Notificações bloqueadas no navegador (cadeado ao lado do endereço). Usando avisos na tela.';
    } else {
      line.textContent = 'Notificações ainda não permitidas.';
      const btn = document.createElement('button');
      btn.textContent = 'Permitir notificações';
      btn.addEventListener('click', () => Notification.requestPermission().then(paintNotif));
      notifEl.appendChild(line);
      notifEl.appendChild(btn);
      return;
    }
    notifEl.appendChild(line);
    if ('Notification' in window && Notification.permission === 'granted') {
      const test = document.createElement('button');
      test.textContent = 'Testar alerta';
      test.addEventListener('click', () => {
        notify({ uid: 'teste_' + Date.now(), title: 'Teste', text: 'Alerta de palavra funcionando.', time: Date.now() }, ['teste']);
      });
      notifEl.appendChild(test);
    }
  }

  kwInput.addEventListener('keydown', (e) => {
    e.stopPropagation(); // o Telegram não deve reagir às teclas digitadas aqui
    if (e.key === 'Enter') {
      e.preventDefault();
      if (kwInput.value.trim()) { addWords(kwInput.value); kwInput.value = ''; }
    }
  });
  kwInput.addEventListener('keyup', (e) => e.stopPropagation());
  kwInput.addEventListener('keypress', (e) => e.stopPropagation());
  ctrl.querySelector('#tgx-kw-add').addEventListener('click', () => {
    if (kwInput.value.trim()) { addWords(kwInput.value); kwInput.value = ''; }
    kwInput.focus();
  });

  alertsBox.checked = !!settings.alertsOn;
  soundBox.checked = !!settings.sound;
  wholeBox.checked = !!settings.wholeWord;
  minAlertBox.checked = !!settings.minAlertOn;
  minAlertBox.addEventListener('change', (e) => {
    settings.minAlertOn = e.target.checked; saveSettings();
    if (e.target.checked && 'Notification' in window && Notification.permission === 'default') Notification.requestPermission().then(paintNotif);
  });
  quickName.value = settings.quickForwardName || '';
  quickNoAuthor.checked = !!settings.fwdDropAuthor;
  ['keydown', 'keyup', 'keypress'].forEach((t) => quickName.addEventListener(t, (e) => e.stopPropagation()));
  quickName.addEventListener('change', (e) => {
    settings.quickForwardName = e.target.value.trim();
    destCache = { t: 0, list: [] };
    saveSettings();
  });
  quickNoAuthor.addEventListener('change', (e) => { settings.fwdDropAuthor = e.target.checked; saveSettings(); });
  priceBox.checked = !!settings.priceOn;
  priceBox.addEventListener('change', (e) => { settings.priceOn = e.target.checked; saveSettings(); if (isOpen()) renderAll(); });
  dedupeBox.checked = !!settings.dedupeOn;
  dedupeMin.value = settings.dedupeMinutes;
  dedupeBox.addEventListener('change', (e) => { settings.dedupeOn = e.target.checked; saveSettings(); });
  dedupeMin.addEventListener('input', (e) => e.stopPropagation());
  dedupeMin.addEventListener('keydown', (e) => e.stopPropagation());
  dedupeMin.addEventListener('change', (e) => {
    const v = Math.min(120, Math.max(1, parseInt(e.target.value, 10) || 10));
    settings.dedupeMinutes = v;
    e.target.value = v;
    saveSettings();
  });
  alertsBox.addEventListener('change', (e) => { settings.alertsOn = e.target.checked; saveSettings(); });
  soundBox.addEventListener('change', (e) => { settings.sound = e.target.checked; saveSettings(); });
  const blueBox = ctrl.querySelector('#tgx-blue');
  const blueEl = document.createElement('div');
  blueEl.id = 'tgx-blue-cover';
  blueEl.setAttribute('aria-hidden', 'true');
  document.body.appendChild(blueEl);
  function paintBlue() {
    const on = !!settings.blueScreen;
    blueBox.checked = on;
    blueEl.style.display = on ? 'block' : 'none';
    document.body.classList.toggle('tgx-blue-on', on);
  }
  blueBox.addEventListener('change', (e) => { settings.blueScreen = !!e.target.checked; saveSettings(); paintBlue(); });
  paintBlue();
  wholeBox.addEventListener('change', (e) => { settings.wholeWord = e.target.checked; saveSettings(); });

  renderChips();
  paintNotif();

  /* ---------------------------------------------------------
   * ESTOQUE MÍNIMO (sistema Lovable) -> ALERTAS AUTOMÁTICOS
   * De tempos em tempos consulta a API do seu sistema. Produto que entra na aba "Estoque mínimo" ganha um alerta
   * (só o código do modelo: "Potencia Modulo Ts400" -> "ts400"); quando sai da aba, o alerta é removido.
   * Se a consulta falhar, os alertas da última consulta bem-sucedida são mantidos.
   * ------------------------------------------------------- */
  const STOCK_EVERY = 3 * 60000;
  const CODE_STOP = new Set(['kit', 'cx', 'com', 'sem', 'de', 'da', 'do', 'kg', 'mm', 'un', 'pc', 'pcs', 'par']);
  let stockBusy = false, stockErr = '', stockAt = 0, stockCount = 0, stockNoCode = [];

  // códigos de modelo no nome: ts400, k1200, "TS-400", "TS 400" (medidas como 500w ou 12v não contam)
  function modelCodes(name) {
    const f = fold(name).s;
    const out = [];
    const add = (c) => { if (c.length >= 3 && c.length <= 14 && !out.includes(c)) out.push(c); };
    (f.match(/(?<![a-z0-9])[a-z]{1,6}\d{2,5}[a-z]{0,3}\d{0,2}(?![a-z0-9])/g) || []).forEach(add);
    const re = /(?<![a-z0-9])([a-z]{1,4})[-\s](\d{3,5}[a-z]{0,3}\d{0,2})(?![a-z0-9])/g;
    let r;
    while ((r = re.exec(f)) !== null) if (!CODE_STOP.has(r[1])) add(r[1] + r[2]);
    return out.slice(0, 3);
  }

  // palavra do alerta: a que o sistema mandar (palavra_alerta), senão o código do modelo, senão o nome completo
  function wordsFor(p) {
    const name = String(p.nome || p.name || p.produto || p.descricao || '').replace(/\s+/g, ' ').trim();
    const custom = String(p.palavra_alerta || p.palavraAlerta || '').trim();
    if (custom) return { name, how: 'manual', words: custom.split(/[,;]+/).map((w) => w.trim()).filter(Boolean) };
    const codes = modelCodes(name);
    if (codes.length) return { name, how: 'codigo', words: codes };
    return { name, how: 'nome', words: name ? [name] : [] };
  }

  function stockInfoFor(words) {
    const list = settings.autoKeywords || [];
    for (const w of words || []) {
      const key = fold(w).s.trim();
      const a = list.find((x) => fold(x.word).s.trim() === key);
      if (a) return a;
    }
    return null;
  }

  function httpGet(url, headers) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest === 'function') {
        GM_xmlhttpRequest({
          method: 'GET', url, headers, timeout: 20000,
          onload: (r) => resolve({ status: r.status, text: r.responseText }),
          onerror: () => reject(new Error('sem conexão com o sistema')),
          ontimeout: () => reject(new Error('o sistema demorou demais para responder')),
        });
      } else {
        fetch(url, { headers }).then(async (r) => resolve({ status: r.status, text: await r.text() }))
          .catch(() => reject(new Error('sem conexão (o navegador bloqueou a consulta)')));
      }
    });
  }

  function applyStock(list) {
    const map = new Map();
    const noCode = [];
    list.forEach((p) => {
      if (!p || typeof p !== 'object') return;
      const w = wordsFor(p);
      if (w.how === 'nome' && w.name) noCode.push(w.name);
      w.words.forEach((word) => {
        const k = fold(word).s.trim();
        if (!k || map.has(k)) return;
        map.set(k, {
          word, nome: w.name || word,
          estoque: p.estoque ?? p.quantidade ?? p.qtd ?? null,
          minimo: p.minimo ?? p.estoque_minimo ?? p.min ?? null,
        });
      });
    });
    const next = [...map.values()];
    const before = new Set((settings.autoKeywords || []).map((a) => fold(a.word).s.trim()));
    const added = next.filter((a) => !before.has(fold(a.word).s.trim()));
    settings.autoKeywords = next;
    saveSettings();
    stockCount = list.length;
    stockNoCode = noCode;
    stockAt = Date.now();
    renderChips();
    if (added.length) retroScanAlerts(); // guarda também o que já está no chat com a palavra nova
  }

  async function syncStock() {
    if (stockBusy) return;
    const url = (settings.stockUrl || '').trim();
    const key = (settings.stockKey || '').trim();
    if (!settings.stockOn || !url || !key) { paintStock(); return; }
    stockBusy = true;
    try {
      if (!/^https:\/\//i.test(url)) throw new Error('o endereço precisa começar com https://');
      const r = await httpGet(url, { 'x-api-key': key, Accept: 'application/json' });
      if (r.status === 401 || r.status === 403) throw new Error('chave recusada pelo sistema (confira a chave)');
      if (r.status === 404) throw new Error('endereço não encontrado (confira a URL)');
      if (r.status !== 200) throw new Error('erro ' + r.status + ' no sistema');
      let data;
      try { data = JSON.parse(r.text); } catch (e) { throw new Error('resposta inválida (não é JSON)'); }
      const list = Array.isArray(data) ? data : (data && (data.produtos || data.products || data.items));
      if (!Array.isArray(list)) throw new Error('formato inesperado (esperava uma lista de produtos)');
      applyStock(list);
      stockErr = '';
    } catch (e) {
      stockErr = (e && e.message) || String(e);
    } finally {
      stockBusy = false;
      paintStock();
    }
  }

  const stockOnBox = ctrl.querySelector('#tgx-stock-on');
  const stockUrlIn = ctrl.querySelector('#tgx-stock-url');
  const stockKeyIn = ctrl.querySelector('#tgx-stock-key');
  const stockStatusEl = ctrl.querySelector('#tgx-stock-status');

  function paintStock() {
    const n = (settings.autoKeywords || []).length;
    let t;
    if (!settings.stockOn) t = 'Desligado.';
    else if (!settings.stockUrl || !settings.stockKey) t = 'Preencha o endereço e a chave da API.';
    else if (stockErr) t = `⚠️ ${stockErr}` + (n ? `\nMantendo ${n} alerta(s) da última consulta.` : '');
    else if (!stockAt) t = 'Consultando…';
    else {
      const hm = new Date(stockAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
      t = `✓ ${stockCount} produto(s) em estoque mínimo · ${n} alerta(s) · atualizado ${hm}`;
      if (stockNoCode.length) {
        t += `\n⚠️ Sem código de modelo (usei o nome completo): ${stockNoCode.slice(0, 4).join(', ')}${stockNoCode.length > 4 ? '…' : ''}`;
      }
    }
    stockStatusEl.textContent = t;
  }

  stockOnBox.checked = !!settings.stockOn;
  stockUrlIn.value = settings.stockUrl || '';
  stockKeyIn.value = settings.stockKey || '';
  [stockUrlIn, stockKeyIn].forEach((inp) =>
    ['keydown', 'keyup', 'keypress'].forEach((t) => inp.addEventListener(t, (e) => e.stopPropagation())));
  stockOnBox.addEventListener('change', (e) => {
    settings.stockOn = e.target.checked;
    stockErr = '';
    if (!settings.stockOn) { settings.autoKeywords = []; stockAt = 0; renderChips(); }
    saveSettings();
    paintStock();
    if (settings.stockOn) syncStock();
  });
  stockUrlIn.addEventListener('change', (e) => { settings.stockUrl = e.target.value.trim(); saveSettings(); stockErr = ''; syncStock(); });
  stockKeyIn.addEventListener('change', (e) => { settings.stockKey = e.target.value.trim(); saveSettings(); stockErr = ''; syncStock(); });
  ctrl.querySelector('#tgx-stock-sync').addEventListener('click', () => { stockErr = ''; syncStock(); });
  paintStock();
  setTimeout(() => syncStock(), 5000);
  setInterval(() => syncStock(), STOCK_EVERY);

  /* ---------------------------------------------------------
   * LEITOR DE HISTÓRICO DE PREÇOS
   * Lê, em segundo plano, todas as conversas (grupos, canais e bots; pessoas só se você marcar), das mensagens mais novas
   * para as mais antigas, até o começo, e guarda os preços no banco. Assim, qualquer produto que chegar já pode ser comparado
   * com tudo que apareceu antes.
   * - Usa a leitura direta do Telegram: não marca nada como lido, não baixa fotos e não mexe no chat "Novas mensagens".
   * - Anda uma conversa de cada vez, com pausas, e dá prioridade às mensagens novas que estão chegando.
   * - Se o Telegram pedir para esperar (limite de pedidos), espera sozinho e continua.
   * - O progresso fica guardado: se fechar a página, continua de onde parou.
   * ------------------------------------------------------- */
  const HIST_PAGE = 100;            // mensagens por pedido (máximo do Telegram)
  const HIST_GAP = 700;             // ms entre um pedido e outro
  const HIST_TURN = 5;              // páginas lidas de cada conversa por rodada (assim todas avançam juntas)
  const HIST_UP_GAP = 3 * 60000;    // ms: no mínimo, tempo entre buscar as novidades de uma mesma conversa
  const HIST_NOPRICE = 1500;        // conversa com tantas mensagens lidas e NENHUM preço: não tem promoção, para de ler
  const HIST = { running: false, chat: '', idx: 0, total: 0, round: 0, flood: 0, err: '', state: '', cool: 0, epoch: 0, fails: 0, broken: false };
  const histUpAt = new Map();       // conversa -> quando buscamos as novidades pela última vez
  const botCache = new Map();

  // Temporizador que não "dorme" com a aba escondida (o navegador atrasa os temporizadores comuns de abas em segundo plano).
  let tickWorker = null, tickTried = false, tickSeq = 0;
  const tickWait = new Map();
  function bgSleep(ms) {
    if (!tickTried) {
      tickTried = true;
      try {
        const url = URL.createObjectURL(new Blob(['onmessage=function(e){var d=e.data;setTimeout(function(){postMessage(d.id)},d.ms)}'], { type: 'text/javascript' }));
        tickWorker = new Worker(url);
        tickWorker.onmessage = (e) => { const f = tickWait.get(e.data); if (f) f(); };
        tickWorker.onerror = () => { tickWorker = null; };
      } catch (e) { tickWorker = null; }
    }
    return new Promise((resolve) => {
      const id = ++tickSeq;
      let t = 0;
      const fin = () => { clearTimeout(t); tickWait.delete(id); resolve(); };
      tickWait.set(id, fin);
      if (tickWorker) {
        t = setTimeout(fin, ms + 4000); // rede de segurança: se o worker não responder, o temporizador comum encerra a espera
        try { tickWorker.postMessage({ id, ms }); } catch (e) { clearTimeout(t); t = setTimeout(fin, ms); }
      } else {
        t = setTimeout(fin, ms);
      }
    });
  }

  const histWanted = () => !!settings.histOn && PDB.ready && !PDB.failed && !!api() && (loadAllDone || Date.now() - pageStart > 120000);

  // espera as mensagens novas serem tratadas primeiro (elas têm prioridade), depois respeita a pausa entre pedidos
  async function histWait() {
    let waited = 0;
    while ((queue.size || busy) && waited < 20000 && histWanted()) { await bgSleep(500); waited += 500; }
    await bgSleep(HIST_GAP);
  }

  async function isBotPeer(mm, id) {
    if (botCache.has(id)) return botCache.get(id);
    let b = false;
    try {
      const p = await mm.appPeersManager.getPeer(id);
      b = !!(p && p.pFlags && p.pFlags.bot);
    } catch (e) { /* ignora */ }
    botCache.set(id, b);
    return b;
  }

  // conversas que serão lidas: todas as das duas pastas (principal e arquivadas), menos "Mensagens salvas" e, se não marcar, pessoas
  async function histTargets() {
    const mm = api();
    if (!mm) return [];
    const myId = Number(W.rootScope && W.rootScope.myId) || 0;
    const out = [], ids = new Set();
    for (const folder of [0, 1]) {
      let list = [];
      try { list = (await mm.dialogsStorage.getFolderDialogs(folder)) || []; } catch (e) { /* ignora */ }
      for (const d of list) {
        const id = d && Number(d.peerId);
        if (!id || ids.has(id) || id === myId) continue;
        ids.add(id);
        if (id < 0 || settings.histPeople || await isBotPeer(mm, id)) out.push({ peerId: id, top: d.top_message || 0 });
      }
    }
    return out;
  }

  async function inputPeerFor(mm, peerId) {
    try {
      const ip = await mm.appPeersManager.getInputPeerById(peerId);
      if (ip && ip._ && ip._ !== 'inputPeerEmpty') return ip;
    } catch (e) { /* tenta pelo outro caminho */ }
    const p = await mm.appPeersManager.getPeer(peerId);
    const id = Math.abs(peerId);
    if (peerId < 0) {
      if (p && (p._ === 'channel' || p._ === 'channelForbidden')) return { _: 'inputPeerChannel', channel_id: id, access_hash: p.access_hash };
      return { _: 'inputPeerChat', chat_id: id };
    }
    return { _: 'inputPeerUser', user_id: id, access_hash: p && p.access_hash };
  }

  // Uma página de mensagens (da mais nova para a mais antiga). Espera sozinho se o Telegram mandar esperar.
  async function histFetch(peerId, extra) {
    const mm = await waitApi(20000);
    const peer = await inputPeerFor(mm, peerId);
    const params = Object.assign({ peer, offset_id: 0, offset_date: 0, add_offset: 0, limit: HIST_PAGE, max_id: 0, min_id: 0, hash: 0 }, extra);
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await withTimeout(mm.apiManager.invokeApi('messages.getHistory', params, { noErrorBox: true }), 45000);
        HIST.fails = 0;
        HIST.broken = false;
        return (res && res.messages) || [];
      } catch (e) {
        const type = String((e && (e.type || e.description || e.message)) || e);
        if (e && (e.code === 420 || /FLOOD/.test(type))) {
          const sec = Math.min(Number((type.match(/(\d+)/) || [])[1]) || 30, 3600);
          HIST.flood = Date.now() + (sec + 1) * 1000;
          while (Date.now() < HIST.flood && histWanted()) await bgSleep(1000);
          HIST.flood = 0;
          if (!histWanted()) throw new Error('parado');
          continue;
        }
        if (/CHANNEL_PRIVATE|CHAT_FORBIDDEN|CHANNEL_INVALID|PEER_ID_INVALID|CHAT_ID_INVALID|USER_BANNED|CHAT_ADMIN_REQUIRED/.test(type)) {
          throw Object.assign(new Error(type), { skipChat: true });
        }
        if (e instanceof TypeError || /is not a function|Cannot read prop/i.test(type)) {
          HIST.broken = true; // esta versão do Telegram Web não tem a chamada que usamos
          throw e;
        }
        if (attempt >= 3) throw e;
        await bgSleep(2000 * (attempt + 1));
      }
    }
  }

  function histChat(peerId) {
    let st = histState.chats[peerId];
    if (!st) st = histState.chats[peerId] = { lo: 0, hi: 0, done: false, days: 0, n: 0, p: 0, tm: 0 };
    return st;
  }
  const histSave = () => { PDB.metaDirty = true; pdbFlushSoon(); };
  // days = 0 significa "até o começo"
  const histCovers = (have, want) => have === 0 || (want !== 0 && have >= want);

  // lê as mensagens de uma página e guarda os preços
  function histApply(st, msgs, cutoff) {
    let minId = 0, maxId = 0, keptMin = 0, oldest = 0, read = 0, priced = 0;
    for (const m of msgs) {
      if (!m || !m.id) continue;
      if (!minId || m.id < minId) minId = m.id;
      if (m.id > maxId) maxId = m.id;
      if (m.date && (!oldest || m.date < oldest)) oldest = m.date;
      if (cutoff && m.date && m.date < cutoff) continue; // mais antigo que o limite de dias: não entra (e não conta como lido)
      if (!keptMin || m.id < keptMin) keptMin = m.id;
      if (m._ !== 'message') continue;
      if (m.pFlags && m.pFlags.out) continue;      // o que você mesmo enviou não conta
      read++;
      if (!m.message) continue;
      let q = null;
      try { q = priceInfo(m.message, m.entities); } catch (e) { q = null; }
      if (!q) continue;
      pdbLearn(q, toMin(m.date * 1000));
      priced++;
    }
    st.n += read; st.p += priced;
    histState.read += read; histState.priced += priced;
    let finished = '';
    if (!msgs.length) finished = 'end';
    else if (cutoff && oldest && oldest < cutoff) finished = 'cutoff';
    else if (!st.p && st.n >= HIST_NOPRICE) finished = 'noprice';
    return { read, priced, minId, maxId, keptMin, finished };
  }

  // Uma vez nesta conversa: lê o que for novidade e avança alguns passos no histórico antigo.
  // Devolve quantas mensagens leu.
  async function histTurn(t, epoch) {
    const st = histChat(t.peerId);
    const days = Math.max(0, Math.floor(Number(settings.histDays) || 0));
    const cutoff = days ? Math.floor(Date.now() / 1000) - days * 86400 : 0;
    const alive = () => histWanted() && epoch === HIST.epoch;
    let did = 0;

    // 1) primeira vez nesta conversa: as mensagens mais recentes
    if (!st.hi) {
      if (!alive()) return did;
      await histWait();
      if (!alive()) return did;
      const msgs = await histFetch(t.peerId, {});
      if (!alive()) return did;
      if (!msgs.length) { Object.assign(st, { hi: 1, lo: 1, done: true, days: 0, tm: t.top }); histSave(); return did; }
      const r = histApply(st, msgs, cutoff);
      did += r.read;
      st.hi = r.maxId; st.tm = t.top;
      // no limite de dias, o que ficou de fora não pode ser "pulado": se o limite aumentar, a leitura recomeça daqui
      st.lo = r.finished === 'cutoff' ? (r.keptMin || r.maxId + 1) : r.minId;
      if (r.finished) { st.done = true; st.days = r.finished === 'cutoff' ? days : 0; }
      histSave();
    }

    // 2) novidades: o que chegou depois da última leitura (só se a última mensagem da conversa mudou)
    const upGap = t.top ? HIST_UP_GAP : 30 * 60000;
    if (st.hi > 1 && (st.tm !== t.top || !t.top) && Date.now() - (histUpAt.get(t.peerId) || 0) > upGap) {
      let cursor = 0, newTop = st.hi, complete = false;
      for (let g = 0; g < 60 && alive(); g++) {
        await histWait();
        if (!alive()) break;
        const msgs = await histFetch(t.peerId, { min_id: st.hi, offset_id: cursor });
        if (!alive()) break;
        const r = histApply(st, msgs, cutoff);
        did += r.read;
        if (r.maxId > newTop) newTop = r.maxId;
        if (msgs.length < HIST_PAGE || !r.minId || r.minId === cursor) { complete = true; break; }
        cursor = r.minId;
      }
      if (complete) { st.hi = newTop; st.tm = t.top; histUpAt.set(t.peerId, Date.now()); histSave(); }
    }

    // 3) histórico antigo: de onde parou até o começo (ou até o limite de dias)
    if (st.hi && (!st.done || !histCovers(st.days, days))) {
      st.done = false;
      for (let p = 0; p < HIST_TURN && alive(); p++) {
        await histWait();
        if (!alive()) break;
        const msgs = await histFetch(t.peerId, { offset_id: st.lo });
        if (!alive()) break;
        const r = histApply(st, msgs, cutoff);
        did += r.read;
        const stuck = !!msgs.length && (!r.minId || r.minId >= st.lo); // não andou para trás: acabou
        const back = r.finished === 'cutoff' ? r.keptMin : r.minId;   // (no limite de dias, só avança até onde guardou)
        if (back && back < st.lo) st.lo = back;
        if (r.finished || stuck) {
          st.done = true;
          st.days = r.finished === 'cutoff' ? days : 0;
          histSave();
          break;
        }
        histSave();
      }
    }
    return did;
  }

  async function histLoop() {
    if (HIST.running) return;
    HIST.running = true;
    HIST.state = 'run';
    try {
      // outra conta do Telegram: o progresso das conversas não vale (os preços guardados continuam valendo)
      const me = Number(W.rootScope && W.rootScope.myId) || 0;
      if (me) {
        if (histState.me && histState.me !== me) histState.chats = {};
        histState.me = me;
      }
      while (histWanted()) {
        const epoch = HIST.epoch;
        const targets = await histTargets();
        HIST.total = targets.length;
        let worked = false, failed = false;
        for (let i = 0; i < targets.length && histWanted() && epoch === HIST.epoch; i++) {
          const t = targets[i];
          HIST.idx = i + 1;
          HIST.chat = (await peerName(t.peerId)) || String(t.peerId);
          try {
            if (await histTurn(t, epoch) > 0) worked = true;
          } catch (e) {
            if (e && e.skipChat) { // conversa sem acesso (saiu do grupo, canal privado...): deixa de lado
              const s = histChat(t.peerId);
              Object.assign(s, { hi: s.hi || 1, lo: s.lo || 1, done: true, days: 0 });
              histSave();
              continue;
            }
            if (!histWanted() || epoch !== HIST.epoch) break;
            HIST.err = (e && e.message) || String(e);
            failed = true;
            if (++HIST.fails >= 4) { HIST.cool = Date.now() + (HIST.broken ? 10 : 2) * 60000; HIST.fails = 0; break; }
            await bgSleep(3000);
          }
        }
        if (Date.now() < HIST.cool) break;
        HIST.round++;
        if (!worked && !failed) { HIST.state = 'idle'; HIST.chat = ''; await bgSleep(30000); } // nada novo: espera e vigia novidades
        else { HIST.state = 'run'; await bgSleep(1000); }
      }
    } catch (e) {
      HIST.err = (e && e.message) || String(e);
      HIST.cool = Date.now() + 15000;
    } finally {
      HIST.running = false;
    }
  }

  function histKick() {
    if (HIST.running || Date.now() < HIST.cool || !histWanted()) return;
    histLoop();
  }

  /* ----- painel ----- */
  const histOnBox = ctrl.querySelector('#tgx-hist-on');
  const histDaysIn = ctrl.querySelector('#tgx-hist-days');
  const histPeopleBox = ctrl.querySelector('#tgx-hist-people');
  const histStatusEl = ctrl.querySelector('#tgx-hist-status');

  function paintHist() {
    const nf = (n) => Number(n || 0).toLocaleString('pt-BR');
    const days = Math.max(0, Math.floor(Number(settings.histDays) || 0));
    const L = [];
    if (PDB.failed) L.push('⚠️ O navegador não deixou guardar os preços' + (PDB.err ? ` (${PDB.err})` : '') + '. A leitura do histórico ficou parada.');
    else if (!PDB.ready) L.push('Preparando o banco de preços…');
    else if (!settings.histOn) L.push('Leitura do histórico desligada.');
    else if (HIST.broken && Date.now() < HIST.cool) L.push('⚠️ Esta versão do Telegram Web não aceitou a leitura do histórico. Vou tentar de novo mais tarde.');
    else if (!api()) L.push('Aguardando o Telegram carregar…');
    else if (!histWanted()) L.push('Aguardando a lista de conversas carregar…');
    else if (HIST.flood > Date.now()) L.push(`⏳ O Telegram pediu para esperar ${Math.ceil((HIST.flood - Date.now()) / 1000)} s. Continuo sozinho depois.`);
    else if (HIST.state === 'idle') L.push('✓ Tudo lido ' + (days ? `(últimos ${days} dias)` : 'até o início das conversas') + '. Continuo vigiando as novidades.');
    else if (HIST.chat) L.push(`📖 Lendo: ${HIST.chat} (${HIST.idx} de ${HIST.total}) · rodada ${HIST.round + 1}`);
    else L.push('Iniciando a leitura…');
    L.push(`${nf(histState.read)} mensagens lidas · ${nf(histState.priced)} com preço · ${nf(PDB.items.size)} produtos guardados`);
    if (HIST.err && settings.histOn) L.push('Último erro: ' + HIST.err);
    histStatusEl.textContent = L.join('\n');
  }

  histOnBox.checked = !!settings.histOn;
  histPeopleBox.checked = !!settings.histPeople;
  histDaysIn.value = Math.max(0, Math.floor(Number(settings.histDays) || 0));
  ['keydown', 'keyup', 'keypress'].forEach((t) => histDaysIn.addEventListener(t, (e) => e.stopPropagation()));
  histOnBox.addEventListener('change', (e) => {
    settings.histOn = e.target.checked;
    saveSettings();
    if (settings.histOn) { HIST.cool = 0; HIST.err = ''; histKick(); }
    paintHist();
  });
  histPeopleBox.addEventListener('change', (e) => { settings.histPeople = e.target.checked; saveSettings(); });
  histDaysIn.addEventListener('change', (e) => {
    const v = Math.max(0, Math.min(3650, Math.floor(Number(e.target.value) || 0)));
    e.target.value = v;
    settings.histDays = v;
    saveSettings();
    HIST.state = 'run';
    paintHist();
  });
  ctrl.querySelector('#tgx-hist-clear').addEventListener('click', async () => {
    if (!window.confirm(`Apagar os ${PDB.items.size} produtos com preço guardados e recomeçar a leitura do histórico do zero?` +
      (SY.on ? '\n\nA sincronização está ligada: os preços também serão apagados no GitHub e nos outros computadores (eles apagam na próxima sincronização).' : ''))) return;
    HIST.epoch++;
    HIST.round = 0; HIST.err = ''; HIST.state = 'run'; HIST.chat = '';
    histUpAt.clear();
    await pdbClear();
    syOnCleared();
    paintHist();
  });
  paintHist();

  /* ---------------------------------------------------------
   * ENCAMINHAR PARA OUTRO GRUPO
   * ------------------------------------------------------- */
  async function loadDestinations() {
    const mm = api();
    if (!mm) throw new Error('O Telegram ainda está carregando. Tente de novo em instantes.');

    let dialogs = [];
    try { dialogs = (await mm.dialogsStorage.getFolderDialogs(0)) || []; } catch (e) { log('dialogs erro', e); }
    // plano B: conversas que aparecem na lista da tela
    if (!dialogs.length) dialogs = getChats().filter((c) => c.peerId).map((c) => ({ peerId: c.peerId, _title: c.title }));

    const ids = [];
    const seenIds = new Set();
    dialogs.forEach((d) => {
      if (d && d.peerId && !seenIds.has(d.peerId)) { seenIds.add(d.peerId); ids.push(d); }
    });

    const out = [];
    for (let i = 0; i < ids.length; i += 25) { // nomes em blocos para não travar
      const chunk = ids.slice(i, i + 25);
      const names = await Promise.all(chunk.map((d) => (d._title ? d._title : peerName(d.peerId))));
      chunk.forEach((d, k) => out.push({ peerId: d.peerId, title: names[k] || String(d.peerId) }));
    }

    // os últimos destinos usados vêm primeiro
    const recent = settings.recentDests || [];
    const rank = (id) => { const r = recent.indexOf(id); return r < 0 ? 999 : r; };
    return out
      .map((o, idx) => ({ ...o, idx }))
      .sort((a, b) => rank(a.peerId) - rank(b.peerId) || a.idx - b.idx);
  }

  async function forwardTo(m, destIds, dropAuthor) {
    const mm = api();
    if (!mm) throw new Error('O Telegram ainda está carregando.');

    // a mensagem original precisa estar na memória do Telegram
    let msg = await mm.appMessagesManager.getMessageByPeer(m.peerId, m.mid);
    if (!msg) msg = await mm.appMessagesManager.reloadMessage(m.peerId, m.mid);
    if (!msg || msg._ !== 'message') throw new Error('Mensagem original não encontrada (pode ter sido apagada).');

    const ok = [], failed = [];
    for (const dest of destIds) {
      try {
        await mm.appMessagesManager.forwardMessages({
          peerId: dest, fromPeerId: m.peerId, mids: [m.mid], dropAuthor: !!dropAuthor,
        });
        ok.push(dest);
      } catch (e) {
        failed.push({ dest, err: (e && (e.type || e.message)) || String(e) });
      }
      await sleep(700); // intervalo curto entre envios para o Telegram não limitar
    }
    return { ok, failed };
  }

  // ----- envio direto para o grupo de destino rápido -----
  let destCache = { t: 0, list: [] };
  async function cachedDestinations(force) {
    if (!force && destCache.list.length && Date.now() - destCache.t < 5 * 60000) return destCache.list;
    const list = await loadDestinations();
    destCache = { t: Date.now(), list };
    return list;
  }

  // acha o grupo pelo nome: igual > começa com > contém (ignora acentos, maiúsculas e emojis do nome)
  function findDestByName(list, name) {
    const norm = (t) => fold(t).s.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const want = norm(name);
    if (!want) return null;
    const exact = list.filter((d) => norm(d.title) === want);
    if (exact.length) return exact[0];
    const starts = list.filter((d) => norm(d.title).startsWith(want));
    if (starts.length) return starts.sort((a, b) => a.title.length - b.title.length)[0];
    const has = list.filter((d) => norm(d.title).includes(want));
    return has.length ? has.sort((a, b) => a.title.length - b.title.length)[0] : null;
  }

  async function quickForward(m, btn) {
    const name = (settings.quickForwardName || '').trim();
    if (!name) { openPicker(m); return; }
    btn.classList.add('busy');
    try {
      let dest = findDestByName(await cachedDestinations(false), name);
      if (!dest) dest = findDestByName(await cachedDestinations(true), name); // lista pode estar desatualizada
      if (!dest) {
        toast('⚠️ Grupo não encontrado', `Não achei "${name}" nas suas conversas. Escolha o destino na lista.`);
        openPicker(m, name);
        return;
      }
      if ((m.fwd || []).includes(dest.peerId) &&
          !window.confirm(`Esta mensagem já foi encaminhada para "${dest.title}". Encaminhar de novo?`)) return;

      const { ok, failed } = await forwardTo(m, [dest.peerId], settings.fwdDropAuthor);
      if (ok.length) {
        m.fwd = [...(m.fwd || []), dest.peerId];
        syncFwd(m);
        save();
        saveAlerts();
        btn.classList.add('done');
        toast('↪ Encaminhada', dest.title, null, 3000);
      }
      if (failed.length) toast('⚠️ Não foi possível encaminhar', `${dest.title} (${failed[0].err})`);
    } catch (e) {
      toast('⚠️ Não foi possível encaminhar', (e && e.message) || String(e));
    } finally {
      btn.classList.remove('busy');
    }
  }

  /* ---------------------------------------------------------
   * ENCAMINHAR AUTOMATICAMENTE as mensagens com alerta para o grupo de destino (o mesmo do botão ↪)
   * Travas de segurança:
   * - só mensagens RECENTES (até 20 min): promoção velha não vale a pena e, ao abrir o Telegram, as não lidas antigas não são despejadas no grupo;
   * - só de grupos, canais e bots: conversa com pessoa nunca é encaminhada;
   * - nunca a mesma mensagem duas vezes (a lista fica guardada, mesmo se você fechar a página);
   * - nunca de volta para o próprio grupo de destino;
   * - um envio por vez, com pausa, e no máximo 60 por hora.
   * ------------------------------------------------------- */
  const AUTOFWD_KEY = 'tgx_autofwd_v1';
  const AUTOFWD_MAX_AGE = 20 * 60000;  // só encaminha mensagem com até 20 min
  const AUTOFWD_GAP = 1500;            // ms entre um envio e outro
  const AUTOFWD_PER_HOUR = 60;         // trava contra enxurrada
  const autoSent = new Set(store.get(AUTOFWD_KEY, []));
  const autoQueue = [];
  const autoLog = [];                  // horários dos últimos envios (para a trava por hora)
  const autoInfo = { sent: 0, last: 0, err: '', dest: '', busy: false, checking: false };
  let autoErrToastAt = 0;

  function autoMark(m, destId) {
    autoSent.add(m.uid);
    store.set(AUTOFWD_KEY, [...autoSent].slice(-3000));
    if (!destId) return;
    m.fwd = [...(m.fwd || []), destId];
    syncFwd(m);
    save();
    saveAlerts();
    const n = nodes.get(m.uid);
    const b = n && n.querySelector('.tgx-fwd');
    if (b) b.classList.add('done');
  }

  // true = encaminhou; false = não era para encaminhar (sem erro); erro = problema para mostrar
  async function autoSend(m) {
    const name = (settings.quickForwardName || '').trim();
    if (!name) return false;
    if (Date.now() - m.time > AUTOFWD_MAX_AGE + 10 * 60000) return false; // esperou demais na fila: promoção velha
    const mm = api();
    if (!mm) throw new Error('o Telegram ainda está carregando');
    if (m.peerId > 0 && !(await isBotPeer(mm, m.peerId))) return false;  // conversa com pessoa: nunca

    let dest = findDestByName(await cachedDestinations(false), name);
    if (!dest) dest = findDestByName(await cachedDestinations(true), name);
    if (!dest) throw new Error(`não achei o grupo "${name}" nas suas conversas`);
    autoInfo.dest = dest.title;
    if (dest.peerId === m.peerId) return false;                            // veio do próprio grupo de destino
    if ((m.fwd || []).includes(dest.peerId)) { autoMark(m); return false; } // já foi encaminhada (pelo botão ↪)

    const hourAgo = Date.now() - 3600000;
    while (autoLog.length && autoLog[0] < hourAgo) autoLog.shift();
    if (autoLog.length >= AUTOFWD_PER_HOUR) throw new Error(`limite de ${AUTOFWD_PER_HOUR} encaminhamentos por hora atingido: as próximas mensagens foram ignoradas`);

    const { ok, failed } = await forwardTo(m, [dest.peerId], settings.fwdDropAuthor);
    if (!ok.length) throw new Error(`${dest.title}: ${failed.length ? failed[0].err : 'não enviou'}`);
    autoMark(m, dest.peerId);
    autoLog.push(Date.now());
    autoInfo.sent++;
    autoInfo.last = Date.now();
    autoInfo.err = '';
    return true;
  }

  async function autoPump() {
    if (autoInfo.busy) return;
    autoInfo.busy = true;
    try {
      while (autoQueue.length && settings.autoFwdOn) {
        const m = autoQueue.shift();
        if (autoSent.has(m.uid)) continue;
        try {
          if (await autoSend(m)) await sleep(AUTOFWD_GAP);
        } catch (e) {
          autoInfo.err = (e && e.message) || String(e);
          if (Date.now() - autoErrToastAt > 10 * 60000) { // avisa na tela, no máximo uma vez a cada 10 min
            autoErrToastAt = Date.now();
            toast('⚠️ Encaminhamento automático', autoInfo.err);
          }
          await sleep(AUTOFWD_GAP);
        }
      }
    } finally {
      autoInfo.busy = false;
      paintAuto();
    }
  }

  // chamado quando chega uma mensagem NOVA com alerta; kind = 'words' (palavras/estoque) ou 'price' (menor preço)
  function autoForward(m, kind) {
    if (!settings.autoFwdOn || !m || !m.peerId || !m.mid) return;
    if (kind === 'price' ? !settings.autoFwdPrice : !settings.autoFwdWords) return;
    if (!(settings.quickForwardName || '').trim()) return;
    if (Date.now() - m.time > AUTOFWD_MAX_AGE) return;
    if (autoSent.has(m.uid) || autoQueue.includes(m)) return;
    if (autoQueue.length >= 40) { autoInfo.err = 'fila cheia (40 mensagens): as novas foram ignoradas'; return; }
    autoQueue.push(m);
    autoPump();
  }

  // confere se o grupo de destino existe (para avisar logo, e não só na hora do primeiro envio)
  async function autoCheckDest(force) {
    if (!settings.autoFwdOn || autoInfo.checking) return;
    const name = (settings.quickForwardName || '').trim();
    if (!name) { paintAuto(); return; }
    autoInfo.checking = true;
    try {
      let dest = findDestByName(await cachedDestinations(false), name);
      if (!dest && force) dest = findDestByName(await cachedDestinations(true), name);
      if (dest) { autoInfo.dest = dest.title; autoInfo.err = ''; }
      else autoInfo.err = `não achei o grupo "${name}" nas suas conversas`;
    } catch (e) { /* o Telegram ainda está carregando: tenta de novo daqui a pouco */ } finally {
      autoInfo.checking = false;
    }
    paintAuto();
  }

  const autoBox = ctrl.querySelector('#tgx-autofwd');
  const autoWordsBox = ctrl.querySelector('#tgx-autofwd-words');
  const autoPriceBox = ctrl.querySelector('#tgx-autofwd-price');
  const autoStatusEl = ctrl.querySelector('#tgx-autofwd-status');

  function paintAuto() {
    autoWordsBox.disabled = autoPriceBox.disabled = !settings.autoFwdOn;
    if (!settings.autoFwdOn) { autoStatusEl.textContent = ''; return; }
    const name = (settings.quickForwardName || '').trim();
    const L = [];
    if (!name) L.push('⚠️ Preencha o nome do grupo de destino acima.');
    else if (autoInfo.err) L.push('⚠️ ' + autoInfo.err);
    else {
      const kinds = [settings.autoFwdWords && '🔔 palavras', settings.autoFwdPrice && '💰 menor preço'].filter(Boolean);
      L.push(`✓ Ligado → ${autoInfo.dest || name}` + (kinds.length ? ` (${kinds.join(' e ')})` : ' (marque abaixo o que enviar)'));
    }
    if (autoInfo.sent) {
      const hm = new Date(autoInfo.last).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
      L.push(`${autoInfo.sent} encaminhada${autoInfo.sent > 1 ? 's' : ''} desde que abriu a página · última às ${hm}`);
    }
    autoStatusEl.textContent = L.join('\n');
  }

  autoBox.checked = !!settings.autoFwdOn;
  autoWordsBox.checked = !!settings.autoFwdWords;
  autoPriceBox.checked = !!settings.autoFwdPrice;
  autoWordsBox.addEventListener('change', (e) => { settings.autoFwdWords = e.target.checked; saveSettings(); paintAuto(); });
  autoPriceBox.addEventListener('change', (e) => { settings.autoFwdPrice = e.target.checked; saveSettings(); paintAuto(); });
  autoBox.addEventListener('change', (e) => {
    settings.autoFwdOn = e.target.checked;
    saveSettings();
    autoInfo.err = ''; autoInfo.dest = '';
    if (settings.autoFwdOn) autoCheckDest(true); else autoQueue.length = 0;
    paintAuto();
  });
  quickName.addEventListener('change', () => { autoInfo.err = ''; autoInfo.dest = ''; autoCheckDest(true); });
  paintAuto();

  let pickerEl = null;
  function closePicker() {
    if (pickerEl) { pickerEl.remove(); pickerEl = null; }
  }

  function toggleRow(el, on) { el.classList.toggle('on', on); }

  async function openPicker(m, prefill) {
    closePicker();
    const back = document.createElement('div');
    back.id = 'tgx-picker-back';
    back.dataset.theme = isDark() ? 'dark' : 'light';
    back.innerHTML = `
      <div id="tgx-picker">
        <div class="pk-h">↪ Encaminhar para…</div>
        <input type="text" id="tgx-pk-search" placeholder="Buscar grupo ou conversa" autocomplete="off" spellcheck="false">
        <div class="pk-opt" id="tgx-pk-groups"><span class="pk-chk"></span><span>Só grupos e canais</span></div>
        <div class="pk-opt" id="tgx-pk-noauthor"><span class="pk-chk"></span><span>Sem mostrar o autor original</span></div>
        <div id="tgx-pk-list"><div class="pk-msg">Carregando conversas…</div></div>
        <div class="pk-foot">
          <button id="tgx-pk-cancel">Cancelar</button>
          <button id="tgx-pk-send" class="go" disabled>Encaminhar</button>
        </div>
      </div>`;
    document.body.appendChild(back);
    pickerEl = back;

    const q = (sel) => back.querySelector(sel);
    const search = q('#tgx-pk-search');
    if (prefill) search.value = prefill;
    const listEl = q('#tgx-pk-list');
    const groupsOpt = q('#tgx-pk-groups');
    const noAuthorOpt = q('#tgx-pk-noauthor');
    const sendBtn = q('#tgx-pk-send');

    let onlyGroups = !!settings.fwdOnlyGroups;
    let dropAuthor = !!settings.fwdDropAuthor;
    toggleRow(groupsOpt, onlyGroups);
    toggleRow(noAuthorOpt, dropAuthor);

    const selected = new Set();
    let dests = [];

    const paintSend = () => {
      sendBtn.disabled = selected.size === 0;
      sendBtn.textContent = selected.size ? `Encaminhar (${selected.size})` : 'Encaminhar';
    };

    function renderList() {
      const term = fold(search.value.trim()).s;
      listEl.textContent = '';
      const rows = dests.filter((d) =>
        (!onlyGroups || d.peerId < 0) && (!term || fold(d.title).s.includes(term))).slice(0, 300);
      if (!rows.length) {
        const e = document.createElement('div');
        e.className = 'pk-msg';
        e.textContent = dests.length ? 'Nenhuma conversa encontrada.' : 'Sem conversas para mostrar.';
        listEl.appendChild(e);
        return;
      }
      rows.forEach((d) => {
        const row = document.createElement('div');
        row.className = 'pk-row' + (selected.has(d.peerId) ? ' on' : '');
        const chk = document.createElement('span');
        chk.className = 'pk-chk';
        const name = document.createElement('span');
        name.className = 'pk-name';
        name.textContent = d.title;
        const tag = document.createElement('span');
        tag.className = 'pk-tag';
        tag.textContent = d.peerId < 0 ? 'grupo/canal' : 'pessoa';
        row.append(chk, name, tag);
        row.addEventListener('click', () => {
          if (selected.has(d.peerId)) selected.delete(d.peerId); else selected.add(d.peerId);
          toggleRow(row, selected.has(d.peerId));
          paintSend();
        });
        listEl.appendChild(row);
      });
    }

    // o Telegram não deve reagir às teclas digitadas na janela
    ['keydown', 'keyup', 'keypress'].forEach((t) => back.addEventListener(t, (e) => {
      e.stopPropagation();
      if (t === 'keydown' && e.key === 'Escape') closePicker();
    }));
    back.addEventListener('mousedown', (e) => { if (e.target === back) closePicker(); });
    q('#tgx-pk-cancel').addEventListener('click', closePicker);
    search.addEventListener('input', renderList);
    groupsOpt.addEventListener('click', () => {
      onlyGroups = !onlyGroups;
      settings.fwdOnlyGroups = onlyGroups;
      saveSettings();
      toggleRow(groupsOpt, onlyGroups);
      renderList();
    });
    noAuthorOpt.addEventListener('click', () => {
      dropAuthor = !dropAuthor;
      settings.fwdDropAuthor = dropAuthor;
      saveSettings();
      toggleRow(noAuthorOpt, dropAuthor);
    });

    sendBtn.addEventListener('click', async () => {
      if (!selected.size) return;
      const targets = [...selected];
      sendBtn.disabled = true;
      sendBtn.textContent = 'Enviando…';
      try {
        const { ok, failed } = await forwardTo(m, targets, dropAuthor);
        const nameOf = (id) => (dests.find((d) => d.peerId === id) || {}).title || String(id);
        if (ok.length) {
          settings.recentDests = [...ok, ...(settings.recentDests || []).filter((x) => !ok.includes(x))].slice(0, 8);
          saveSettings();
          toast('↪ Encaminhada', 'Enviada para: ' + ok.map(nameOf).join(', '));
        }
        if (failed.length) {
          toast('⚠️ Não foi possível encaminhar', failed.map((f) => `${nameOf(f.dest)} (${f.err})`).join('\n'));
        }
        closePicker();
      } catch (e) {
        toast('⚠️ Não foi possível encaminhar', (e && e.message) || String(e));
        paintSend();
      }
    });

    search.focus();
    try {
      dests = await loadDestinations();
      if (pickerEl === back) renderList();
    } catch (e) {
      listEl.textContent = '';
      const err = document.createElement('div');
      err.className = 'pk-msg';
      err.textContent = (e && e.message) || 'Não foi possível carregar as conversas.';
      listEl.appendChild(err);
    }
  }

  /* ---------------------------------------------------------
   * HISTÓRICO DE MENSAGENS COM ALERTA: dois históricos separados, cada um com o seu botão no topo
   *   🔔 palavras cadastradas (e produtos em estoque mínimo)
   *   💰 produto no menor preço já visto
   * Toda mensagem com alerta é guardada à parte e continua lá mesmo depois de sair do chat "Novas mensagens"
   * (limite de mensagens, botão 🗑...).
   * ------------------------------------------------------- */
  const PRICE_TAG = '💰 menor preço já visto';
  const HIST_ALERTS = {
    words: {
      kind: 'words', key: 'tgx_alerts_v1', dkey: 'tgx_alerts_dismissed_v1',
      btn: overlay.querySelector('#tgx-alerts-btn'), icon: '🔔', name: 'palavras', title: 'Mensagens com palavras de alerta',
      list: [], dismissed: new Set(),
    },
    price: {
      kind: 'price', key: 'tgx_minalerts_v1', dkey: 'tgx_minalerts_dismissed_v1',
      btn: overlay.querySelector('#tgx-minalerts-btn'), icon: '💰', name: 'menor preço', title: 'Produtos no menor preço já visto',
      list: [], dismissed: new Set(),
    },
  };
  const HW = HIST_ALERTS.words, HP = HIST_ALERTS.price;
  const asList = (v) => (Array.isArray(v) ? v.filter((a) => a && a.uid) : []);
  HW.list = asList(store.get(HW.key, []));
  HP.list = asList(store.get(HP.key, []));
  HW.dismissed = new Set(store.get(HW.dkey, []));
  const alSave = (H) => store.set(H.key, H.list);
  // mensagens que você removeu do histórico: não voltam (nem ao cadastrar palavra nova nem ao reabrir a página)
  const saveDismissed = (H) => store.set(H.dkey, [...H.dismissed].slice(-3000));
  const saveAlerts = () => { alSave(HW); alSave(HP); }; // (o botão ↪ e o envio automático também gravam a marca "já encaminhada")

  // as versões anteriores guardavam os dois tipos juntos em tgx_alerts_v1: separa na primeira vez
  (function separateOldAlerts() {
    const stored = store.get(HP.dkey, null);
    HP.dismissed = new Set(stored === null ? [...HW.dismissed] : stored);
    let moved = false;
    HW.list = HW.list.filter((a) => {
      const words = a.alertWords || [];
      if (!words.includes(PRICE_TAG)) return true;
      moved = true;
      if (!HP.list.some((x) => x.uid === a.uid)) HP.list.push({ ...a, alertWords: [PRICE_TAG], alertKind: 'price' });
      const rest = words.filter((w) => w !== PRICE_TAG);
      if (!rest.length) return false; // era só aviso de menor preço: sai do histórico de palavras
      a.alertWords = rest;
      return true;
    });
    if (moved) { HP.list.sort((a, b) => a.time - b.time); alSave(HW); alSave(HP); }
    if (stored === null) saveDismissed(HP);
  })();

  function updateAlertsBadge() {
    Object.values(HIST_ALERTS).forEach((H) => {
      const n = H.list.filter((a) => !a.viewed).length;
      const bdg = H.btn.querySelector('.tgx-abdg');
      bdg.style.display = n > 0 ? 'flex' : 'none';
      bdg.textContent = String(n);
      H.btn.title = `${H.title} (${H.list.length} guardada${H.list.length === 1 ? '' : 's'}${n ? `, ${n} nova${n > 1 ? 's' : ''}` : ''})`;
    });
  }

  // quiet = não conta como "nova" no selo; persist = false para gravar uma vez só depois de vários
  function saveEntry(H, m, words, quiet, persist, extra) {
    if (H.dismissed.has(m.uid)) return;
    const i = H.list.findIndex((a) => a.uid === m.uid);
    if (i >= 0) {
      const merged = [...new Set([...(H.list[i].alertWords || []), ...words])];
      if (merged.length === (H.list[i].alertWords || []).length) return;
      H.list[i].alertWords = merged;
    } else {
      H.list.push({
        uid: m.uid, peerId: m.peerId, mid: m.mid, title: m.title, sender: m.sender,
        text: m.text, entities: m.entities || [], media: m.media || null, time: m.time,
        alertWords: words, savedAt: Date.now(), viewed: !!quiet, fwd: m.fwd, ...(extra || {}),
      });
      H.list.sort((a, b) => a.time - b.time);
      if (H.list.length > CFG.maxAlerts) H.list.splice(0, H.list.length - CFG.maxAlerts);
    }
    if (persist !== false) {
      alSave(H);
      updateAlertsBadge();
      if (alertsEl) { if (alertsKind === H.kind) renderAlertsList(); else paintAlertTabs(); }
    }
  }
  const saveAlert = (m, words, quiet, persist) => saveEntry(HW, m, words, quiet, persist);
  // produto no menor preço já visto: guarda também o selo do preço ("Menor preço que já vi! Antes: ...")
  const savePriceAlert = (m) => saveEntry(HP, m, [PRICE_TAG], false, true,
    { alertKind: 'price', pv: m.pv ? { cls: m.pv.cls, label: m.pv.label } : null });

  // a mesma mensagem pode estar nos dois históricos: a marca "já encaminhada" vale para os dois
  function syncFwd(m) {
    Object.values(HIST_ALERTS).forEach((H) => {
      const a = H.list.find((x) => x.uid === m.uid);
      if (a && a !== m) a.fwd = m.fwd;
    });
  }

  // procura no que já está no chat (ao cadastrar palavra nova e ao abrir a página): só alertas de palavras
  function retroScanAlerts() {
    if (!settings.alertsOn) return;
    let changed = false;
    messages.forEach((m) => {
      const hits = findHits(m.text, extraTexts(m));
      if (!hits) return;
      const before = HW.list.length;
      saveAlert(m, hits.words, true, false);
      changed = changed || HW.list.length !== before;
    });
    // (palavras novas em alertas já guardados também foram atualizadas)
    alSave(HW);
    updateAlertsBadge();
    if (alertsEl && alertsKind === 'words') renderAlertsList();
    return changed;
  }

  let alertsEl = null;
  let alertsKind = 'words';
  let alertFilter = '';

  function closeAlerts() {
    if (alertsEl) { alertsEl.remove(); alertsEl = null; }
  }

  // as duas abas (🔔 e 💰) no alto da janela, com o total de cada histórico
  function paintAlertTabs() {
    if (!alertsEl) return;
    alertsEl.querySelectorAll('.al-tab').forEach((t) => {
      const H = HIST_ALERTS[t.dataset.k];
      const cur = t.dataset.k === alertsKind;
      const nw = H.list.filter((a) => !a.viewed).length;
      t.classList.toggle('on', cur);
      t.querySelector('i').textContent = String(H.list.length) + (!cur && nw ? ` · ${nw} nova${nw > 1 ? 's' : ''}` : '');
    });
  }

  function renderAlertsList() {
    if (!alertsEl) return;
    const H = HIST_ALERTS[alertsKind];
    const alerts = H.list;
    const list = alertsEl.querySelector('#tgx-alerts-list');
    const chips = alertsEl.querySelector('.al-chips');
    paintAlertTabs();

    // filtros por palavra (só no histórico de palavras)
    const allWords = H.kind === 'words'
      ? [...new Set(alerts.flatMap((a) => a.alertWords || []))].sort((a, b) => a.localeCompare(b))
      : [];
    if (alertFilter && !allWords.includes(alertFilter)) alertFilter = '';
    chips.textContent = '';
    if (allWords.length > 1) {
      ['', ...allWords].forEach((w) => {
        const c = document.createElement('span');
        c.className = 'al-chip' + (alertFilter === w ? ' on' : '');
        c.textContent = w || 'Todas';
        c.addEventListener('click', () => { alertFilter = w; renderAlertsList(); });
        chips.appendChild(c);
      });
    }

    const items = alerts.filter((a) => !alertFilter || (a.alertWords || []).includes(alertFilter)).slice().reverse(); // mais recentes primeiro
    alertsEl.querySelector('.al-count').textContent =
      alertFilter ? `${items.length} de ${alerts.length}` : `${alerts.length} guardada${alerts.length === 1 ? '' : 's'}`;

    const keepTop = list.scrollTop;
    list.textContent = '';
    if (!items.length) {
      const e = document.createElement('div');
      e.className = 'al-empty';
      e.textContent = alerts.length
        ? 'Nenhuma mensagem com essa palavra.'
        : (H.kind === 'words'
          ? 'Nenhuma mensagem com alerta de palavra ainda. Cadastre palavras no painel "Rolagem e alertas": as mensagens que tiverem alguma delas ficam guardadas aqui.'
          : 'Nenhum produto no menor preço já visto ainda. Ligue o "💰 Avisar quando o produto estiver no menor preço já visto" no painel "Rolagem e alertas": os produtos que já tinham histórico e chegarem pelo menos R$ 1,00 mais baratos ficam guardados aqui.');
      list.appendChild(e);
      return;
    }

    thumbRootOverride = list; // as fotos desta lista carregam conforme a rolagem dela
    items.forEach((a) => {
      if (H.kind === 'price') a.alertKind = 'price';
      const b = bubbleFor(a);
      const x = document.createElement('button');
      x.className = 'tgx-alert-x';
      x.textContent = '✕';
      x.title = `Remover do histórico de ${H.name}`;
      x.addEventListener('click', (e) => {
        e.stopPropagation();
        H.dismissed.add(a.uid);
        saveDismissed(H);
        H.list = H.list.filter((y) => y.uid !== a.uid);
        alSave(H);
        updateAlertsBadge();
        renderAlertsList();
      });
      b.appendChild(x);
      list.appendChild(b);
    });
    thumbRootOverride = null;
    list.scrollTop = keepTop;
  }

  function openAlerts(kind) {
    closeAlerts();
    const H = HIST_ALERTS[kind];
    const back = document.createElement('div');
    back.id = 'tgx-alerts-back';
    back.dataset.theme = isDark() ? 'dark' : 'light';
    back.innerHTML = `
      <div id="tgx-alerts-box">
        <div class="al-h"><b></b><span class="al-count"></span>
          <button class="al-clear" title="Apagar todo este histórico">🗑</button>
          <button class="al-close" title="Fechar">✕</button></div>
        <div class="al-tabs">
          <span class="al-tab" data-k="words">🔔 Palavras <i></i></span>
          <span class="al-tab" data-k="price">💰 Menor preço <i></i></span>
        </div>
        <div class="al-chips"></div>
        <div id="tgx-alerts-list"></div>
      </div>`;
    back.querySelector('.al-h b').textContent = `${H.icon} ${H.title}`;
    document.body.appendChild(back);
    alertsEl = back;
    alertsKind = kind;
    alertFilter = '';

    ['keydown', 'keyup', 'keypress'].forEach((t) => back.addEventListener(t, (e) => {
      e.stopPropagation();
      if (t === 'keydown' && e.key === 'Escape') closeAlerts();
    }));
    back.addEventListener('mousedown', (e) => { if (e.target === back) closeAlerts(); });
    back.querySelector('.al-close').addEventListener('click', closeAlerts);
    back.querySelectorAll('.al-tab').forEach((t) => t.addEventListener('click', () => {
      if (t.dataset.k !== alertsKind) openAlerts(t.dataset.k);
    }));
    back.querySelector('.al-clear').addEventListener('click', () => {
      const K = HIST_ALERTS[alertsKind];
      if (!K.list.length) return;
      if (!window.confirm(`Apagar as ${K.list.length} mensagens guardadas no histórico de ${K.name}?`)) return;
      K.list.forEach((a) => K.dismissed.add(a.uid));
      saveDismissed(K);
      K.list = [];
      alSave(K);
      updateAlertsBadge();
      renderAlertsList();
    });

    renderAlertsList();
    // ao abrir, tudo que era "novo" neste histórico passa a ser visto (o outro continua com as novas dele)
    if (H.list.some((a) => !a.viewed)) {
      H.list.forEach((a) => { a.viewed = true; });
      alSave(H);
      updateAlertsBadge();
      paintAlertTabs();
    }
  }

  const toggleAlerts = (k) => (alertsEl && alertsKind === k ? closeAlerts() : openAlerts(k));
  HW.btn.addEventListener('click', () => toggleAlerts('words'));
  HP.btn.addEventListener('click', () => toggleAlerts('price'));
  updateAlertsBadge();
  retroScanAlerts(); // ao abrir a página: guarda o que já está no chat e tem palavra cadastrada

  /* ---------------------------------------------------------
   * SINCRONIZAR COM O GITHUB (configurações + banco de preços entre computadores)
   * Cada computador grava SÓ os próprios arquivos num repositório privado seu e lê os dos outros para juntar.
   * Como ninguém escreve no arquivo de ninguém, não existe conflito e nada se perde.
   *   tgx-sync/devices/<id>.json         quem é cada computador (nome, última vez visto)
   *   tgx-sync/settings/<id>.json        configurações (cada item com a hora da última mudança: vale a mais nova)
   *   tgx-sync/hist/<id>.json            conversas cujo histórico já foi lido inteiro (o computador novo não relê)
   *   tgx-sync/prices/e<N>/<id>/<n>.json produtos e preços (em partes; só a parte aberta é reescrita)
   *   tgx-sync/epoch.json                "apagar preços" feito em qualquer computador vale para todos
   * Não vão para o repositório: chave do estoque, token do GitHub, som, velocidade da rolagem e o envio automático.
   * ------------------------------------------------------- */
  const SY_VER = '9.2';
  const SY_ROOT = 'tgx-sync';
  // configurações que acompanham você de um computador para o outro (o resto fica só em cada computador)
  const SY_KEYS = ['keywords', 'alertsOn', 'wholeWord', 'dedupeOn', 'dedupeMinutes', 'priceOn', 'minAlertOn',
    'fwdOnlyGroups', 'fwdDropAuthor', 'quickForwardName', 'histDays', 'histPeople'];
  const SY_PULL_EVERY = 90000;          // confere se há novidade no repositório
  const SY_PUSH_EVERY = 20 * 60000;     // envia os preços novos no máximo a cada 20 min
  const SY_HIST_EVERY = 15 * 60000;
  const SY_BEAT_EVERY = 6 * 3600000;
  const SY_CHUNK_MAX = 1000;            // produtos por arquivo de preços
  const SY_FILES_PER_CYCLE = 12;        // arquivos baixados por rodada (o resto vem na rodada seguinte)
  const SY_PACE = 1200;                 // ms mínimos entre duas gravações (o GitHub pede calma)
  const SY_BACKOFF = 20000;             // espera depois de uma falha (dobra a cada falha seguida, até 15 min)
  const SY_STATE_KEY = 'tgx_sync_v1';
  const SY_TOKEN_KEY = 'tgx_sync_token_v1';

  const SY = Object.assign({
    on: false, repo: '', name: '', dev: '', epoch: 0, known: {}, own: {}, seq: 0, ts: {}, snap: {},
    lastPull: 0, lastPush: 0, lastHist: 0, lastBeat: 0, beatSig: '', okAt: 0, err: '', first: true,
    setDirty: false, pendingReset: false, baseline: -1, histN: 0, maxT: 0, stats: { got: 0, merged: 0, sent: 0, files: 0 },
  }, store.get(SY_STATE_KEY, {}) || {});
  ['known', 'own', 'ts', 'snap', 'stats'].forEach((k) => { if (!SY[k] || typeof SY[k] !== 'object') SY[k] = k === 'stats' ? { got: 0, merged: 0, sent: 0, files: 0 } : {}; });
  if (!/^d[a-z0-9]{8}$/.test(SY.dev || '')) {
    let s = 'd';
    const c = 'abcdefghijklmnopqrstuvwxyz0123456789';
    for (let i = 0; i < 8; i++) s += c[Math.floor(Math.random() * c.length)];
    SY.dev = s;
  }
  if (!SY.name) SY.name = 'Computador ' + SY.dev.slice(1, 4);
  const sySave = () => store.set(SY_STATE_KEY, SY);

  // parte que não vai para o disco
  const SR = {
    token: '', busy: false, branch: '', checked: false, tree: null, etag: '', retryAt: 0, fails: 0, force: false,
    lastPut: 0, open: null, devices: {}, backlog: false, dirtyPull: false, emptyRepo: false, warn: '', msg: '', prog: '', lastSet: 0, remoteKeys: new Set(), tokenWhere: '',
  };
  PDB.track = SY.baseline === SY.epoch && SY.baseline >= 0; // já fez a carga inicial: continua marcando o que muda

  function syTokenGet() {
    try { if (typeof GM_getValue === 'function') { SR.tokenWhere = 'gm'; return String(GM_getValue(SY_TOKEN_KEY, '') || ''); } } catch (e) { /* ignora */ }
    SR.tokenWhere = 'ls';
    return String(store.get(SY_TOKEN_KEY, '') || '');
  }
  function syTokenSet(v) {
    try { if (typeof GM_setValue === 'function') { GM_setValue(SY_TOKEN_KEY, v); SR.tokenWhere = 'gm'; return; } } catch (e) { /* ignora */ }
    SR.tokenWhere = 'ls';
    store.set(SY_TOKEN_KEY, v);
  }
  SR.token = syTokenGet();

  /* ----- base64 / pedidos ao GitHub ----- */
  function syB64(str) {
    let bytes;
    if (typeof TextEncoder !== 'undefined') bytes = new TextEncoder().encode(str);
    else {
      const u = unescape(encodeURIComponent(str));
      bytes = new Uint8Array(u.length);
      for (let i = 0; i < u.length; i++) bytes[i] = u.charCodeAt(i);
    }
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  function syUnB64(b64) {
    const bin = atob(String(b64).replace(/\s+/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8').decode(bytes);
    return decodeURIComponent(escape(bin));
  }
  const syEnc = (p) => p.split('/').map(encodeURIComponent).join('/');
  const syHdr = (s) => {
    const o = {};
    String(s || '').split(/\r?\n/).forEach((l) => { const i = l.indexOf(':'); if (i > 0) o[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim(); });
    return o;
  };

  function syHttp(method, path, body, extra) {
    return new Promise((resolve) => {
      const nope = (err) => ({ status: 0, err, headers: {}, text: '' });
      if (typeof GM_xmlhttpRequest !== 'function') { resolve(nope('o seu gerenciador de scripts não permite conexões externas')); return; }
      let done = false;
      const fin = (r) => { if (!done) { done = true; resolve(r); } };
      const headers = Object.assign({ Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + SR.token, 'X-GitHub-Api-Version': '2022-11-28' }, extra || {});
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      try {
        GM_xmlhttpRequest({
          method, url: 'https://api.github.com' + path, headers, timeout: 45000,
          data: body === undefined ? undefined : JSON.stringify(body),
          onload: (r) => fin({ status: r.status, text: r.responseText || '', headers: syHdr(r.responseHeaders) }),
          onerror: () => fin(nope('sem conexão com o GitHub')),
          ontimeout: () => fin(nope('o GitHub demorou demais para responder')),
          onabort: () => fin(nope('pedido cancelado')),
        });
      } catch (e) { fin(nope(String((e && e.message) || e))); }
    });
  }
  const syLimited = (r) => (r.status === 403 || r.status === 429) &&
    (r.headers['x-ratelimit-remaining'] === '0' || !!r.headers['retry-after'] || /rate limit|abuse|secondary/i.test(r.text || ''));
  function syWait(r) {
    const ra = Number(r.headers['retry-after']);
    if (ra > 0) return ra * 1000 + 500;
    const reset = Number(r.headers['x-ratelimit-reset']);
    if (reset > 0) return Math.max(2000, reset * 1000 - Date.now() + 1000);
    return 60000;
  }
  // até 3 tentativas (rede ruim / GitHub instável / limite de pedidos)
  async function syCall(method, path, body, extra) {
    let r = null;
    for (let a = 0; a < 3; a++) {
      r = await syHttp(method, path, body, extra);
      if (r.status === 0 || r.status >= 500) { await bgSleep(1500 * (a + 1) * (a + 1)); continue; }
      if (syLimited(r)) {
        const w = syWait(r);
        if (w > 120000) { SR.retryAt = Date.now() + w; break; }
        await bgSleep(w);
        continue;
      }
      break;
    }
    return r;
  }
  function syExplain(r) {
    if (!r) return 'erro desconhecido';
    if (r.status === 0) return r.err || 'sem conexão';
    let msg = '';
    try { msg = String((JSON.parse(r.text) || {}).message || ''); } catch (e) { /* ignora */ }
    if (r.status === 401) return 'o GitHub não aceitou o token (inválido, expirado ou apagado)';
    if (syLimited(r)) return 'limite de pedidos do GitHub: espero um pouco e tento de novo';
    if (r.status === 403) return 'o token não tem permissão para isso (precisa de "Contents: Read and write" neste repositório)';
    if (r.status === 404) return 'repositório ou arquivo não encontrado (confira o nome "usuario/repositorio" e se o token tem acesso a ele)';
    if (r.status === 409 || r.status === 422) return 'o GitHub recusou a gravação (conflito)' + (msg ? `: ${msg}` : '');
    return `erro ${r.status} do GitHub` + (msg ? `: ${msg}` : '');
  }

  async function syRepoCheck() {
    const r = await syCall('GET', '/repos/' + SY.repo);
    if (r.status !== 200) return { err: syExplain(r) };
    let j = null;
    try { j = JSON.parse(r.text); } catch (e) { return { err: 'resposta inesperada do GitHub' }; }
    if (!j || j.private !== true) return { err: 'este repositório é PÚBLICO: qualquer pessoa veria suas configurações e preços. Use um repositório privado.' };
    SR.branch = String(j.default_branch || 'main');
    SR.checked = true;
    return { ok: true, name: j.full_name || SY.repo };
  }

  // lista todos os arquivos do repositório de uma vez (e, se nada mudou, o GitHub responde "304" sem gastar a cota)
  async function syTree() {
    const hdr = SR.tree && SR.etag && !SR.dirtyPull ? { 'If-None-Match': SR.etag } : undefined;
    const r = await syCall('GET', `/repos/${SY.repo}/git/trees/${encodeURIComponent(SR.branch || 'HEAD')}?recursive=1`, undefined, hdr);
    if (r.status === 304 && SR.tree) return { same: true };
    if (hdr && r.status === 200 && !String(r.text || '').trim()) return { same: true }; // alguns navegadores devolvem "200 vazio" no lugar do 304
    if (r.status === 409 || r.status === 404) { SR.tree = new Map(); SR.etag = ''; SR.emptyRepo = true; return { tree: SR.tree, empty: true }; } // repositório ainda sem arquivos
    if (r.status !== 200) return { err: syExplain(r) };
    let j = null;
    try { j = JSON.parse(r.text); } catch (e) { return { err: 'resposta inesperada do GitHub' }; }
    const map = new Map();
    ((j && j.tree) || []).forEach((t) => { if (t && t.type === 'blob' && typeof t.path === 'string' && t.path.startsWith(SY_ROOT + '/')) map.set(t.path, t.sha); });
    SR.warn = j && j.truncated ? 'o repositório tem arquivos demais para listar de uma vez' : '';
    SR.emptyRepo = false;
    SR.tree = map;
    SR.etag = r.headers.etag || '';
    return { tree: map };
  }

  async function syBlob(sha) {
    const r = await syCall('GET', `/repos/${SY.repo}/git/blobs/${sha}`);
    if (r.status !== 200) return { err: syExplain(r) };
    try {
      const j = JSON.parse(r.text);
      const text = j.encoding === 'base64' ? syUnB64(j.content) : String(j.content || '');
      return { obj: JSON.parse(text) };
    } catch (e) { return { err: 'arquivo do repositório com formato inválido', bad: true }; }
  }

  async function syPace() {
    const w = SR.lastPut + SY_PACE - Date.now();
    if (w > 0) await bgSleep(w);
    SR.lastPut = Date.now();
  }
  async function syRefreshSha(path) {
    const r = await syCall('GET', `/repos/${SY.repo}/contents/${syEnc(path)}` + (SR.branch ? '?ref=' + encodeURIComponent(SR.branch) : ''));
    if (r.status === 200) {
      try { const j = JSON.parse(r.text); if (j && j.sha) { SY.own[path] = j.sha; if (SR.tree) SR.tree.set(path, j.sha); return; } } catch (e) { /* ignora */ }
    }
    if (r.status === 404) { delete SY.own[path]; if (SR.tree) SR.tree.delete(path); }
  }
  // cria ou troca um arquivo. Se o GitHub disser que o arquivo mudou, descobre a versão atual e tenta de novo.
  async function syPut(path, obj, msg) { return syPutB64(path, syB64(JSON.stringify(obj)), msg); }
  async function syPutB64(path, content, msg) {
    let last = null;
    for (let a = 0; a < 4; a++) {
      const sha = (SR.tree && SR.tree.get(path)) || SY.own[path] || '';
      const body = { message: msg, content };
      if (sha) body.sha = sha;
      if (SR.branch && !SR.emptyRepo) body.branch = SR.branch;
      await syPace();
      last = await syCall('PUT', `/repos/${SY.repo}/contents/${syEnc(path)}`, body);
      if (last.status === 200 || last.status === 201) {
        let j = null;
        try { j = JSON.parse(last.text); } catch (e) { /* ignora */ }
        const ns = j && j.content && j.content.sha;
        if (ns) { SY.own[path] = ns; if (SR.tree) SR.tree.set(path, ns); }
        SR.emptyRepo = false;
        return { ok: true };
      }
      if (last.status === 409 || last.status === 422) { await bgSleep(1000 + Math.random() * 1500); await syRefreshSha(path); continue; }
      break;
    }
    return { err: syExplain(last) };
  }

  /* ----- validação do que vem do repositório (um arquivo estragado nunca pode atrapalhar o script) ----- */
  const syStr = (x, max) => typeof x === 'string' && x.length > 0 && x.length <= max;
  const syNum = (x) => typeof x === 'number' && isFinite(x);
  function syCleanRec(r) {
    if (!r || typeof r !== 'object' || !Array.isArray(r.i) || !Array.isArray(r.w) || !Array.isArray(r.h)) return null;
    const i = r.i.filter((x) => syStr(x, 80)).slice(0, 6);
    const w = r.w.filter((x) => syStr(x, 60)).slice(0, 14);
    if (!i.length && w.length < 2) return null;
    const h = [];
    for (let j = 0; j + 1 < r.h.length && h.length < PDB_POINTS * 2 + 2; j += 2) {
      const t = r.h[j], c = r.h[j + 1];
      if (syNum(t) && syNum(c) && t > 0 && t < 1e8 && c >= 1 && c <= 50000000) h.push(Math.round(t), Math.round(c));
    }
    const pos = (x) => (syNum(x) && x > 0 && x < 1e9 ? Math.round(x) : 0);
    return { i, w, h, m: pos(r.m), a: pos(r.a), l: pos(r.l), k: pos(r.k) };
  }

  // junta um produto vindo de outro computador (é só somar: preço repetido não conta duas vezes)
  function pdbMergeRemote(r) {
    let e = pdbFind(r.i, r.w);
    let changed = false;
    if (!e) {
      if (!r.h.length) return false;
      e = pdbNew(r.i, r.w);
      changed = true;
    } else {
      r.i.forEach((id) => {
        if (!e.ids.includes(id) && e.ids.length < 6) { e.ids.push(id); if (!PDB.byId.has(id)) PDB.byId.set(id, e); changed = true; }
      });
    }
    const oldest = e.h.length ? e.h[0] : 0;
    const full = e.h.length / 2 >= PDB_POINTS;
    for (let j = 0; j + 1 < r.h.length; j += 2) {
      if (full && r.h[j] < oldest) continue; // mais antigo que tudo que está guardado: só inflaria a contagem
      if (pdbAddPoint(e, r.h[j], r.h[j + 1])) changed = true;
    }
    if (r.m > 0 && (!e.min || r.m < e.min)) { e.min = r.m; e.minAt = r.a || r.l; changed = true; }
    else if (r.m > 0 && r.m === e.min && r.a > e.minAt) { e.minAt = r.a; changed = true; }
    if (r.l > e.last) { e.last = r.l; changed = true; }
    if (r.k > e.cnt) { e.cnt = r.k; changed = true; }
    if (changed) { PDB.dirty.add(e.n); pdbFlushSoon(); } // grava aqui, mas NÃO marca para enviar de volta
    return changed;
  }

  async function syMergePrices(obj) {
    const recs = obj && Array.isArray(obj.recs) ? obj.recs.slice(0, 5000) : [];
    let ch = 0;
    for (let i = 0; i < recs.length; i++) {
      const r = syCleanRec(recs[i]);
      if (r && pdbMergeRemote(r)) ch++;
      if (i % 150 === 149) await sleep(0); // respira: não trava a tela
    }
    if (PDB.items.size > PDB_MAX) pdbEvict();
    return ch;
  }

  /* ----- configurações ----- */
  const syBool = (v) => (typeof v === 'boolean' ? v : undefined);
  const syInt = (lo, hi) => (v) => (syNum(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : undefined);
  const SY_CLEAN = {
    keywords: (v) => (Array.isArray(v) ? v.filter((x) => syStr(x, 80)).slice(0, 300) : undefined),
    alertsOn: syBool, wholeWord: syBool, dedupeOn: syBool, priceOn: syBool, minAlertOn: syBool,
    fwdOnlyGroups: syBool, fwdDropAuthor: syBool, histPeople: syBool,
    dedupeMinutes: syInt(1, 120), histDays: syInt(0, 3650),
    quickForwardName: (v) => (typeof v === 'string' && v.length <= 80 ? v : undefined),
  };

  function syNoteSettings() {
    if (!SY.on) return;
    let ch = false;
    SY_KEYS.forEach((k) => {
      const j = JSON.stringify(settings[k]);
      if (SY.snap[k] === j) return;
      const firstTime = SY.snap[k] === undefined;
      SY.snap[k] = j;
      if (!firstTime) { SY.maxT = Math.max(Date.now(), (SY.maxT || 0) + 1); SY.ts[k] = SY.maxT; ch = true; }
    });
    if (ch) { SY.setDirty = true; sySave(); }
  }
  function syInitSnap() {
    SY_KEYS.forEach((k) => { if (SY.snap[k] === undefined) SY.snap[k] = JSON.stringify(settings[k]); });
    syNoteSettings(); // o que mudou enquanto a sincronização estava desligada vale como mudança nova
  }

  // mostra nos campos do painel o que veio de outro computador
  function syApplyUi(changed) {
    try {
      alertsBox.checked = !!settings.alertsOn;
      wholeBox.checked = !!settings.wholeWord;
      minAlertBox.checked = !!settings.minAlertOn;
      priceBox.checked = !!settings.priceOn;
      dedupeBox.checked = !!settings.dedupeOn;
      dedupeMin.value = settings.dedupeMinutes;
      quickName.value = settings.quickForwardName || '';
      quickNoAuthor.checked = !!settings.fwdDropAuthor;
      histDaysIn.value = Math.max(0, Math.floor(Number(settings.histDays) || 0));
      histPeopleBox.checked = !!settings.histPeople;
      renderChips();
      if (changed.includes('keywords')) retroScanAlerts();
      if (changed.includes('quickForwardName')) { destCache = { t: 0, list: [] }; autoInfo.err = ''; autoInfo.dest = ''; autoCheckDest(true); }
      if (changed.includes('histDays')) { HIST.state = 'run'; paintHist(); }
      if (isOpen()) renderAll();
    } catch (e) { errlog('sync: atualizar painel', e); }
  }

  function syMergeSettings(obj) {
    if (!obj || typeof obj !== 'object' || !obj.keys || typeof obj.keys !== 'object') return 0;
    const changed = [];
    SY_KEYS.forEach((k) => {
      const it = obj.keys[k];
      if (!it || !syNum(it.t) || it.t <= 0) return;
      SR.remoteKeys.add(k);
      if (it.t > (SY.maxT || 0)) SY.maxT = it.t;
      if (it.t <= (SY.ts[k] || 0)) return;
      let v = SY_CLEAN[k](it.v);
      if (v === undefined) return;
      if (k === 'keywords' && SY.first && !SY.ts.keywords && Array.isArray(settings.keywords) && settings.keywords.length) {
        // primeira conexão: junta as palavras que já existiam aqui com as do repositório (ninguém perde palavra)
        const have = new Set(v.map((w) => fold(w).s.trim()));
        const extra = settings.keywords.filter((w) => { const f = fold(w).s.trim(); if (!f || have.has(f)) return false; have.add(f); return true; });
        if (extra.length) {
          v = v.concat(extra).slice(0, 300);
          SY.maxT = Math.max(Date.now(), (SY.maxT || 0) + 1, it.t + 1); // mais nova que a do repositório: a união é publicada
          SY.ts[k] = SY.maxT; SY.setDirty = true;
          settings[k] = v; SY.snap[k] = JSON.stringify(v);
          changed.push(k);
          return;
        }
      }
      SY.ts[k] = it.t;
      if (JSON.stringify(settings[k]) === JSON.stringify(v)) { SY.snap[k] = JSON.stringify(v); return; }
      settings[k] = v;
      SY.snap[k] = JSON.stringify(v);
      changed.push(k);
    });
    if (changed.length) { saveSettings(); syApplyUi(changed); }
    return changed.length;
  }

  /* ----- progresso da leitura do histórico ----- */
  function syHistDone() {
    const o = {};
    let n = 0;
    Object.keys(histState.chats || {}).forEach((id) => {
      const s = histState.chats[id];
      if (s && s.done && s.hi > 0) { o[id] = [s.hi, s.lo || 0, s.days || 0, s.tm || 0]; n++; }
    });
    return { o, n };
  }
  // devolve null se ainda não dá para usar (não sei de qual conta é este computador): tenta de novo depois
  function syMergeHist(obj) {
    if (!obj || typeof obj !== 'object' || !obj.chats || typeof obj.chats !== 'object') return 0;
    if ((obj.epoch || 0) !== SY.epoch) return 0;
    if (!obj.me || !histState.me) return histState.me ? 0 : null;
    if (obj.me !== histState.me) return 0; // outra conta do Telegram: os números das conversas não valem
    const days = Math.max(0, Math.floor(Number(settings.histDays) || 0));
    let n = 0;
    Object.keys(obj.chats).forEach((id) => {
      const a = obj.chats[id];
      if (!Array.isArray(a) || !(a[0] > 0) || !syNum(a[0])) return;
      if (!histCovers(a[2] || 0, days)) return;                       // o outro computador não leu o período que este quer
      const cur = histState.chats[id];
      if (cur && (cur.done || cur.hi > a[0])) return;                 // já sei tanto quanto ele
      histState.chats[id] = { lo: a[1] || 0, hi: a[0], done: true, days: a[2] || 0, n: 0, p: 0, tm: a[3] || 0 };
      n++;
    });
    if (n) histSave();
    return n;
  }

  /* ----- apagar preços em todos os computadores ----- */
  async function syWipeLocal() {
    HIST.epoch++; HIST.round = 0; HIST.err = ''; HIST.state = 'run'; HIST.chat = '';
    histUpAt.clear();
    await pdbClear();
    try { paintHist(); } catch (e) { /* ignora */ }
  }
  function syForgetRemotePrices() {
    Object.keys(SY.known).forEach((k) => { if (k.startsWith(SY_ROOT + '/prices/') || k.startsWith(SY_ROOT + '/hist/')) delete SY.known[k]; });
    Object.keys(SY.own).forEach((k) => { if (k.startsWith(SY_ROOT + '/prices/')) delete SY.own[k]; });
    SR.open = null; SY.seq = 0; SY.histN = 0; SY.lastHist = 0;
  }
  async function syAdopt(ep) {
    await syWipeLocal();
    SY.epoch = ep;
    SY.baseline = ep;
    PDB.track = true;
    syForgetRemotePrices();
    SY.pendingReset = false;
    sySave();
  }
  async function syDoReset() {
    let remote = SY.epoch;
    const ep = SY_ROOT + '/epoch.json';
    if (SR.tree && SR.tree.has(ep)) {
      const b = await syBlob(SR.tree.get(ep));
      if (b.obj && Number.isInteger(b.obj.epoch) && b.obj.epoch > remote) remote = b.obj.epoch;
    }
    const next = remote + 1;
    const r = await syPut(ep, { v: 1, epoch: next, by: SY.dev, name: SY.name, at: Date.now() }, 'apagar precos ' + SY.name);
    if (!r.ok) return r;
    SY.epoch = next; SY.baseline = next; PDB.track = true;
    syForgetRemotePrices();
    SY.known[ep] = SR.tree && SR.tree.get(ep);
    SY.pendingReset = false;
    sySave();
    return { ok: true };
  }
  // chamado depois que o usuário apaga os preços guardados neste computador
  function syOnCleared() {
    if (!SY.on) return;
    PDB.sd.clear();
    SY.pendingReset = true;
    SR.force = true;
    sySave();
    syTick();
  }

  /* ----- baixar (e juntar) o que os outros computadores enviaram ----- */
  async function syPull() {
    const t = await syTree();
    if (t.err) return t;
    SY.lastPull = Date.now();
    if (t.same) return { ok: true, same: true };
    SR.dirtyPull = true; // só volta a aceitar "nada mudou" (304) depois de processar tudo
    const tree = SR.tree;
    const isNew = (p) => SY.known[p] !== tree.get(p);
    const pre = SY_ROOT + '/';
    let budget = SY_FILES_PER_CYCLE;
    let skipped = false;
    SR.backlog = false;

    // 1) alguém mandou apagar os preços?
    const epp = pre + 'epoch.json';
    if (tree.has(epp) && isNew(epp)) {
      const b = await syBlob(tree.get(epp));
      if (b.err && !b.bad) return b;
      if (b.obj && Number.isInteger(b.obj.epoch) && b.obj.epoch > SY.epoch) await syAdopt(b.obj.epoch);
      SY.known[epp] = tree.get(epp);
    }

    const mine = (p) => p.includes('/' + SY.dev + '/') || p.endsWith('/' + SY.dev + '.json');
    const groups = { dev: [], set: [], hist: [], price: [] };
    [...tree.keys()].sort().forEach((p) => {
      if (mine(p)) return;
      if (p.startsWith(pre + 'devices/')) groups.dev.push(p);
      else if (p.startsWith(pre + 'settings/')) groups.set.push(p);
      else if (p.startsWith(pre + 'hist/')) groups.hist.push(p);
      else if (p.startsWith(pre + `prices/e${SY.epoch}/`)) groups.price.push(p);
    });

    const handlers = {
      dev: async (obj) => {
        if (obj && typeof obj === 'object' && syStr(obj.id, 12)) {
          SR.devices[obj.id] = { id: obj.id, name: String(obj.name || '').slice(0, 40), seen: syNum(obj.seen) ? obj.seen : 0, autoFwd: !!obj.autoFwd, ver: String(obj.ver || '').slice(0, 10) };
        }
        return 0;
      },
      set: async (obj) => syMergeSettings(obj),
      hist: async (obj) => syMergeHist(obj),
      price: async (obj) => syMergePrices(obj),
    };
    for (const g of ['dev', 'set', 'hist', 'price']) {
      for (const p of groups[g]) {
        if (!isNew(p)) continue;
        if (budget <= 0) { SR.backlog = true; break; }
        budget--;
        const b = await syBlob(tree.get(p));
        if (b.err && !b.bad) return b;
        let n = 0;
        if (b.obj) {
          n = await handlers[g](b.obj, p);
          if (n === null) { skipped = true; continue; } // ainda não dá para usar este arquivo: volta a olhar na próxima rodada
        }
        SY.known[p] = tree.get(p);
        SY.stats.got++; SY.stats.merged += n || 0;
      }
      if (SR.backlog) break;
    }

    // some da lista quem foi apagado do repositório
    Object.keys(SY.known).forEach((p) => { if (!tree.has(p)) delete SY.known[p]; });
    Object.keys(SR.devices).forEach((id) => { if (!tree.has(pre + 'devices/' + id + '.json')) delete SR.devices[id]; });

    // primeira conexão: o que o repositório já tem vale; o que ele não tem é publicado com a hora de agora
    if (SY.first && !SR.backlog && !skipped) {
      let st = false;
      SY_KEYS.forEach((k) => { if (!SY.ts[k] && !SR.remoteKeys.has(k)) { SY.maxT = Math.max(Date.now(), (SY.maxT || 0) + 1); SY.ts[k] = SY.maxT; st = true; } });
      if (st) SY.setDirty = true;
      SY.first = false;
      // outro computador já encaminha sozinho? Então este começa com o envio automático desligado (senão a mesma mensagem iria duas vezes)
      const fwdOthers = Object.values(SR.devices).filter((d) => d.id !== SY.dev && d.autoFwd && d.seen && Date.now() - d.seen < 12 * 3600000);
      if (fwdOthers.length && settings.autoFwdOn) {
        const af = ctrl.querySelector('#tgx-autofwd');
        if (af) { af.checked = false; af.dispatchEvent(new Event('change')); } else { settings.autoFwdOn = false; saveSettings(); }
        SR.msg = `Desliguei o envio automático neste computador porque "${fwdOthers[0].name || fwdOthers[0].id}" já está encaminhando. Ligue de novo só se quiser trocar.`;
      }
    }
    if (!SR.backlog && !skipped) SR.dirtyPull = false;
    return { ok: true };
  }

  /* ----- enviar o que este computador tem de novo ----- */
  const syChunkPath = (seq) => `${SY_ROOT}/prices/e${SY.epoch}/${SY.dev}/${String(seq).padStart(6, '0')}.json`;
  const syKey = (e) => (e.ids.length ? 'i:' + e.ids[0] : 'w:' + e.words.slice(0, 6).join(' '));
  const syRec = (e) => ({ i: e.ids.slice(), w: e.words.slice(), h: e.h.slice(), m: e.min, a: e.minAt, l: e.last, k: e.cnt });

  // depois de fechar e abrir o Telegram: continua na última parte enviada (se ainda couber) em vez de começar outra
  async function syLoadOpen() {
    if (SR.open) return;
    const base = `${SY_ROOT}/prices/e${SY.epoch}/${SY.dev}/`;
    let top = -1;
    if (SR.tree) SR.tree.forEach((sha, p) => { if (p.startsWith(base)) { const n = parseInt(p.slice(base.length), 10); if (n > top) top = n; } });
    const o = { seq: Math.max(top + 1, SY.seq), map: new Map(), pend: new Map() };
    if (top >= 0 && top + 1 >= SY.seq) {
      const b = await syBlob(SR.tree.get(base + String(top).padStart(6, '0') + '.json'));
      if (b.obj && Array.isArray(b.obj.recs) && b.obj.recs.length < SY_CHUNK_MAX) {
        const rs = [];
        b.obj.recs.forEach((r) => { const c = syCleanRec(r); if (c) rs.push(c); });
        if (rs.length === b.obj.recs.length) {
          o.seq = top;
          rs.forEach((c) => o.map.set(c.i.length ? 'i:' + c.i[0] : 'w:' + c.w.slice(0, 6).join(' '), c));
        }
      }
    }
    SR.open = o;
    SY.seq = o.seq;
  }

  async function syFlush() {
    const o = SR.open;
    if (!o || !o.pend.size) return { ok: true };
    const r = await syPut(syChunkPath(o.seq), { v: 1, id: SY.dev, epoch: SY.epoch, seq: o.seq, at: Date.now(), recs: [...o.map.values()] }, `precos ${SY.name} #${o.seq}`);
    if (!r.ok) return r;
    o.pend.forEach((ver, n) => {
      const e = PDB.items.get(n);
      if (e && e.sd === ver) { delete e.sd; PDB.sd.delete(n); PDB.dirty.add(n); }
    });
    o.pend.clear();
    pdbFlushSoon();
    SY.stats.files++;
    return { ok: true };
  }

  async function syPushPrices() {
    if (!PDB.ready) return { ok: true, skip: true };
    const dirty = [];
    PDB.sd.forEach((n) => { const e = PDB.items.get(n); if (e && e.sd) dirty.push(e); else PDB.sd.delete(n); });
    if (!dirty.length) return { ok: true, n: 0 };
    dirty.sort((a, b) => a.n - b.n);
    await syLoadOpen();
    let sent = 0;
    for (const e of dirty) {
      const key = syKey(e);
      if (SR.open.map.size >= SY_CHUNK_MAX && !SR.open.map.has(key)) {
        const r = await syFlush();
        if (!r.ok) return r;
        SR.open = { seq: SR.open.seq + 1, map: new Map(), pend: new Map() };
        SY.seq = SR.open.seq;
        SR.prog = `Enviando preços: ${sent} de ${dirty.length} produtos…`;
        syPaint();
      }
      SR.open.map.set(key, syRec(e));
      SR.open.pend.set(e.n, e.sd);
      sent++;
    }
    const r = await syFlush();
    if (!r.ok) return r;
    SY.stats.sent += sent;
    return { ok: true, n: sent };
  }

  async function syPushSettings() {
    const keys = {};
    SY_KEYS.forEach((k) => { if (SY.ts[k] > 0 && settings[k] !== undefined) keys[k] = { v: settings[k], t: SY.ts[k] }; });
    const r = await syPut(`${SY_ROOT}/settings/${SY.dev}.json`, { v: 1, id: SY.dev, at: Date.now(), keys }, 'configuracoes ' + SY.name);
    if (r.ok) { SY.setDirty = false; SR.lastSet = Date.now(); }
    return r;
  }
  async function syPushHist() {
    const { o, n } = syHistDone();
    if (!n || !histState.me) return { ok: true, skip: true };
    const r = await syPut(`${SY_ROOT}/hist/${SY.dev}.json`, { v: 1, id: SY.dev, epoch: SY.epoch, me: histState.me, at: Date.now(), chats: o }, 'historico ' + SY.name);
    if (r.ok) { SY.histN = n; SY.lastHist = Date.now(); }
    return r;
  }
  const syBeatSig = () => `${SY.name}|${settings.autoFwdOn ? 1 : 0}|${SY.epoch}`;
  async function syPushBeat() {
    const r = await syPut(`${SY_ROOT}/devices/${SY.dev}.json`,
      { v: 1, id: SY.dev, name: SY.name, ver: SY_VER, seen: Date.now(), epoch: SY.epoch, autoFwd: !!settings.autoFwdOn, plat: String(navigator.platform || '').slice(0, 30) },
      'computador ' + SY.name);
    if (r.ok) { SY.lastBeat = Date.now(); SY.beatSig = syBeatSig(); }
    return r;
  }

  // a carga inicial: tudo o que já existe neste computador vai para o repositório (uma vez)
  function syBaseline() {
    PDB.items.forEach((e) => { if (!e.sd) e.sd = 1; PDB.sd.add(e.n); PDB.dirty.add(e.n); });
    SY.baseline = SY.epoch;
    PDB.track = true;
    pdbFlushSoon();
  }

  async function syCycle() {
    if (!SR.checked) { const c = await syRepoCheck(); if (c.err) return c; }
    SR.prog = '';
    let now = Date.now();
    const pushPricesDue = PDB.sd.size > 0 && (SR.force || !SY.lastPush || now - SY.lastPush >= SY_PUSH_EVERY);
    const pullDue = SR.force || SR.backlog || SY.pendingReset || !SY.lastPull || now - SY.lastPull >= SY_PULL_EVERY;
    if (pullDue || pushPricesDue || SY.setDirty) {
      const p = await syPull();
      if (p.err) return p;
    }
    if (SY.pendingReset) { const r = await syDoReset(); if (r.err) return r; syBaseline(); SY.lastPush = 0; }
    now = Date.now();
    if (SY.setDirty && (SR.force || now - SR.lastSet >= 6000)) { const r = await syPushSettings(); if (r.err) return r; }
    if (SR.force || !SY.lastBeat || now - SY.lastBeat >= SY_BEAT_EVERY || SY.beatSig !== syBeatSig()) { const r = await syPushBeat(); if (r.err) return r; }
    const hist = syHistDone();
    if (hist.n > SY.histN && histState.me && (SR.force || now - SY.lastHist >= SY_HIST_EVERY)) { const r = await syPushHist(); if (r.err) return r; }
    if (PDB.sd.size > 0 && (SR.force || !SY.lastPush || Date.now() - SY.lastPush >= SY_PUSH_EVERY)) {
      const r = await syPushPrices();
      if (r.err) return r;
      SY.lastPush = Date.now();
    }
    return { ok: true };
  }

  async function syTick() {
    if (!SY.on || SR.busy || !SR.token || !SY.repo || !PDB.ready) return;
    const now = Date.now();
    if (now < SR.retryAt && !SR.force) return;
    const due = SR.force || SR.backlog || SY.pendingReset || !SY.lastPull || now - SY.lastPull >= SY_PULL_EVERY ||
      (SY.setDirty && now - SR.lastSet >= 6000) ||
      (PDB.sd.size > 0 && (!SY.lastPush || now - SY.lastPush >= SY_PUSH_EVERY)) ||
      (syHistDone().n > SY.histN && histState.me && now - SY.lastHist >= SY_HIST_EVERY) ||
      (now - SY.lastBeat >= SY_BEAT_EVERY || SY.beatSig !== syBeatSig());
    if (!due) return;
    SR.busy = true;
    syPaint();
    try {
      const r = await syCycle();
      if (r && r.err) {
        SY.err = r.err; SR.fails++;
        SR.retryAt = Math.max(SR.retryAt, Date.now() + Math.min(15 * 60000, SY_BACKOFF * 2 ** Math.min(SR.fails, 6)));
      } else {
        SY.err = ''; SR.fails = 0; SR.retryAt = 0; SY.okAt = Date.now();
      }
    } catch (e) {
      errlog('sincronização', e);
      SY.err = 'erro inesperado: ' + ((e && e.message) || e);
      SR.fails++;
      SR.retryAt = Date.now() + Math.min(15 * 60000, SY_BACKOFF * 2 ** Math.min(SR.fails, 6));
    } finally {
      SR.force = false; SR.busy = false; SR.prog = '';
      sySave();
      syPaint();
    }
  }

  /* ----- painel ----- */
  const syOnBox = ctrl.querySelector('#tgx-sync-on');
  const syRepoIn = ctrl.querySelector('#tgx-sync-repo');
  const syTokenIn = ctrl.querySelector('#tgx-sync-token');
  const syNameIn = ctrl.querySelector('#tgx-sync-name');
  const syStatusEl = ctrl.querySelector('#tgx-sync-status');
  const syAgo = (t) => {
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (s < 90) return 'agora há pouco';
    if (s < 5400) return `há ${Math.round(s / 60)} min`;
    if (s < 129600) return `há ${Math.round(s / 3600)} h`;
    return `há ${Math.round(s / 86400)} dias`;
  };
  function syPaint() {
    try {
      const L = [];
      if (!SY.on) L.push('Desligado.');
      else if (!SY.repo || !SR.token) L.push('Preencha o repositório e o token.');
      else if (SR.busy) L.push('⏳ Sincronizando…' + (SR.prog ? ' ' + SR.prog : ''));
      else if (SY.err) L.push('⚠️ ' + SY.err + (SR.fails > 1 ? ` (tentativa ${SR.fails})` : ''));
      else if (SY.okAt) L.push('✓ Sincronizado ' + syAgo(SY.okAt));
      else L.push('Aguardando a primeira sincronização…');
      if (SR.msg) L.push(SR.msg);
      if (SY.on) {
        const pend = PDB.sd.size;
        L.push(`${pend ? pend + ' produto(s) esperando para enviar · ' : ''}${SY.stats.got} arquivo(s) recebido(s) · ${SY.stats.sent} produto(s) enviado(s)`);
        const others = Object.values(SR.devices).filter((d) => d.id !== SY.dev);
        if (others.length) L.push('Outros computadores: ' + others.map((d) => `${d.name || d.id} (${d.seen ? syAgo(d.seen) : '?'})`).join(', '));
        const dupe = others.filter((d) => d.autoFwd && d.seen && Date.now() - d.seen < 12 * 3600000);
        if (settings.autoFwdOn && dupe.length) L.push(`⚠️ ${dupe.map((d) => d.name || d.id).join(', ')} também está com o envio automático ligado. Se os dois ficarem abertos juntos, a mesma mensagem será encaminhada duas vezes.`);
        if (SR.warn) L.push('⚠️ ' + SR.warn);
        if (SR.tokenWhere === 'ls') L.push('⚠️ O seu gerenciador de scripts não tem armazenamento protegido: o token ficou guardado no navegador.');
      }
      syStatusEl.textContent = L.join('\n');
    } catch (e) { /* ignora */ }
  }

  function syCleanRepo(v) {
    let t = String(v || '').trim().replace(/^https?:\/\/(www\.)?github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
    t = t.split('/').slice(0, 2).join('/');
    return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(t) ? t : '';
  }

  syOnBox.checked = !!SY.on;
  syRepoIn.value = SY.repo || '';
  syNameIn.value = SY.name || '';
  syTokenIn.placeholder = SR.token ? 'Token salvo ✓ (cole outro para trocar)' : 'Token de acesso (fica só neste computador)';
  [syRepoIn, syTokenIn, syNameIn].forEach((inp) => ['keydown', 'keyup', 'keypress'].forEach((t) => inp.addEventListener(t, (e) => e.stopPropagation())));

  syRepoIn.addEventListener('change', () => {
    const r = syCleanRepo(syRepoIn.value);
    SR.msg = '';
    if (!r) { SR.msg = '⚠️ Escreva o repositório assim: usuario/nome-do-repositorio'; syPaint(); return; }
    syRepoIn.value = r;
    if (r !== SY.repo) { // outro repositório: começa do zero com ele
      SY.repo = r; SY.known = {}; SY.own = {}; SY.seq = 0; SY.epoch = 0; SY.first = true; SY.baseline = -1; SY.lastPull = 0; SY.lastPush = 0;
      SY.lastHist = 0; SY.lastBeat = 0; SY.histN = 0; SY.pendingReset = false; PDB.track = false;
      SR.checked = false; SR.tree = null; SR.etag = ''; SR.open = null; SR.devices = {}; SR.remoteKeys = new Set();
    }
    sySave(); syPaint();
  });
  syTokenIn.addEventListener('change', () => {
    const v = syTokenIn.value.trim();
    if (!v) return;
    syTokenSet(v);
    SR.token = v;
    syTokenIn.value = '';
    syTokenIn.placeholder = 'Token salvo ✓ (cole outro para trocar)';
    SR.checked = false; SR.retryAt = 0; SY.err = '';
    syPaint();
  });
  syNameIn.addEventListener('change', () => {
    SY.name = syNameIn.value.trim().slice(0, 40) || ('Computador ' + SY.dev.slice(1, 4));
    syNameIn.value = SY.name;
    sySave();
  });
  syOnBox.addEventListener('change', (e) => {
    SR.msg = '';
    if (e.target.checked) {
      const r = syCleanRepo(syRepoIn.value);
      if (!r || !SR.token) {
        e.target.checked = false;
        SR.msg = '⚠️ Preencha o repositório (usuario/nome) e cole o token antes de ligar.';
        syPaint();
        return;
      }
      SY.repo = r;
      SY.on = true;
      syInitSnap();
      if (SY.baseline !== SY.epoch) syBaseline();
      SR.force = true; SR.checked = false; SR.retryAt = 0; SY.err = '';
      sySave(); syPaint(); syTick();
    } else {
      SY.on = false;
      sySave(); syPaint();
    }
  });
  ctrl.querySelector('#tgx-sync-now').addEventListener('click', () => {
    if (!SY.on) { SR.msg = 'Ligue a sincronização primeiro.'; syPaint(); return; }
    SR.msg = ''; SR.force = true; SR.retryAt = 0; syTick();
  });
  ctrl.querySelector('#tgx-sync-test').addEventListener('click', async () => {
    const r0 = syCleanRepo(syRepoIn.value);
    if (!r0) { SR.msg = '⚠️ Escreva o repositório assim: usuario/nome-do-repositorio'; syPaint(); return; }
    if (!SR.token) { SR.msg = '⚠️ Cole o token primeiro.'; syPaint(); return; }
    if (SR.busy) return;
    SR.busy = true;
    SY.repo = r0;
    SR.msg = '⏳ Testando…'; syPaint();
    try {
      SR.checked = false;
      const c = await syRepoCheck();
      if (c.err) { SR.msg = '⚠️ ' + c.err; return; }
      const w = await syPushBeat(); // grava o arquivo do computador: prova que o token pode escrever
      SR.msg = w.err ? '⚠️ Consegui ler o repositório, mas não gravar: ' + w.err : `✓ Conectado a ${c.name} (privado). Pode ligar a sincronização.`;
    } catch (e) { errlog('sync: testar', e); SR.msg = '⚠️ Erro: ' + ((e && e.message) || e); } finally { SR.busy = false; sySave(); syPaint(); }
  });

  onSettingsSaved = guard('sync-config', syNoteSettings);
  if (SY.on) syInitSnap(); // guarda como as configurações estão agora (sem contar como mudança)
  syPaint();
  setInterval(guard('sync-painel', () => { if (SY.on) syPaint(); }), 30000);

  /* ---------------------------------------------------------
   * ENVIO DAS NOVAS MENSAGENS PARA O GITHUB (alimenta a página web)
   * Usa o MESMO repositório privado e o MESMO token da sincronização (tela "Sincronizar com o GitHub").
   *   tgx-feed/<id do computador>/c<hora>.json   mensagens (em partes pequenas; só a parte aberta é reescrita)
   *   tgx-feed/img/<id>.jpg                      fotos reduzidas
   * Nunca vai para o repositório público: o repositório é conferido (se for público, não envia nada).
   * ------------------------------------------------------- */
  const FD_KEY = 'tgx_feed_v1';
  const FD_ROOT = 'tgx-feed';
  const FD_CHUNK_MAX = 60;        // mensagens por arquivo
  const FD_Q_MAX = 600;           // fila máxima (se ficar offline muito tempo, as mais antigas são descartadas)
  const FD_EVERY = 8000;          // no máximo uma gravação de mensagens a cada 8 s (o GitHub limita as gravações por hora)
  const FD_KEEP = 24 * 3600000;   // o que tem mais de 24 h é apagado do GitHub
  const FD_CLEAN_EVERY = 10 * 60000;
  const FD_PACK = 120;            // mensagens mais recentes no arquivo "pacote" (a página nova abre lendo só ele)
  const FD_PACK_EVERY = 30000;    // o pacote é regravado no máximo a cada 30 s, e só se chegou mensagem nova
  const FD_BATCH = 15;            // mensagens por rodada
  const FD_IMG_MAX = 1024;        // lado maior da foto, em pixels
  const FD_IMG_Q = 0.72;          // qualidade do JPEG
  const FD_ENT = new Set(['messageEntityBold', 'messageEntityItalic', 'messageEntityUnderline', 'messageEntityStrike',
    'messageEntityCode', 'messageEntityPre', 'messageEntityBlockquote', 'messageEntitySpoiler', 'messageEntityTextUrl',
    'messageEntityUrl', 'messageEntityEmail', 'messageEntityMention', 'messageEntityHashtag', 'messageEntityCashtag',
    'messageEntityBotCommand']);

  const FD = Object.assign({ on: false, photos: true, people: false, clean: true, lastClean: 0, deleted: 0, cleanErr: '', q: [], open: null, sent: 0, imgs: 0, dropped: 0, okAt: 0, err: '', lastW: 0, recent: [], packDirty: false, packAt: 0 },
    store.get(FD_KEY, {}) || {});
  if (!Array.isArray(FD.q)) FD.q = [];
  if (!Array.isArray(FD.recent)) FD.recent = [];
  if (!FD.open || typeof FD.open.name !== 'string' || !Array.isArray(FD.open.msgs)) FD.open = null;
  const FR = { fails: 0, retryAt: 0, force: false, msg: '' };
  const fdSave = () => store.set(FD_KEY, FD);

  const fdCut = (x, n) => String(x == null ? '' : x).slice(0, n);

  // a mensagem do jeito que ela chegou (texto com formatação e links, foto, avaliação do preço)
  function fdRec(m) {
    const r = { u: fdCut(m.uid, 60), t: Math.round(m.time) || Date.now(), c: fdCut(m.title, 120), x: fdCut(m.text, 4096) };
    if (m.sender) r.s = fdCut(m.sender, 80);
    const ents = [];
    (m.entities || []).forEach((e) => {
      if (!e || !FD_ENT.has(e._) || !(e.length > 0) || ents.length >= 300) return;
      const o = { _: e._.replace('messageEntity', ''), o: e.offset | 0, l: e.length | 0 };
      if (e.url) o.u = fdCut(e.url, 1000);
      ents.push(o);
    });
    if (ents.length) r.e = ents;
    const md = m.media;
    if (md) {
      const o = { k: fdCut(md.kind, 12) };
      if (md.label) o.l = fdCut(md.label, 200);
      if (md.kind === 'webpage') { o.site = fdCut(md.site, 100); o.title = fdCut(md.title, 300); o.desc = fdCut(md.desc, 600); o.url = fdCut(md.url, 1000); }
      r.m = o;
    }
    if (m.pv && m.pv.label) r.p = { c: ['good', 'ok', 'bad', 'new'].includes(m.pv.cls) ? m.pv.cls : 'new', l: fdCut(m.pv.label, 300) };
    try {
      const hits = m.alertKind === 'price' ? null : findHits(m.text, extraTexts(m));
      const words = hits ? hits.words : (m.alertWords && m.alertWords.length ? m.alertWords : null);
      if (words && words.length) r.h = words.slice(0, 10).map((w) => fdCut(w, 60));
      if (m.alertKind === 'price') r.hp = 1;
    } catch (e) { /* ignora */ }
    return r;
  }

  const fdWantsImg = (m) => !!(m.peerId && m.mid && m.media &&
    (m.media.kind === 'photo' || (m.media.kind === 'webpage' && m.media.hasPhoto) || ['video', 'sticker', 'file'].includes(m.media.kind)));

  // chamado por addMessages com as mensagens realmente novas
  function feedEnqueue(batch) {
    if (!FD.on) return;
    const have = new Set(FD.q.map((x) => x.rec.u));
    batch.forEach((m) => {
      try {
        if (!FD.people && m.peerId > 0) return; // conversa com pessoa: só se você marcou
        const rec = fdRec(m);
        if (have.has(rec.u)) return;
        have.add(rec.u);
        FD.q.push({ rec, peerId: m.peerId || 0, mid: m.mid || 0, fid: fdCut(m.media && m.media.fileId, 40), img: FD.photos && fdWantsImg(m) ? 1 : 0, tries: 0 });
      } catch (e) { errlog('envio: fila', e); }
    });
    if (FD.q.length > FD_Q_MAX) { FD.dropped += FD.q.length - FD_Q_MAX; FD.q.splice(0, FD.q.length - FD_Q_MAX); }
    fdSave();
    fdPaint();
  }

  /* ----- foto: baixa a maior versão e reduz ----- */
  function fdBlobB64(blob) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result).split(',')[1] || '');
      fr.onerror = () => reject(new Error('leitura da foto falhou'));
      fr.readAsDataURL(blob);
    });
  }
  async function fdShrink(blob) {
    let bmp = null;
    try { if (typeof createImageBitmap === 'function') bmp = await createImageBitmap(blob); } catch (e) { bmp = null; }
    if (!bmp) { // sem como reduzir: só envia se já for pequena
      if (blob.size > 700000) return null;
      return { b64: await fdBlobB64(blob), w: 0, h: 0 };
    }
    const sc = Math.min(1, FD_IMG_MAX / Math.max(bmp.width, bmp.height));
    if (sc === 1 && blob.type === 'image/jpeg' && blob.size <= 300000) {
      const raw = { b64: await fdBlobB64(blob), w: bmp.width, h: bmp.height };
      if (bmp.close) bmp.close();
      return raw;
    }
    const w = Math.max(1, Math.round(bmp.width * sc)), h = Math.max(1, Math.round(bmp.height * sc));
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    const cx = cv.getContext('2d');
    cx.fillStyle = '#fff'; cx.fillRect(0, 0, w, h);
    cx.drawImage(bmp, 0, 0, w, h);
    if (bmp.close) bmp.close();
    const out = await new Promise((resolve) => cv.toBlob(resolve, 'image/jpeg', FD_IMG_Q));
    if (!out) return null;
    return { b64: await fdBlobB64(out), w, h };
  }
  // devolve { none: true } se a mensagem não tem imagem; lança erro se deu problema (para tentar de novo)
  async function fdImage(it) {
    const mm = await waitApi(20000);
    let msg = await mm.appMessagesManager.getMessageByPeer(it.peerId, it.mid);
    if (!msg || !msg.media) { const fr = await mm.appMessagesManager.reloadMessage(it.peerId, it.mid); if (fr) msg = fr; }
    const media = msg && msg.media;
    if (!media) return { none: true };
    let obj = null, sizes = null;
    if (media._ === 'messageMediaPhoto' && media.photo) { obj = media.photo; sizes = obj.sizes; }
    else if (media._ === 'messageMediaDocument' && media.document) { obj = media.document; sizes = obj.thumbs; }
    else if (media._ === 'messageMediaWebPage' && media.webpage && media.webpage.photo) { obj = media.webpage.photo; sizes = obj.sizes; }
    const big = obj && biggest(sizes);
    if (!big) return { none: true };
    const url = await W.appDownloadManager.downloadMediaURL({ media: obj, thumb: big });
    const blob = await (await fetch(url)).blob();
    const sh = await fdShrink(blob);
    return sh || { none: true };
  }
  const fdImgPath = (it) => `${FD_ROOT}/img/${(it.fid || it.rec.u).replace(/[^A-Za-z0-9_-]/g, '_')}.jpg`;

  async function fdPutImg(path, b64) {
    let last = null;
    for (let a = 0; a < 2; a++) {
      const body = { message: 'foto', content: b64 };
      if (SR.branch && !SR.emptyRepo) body.branch = SR.branch;
      await syPace();
      last = await syCall('PUT', `/repos/${SY.repo}/contents/${syEnc(path)}`, body);
      if (last.status === 200 || last.status === 201) { SR.emptyRepo = false; return { ok: true }; }
      if (last.status === 422) {
        let msg = '';
        try { msg = String((JSON.parse(last.text) || {}).message || ''); } catch (e) { /* ignora */ }
        if (/sha/i.test(msg)) return { ok: true, had: true }; // a foto já está no repositório
      }
      if (last.status === 409) { await bgSleep(1000 + Math.random() * 1500); continue; }
      break;
    }
    return { err: syExplain(last) };
  }

  // grava as mensagens prontas na parte aberta (e abre outra quando enche)
  async function fdWrite(done) {
    let rest = done.slice();
    while (rest.length) {
      if (!FD.open || FD.open.msgs.length >= FD_CHUNK_MAX) FD.open = { name: `${FD_ROOT}/${SY.dev}/c${Date.now().toString(36)}.json`, msgs: [] };
      const part = rest.slice(0, FD_CHUNK_MAX - FD.open.msgs.length);
      const next = FD.open.msgs.concat(part);
      const r = await syPut(FD.open.name, { v: 1, dev: SY.dev, name: SY.name, msgs: next }, 'mensagens ' + SY.name);
      if (!r.ok) return r;
      FD.open.msgs = next;
      rest = rest.slice(part.length);
      const ids = new Set(part.map((x) => x.u));
      FD.q = FD.q.filter((x) => !ids.has(x.rec.u));
      FD.sent += part.length;
      if (next.length >= FD_CHUNK_MAX) { delete SY.own[FD.open.name]; if (SR.tree) SR.tree.delete(FD.open.name); }
      fdSave();
    }
    return { ok: true };
  }

  // "pacote": as últimas mensagens num arquivo só (tgx-feed/pacote.json) para a página abrir rápido num aparelho novo
  async function fdPack() {
    const now = Date.now();
    FD.recent = FD.recent.filter((x) => x && x.t > now - FD_KEEP).slice(-FD_PACK);
    if (!FD.recent.length) { FD.packDirty = false; return { ok: true }; }
    const r = await syPut(`${FD_ROOT}/pacote.json`, { v: 1, t: now, msgs: FD.recent }, 'pacote');
    if (r && r.ok) { FD.packDirty = false; FD.packAt = now; }
    else FD.packAt = now - FD_PACK_EVERY + 60000; // erro: tenta de novo em ~1 min
    return r;
  }
  const fdPackDue = () => FD.packDirty && Date.now() - FD.packAt >= FD_PACK_EVERY;

  async function fdCycle() {
    if (!SR.checked) { const c = await syRepoCheck(); if (c.err) return c; }
    const done = [];
    let again = false;
    for (const it of FD.q.slice(0, FD_BATCH)) {
      if (it.img && FD.photos) {
        let im = null, failed = false;
        try { im = await withTimeout(fdImage(it), 40000); } catch (e) { failed = true; log('envio: foto falhou', e); }
        if (failed) {
          it.tries = (it.tries || 0) + 1;
          if (it.tries < 3) { again = true; break; } // tenta de novo na próxima rodada, sem pular a ordem
        } else if (im && im.b64) {
          const path = fdImgPath(it);
          const r = await fdPutImg(path, im.b64);
          if (r.err) return r;
          it.rec.i = path;
          if (im.w) { it.rec.iw = im.w; it.rec.ih = im.h; }
          FD.imgs++;
        }
      }
      done.push(it.rec);
    }
    if (done.length) {
      const r = await fdWrite(done);
      if (!r.ok) return r;
      FR.lastBatch = done.length;
      FD.recent = FD.recent.concat(done).slice(-FD_PACK); FD.packDirty = true;
    }
    if (fdPackDue()) { try { const pr = await fdPack(); if (pr && pr.err) log('envio: pacote falhou', pr.err); } catch (e) { log('envio: pacote', e); } }
    FD.lastW = Date.now();
    if (again) FR.retryAt = Date.now() + 20000;
    return { ok: true };
  }

  /* ----- limpeza: apaga do GitHub (só a pasta tgx-feed, nunca a sincronização) o que tem mais de 24 h ----- */
  async function fdLs(path) {
    const r = await syCall('GET', `/repos/${SY.repo}/contents/${syEnc(path)}` + (SR.branch ? '?ref=' + encodeURIComponent(SR.branch) : ''));
    if (r.status === 404) return [];
    if (r.status !== 200) return { err: syExplain(r) };
    try { const j = JSON.parse(r.text); return Array.isArray(j) ? j : []; } catch (e) { return { err: 'resposta inesperada do GitHub' }; }
  }
  async function fdDel(path, sha) {
    let last = null;
    for (let a = 0; a < 2; a++) {
      const body = { message: 'limpeza (mais de 24 h)', sha };
      if (SR.branch) body.branch = SR.branch;
      await syPace();
      last = await syCall('DELETE', `/repos/${SY.repo}/contents/${syEnc(path)}`, body);
      if (last.status === 200 || last.status === 404) return { ok: true };
      if (last.status === 409 || last.status === 422) {
        await bgSleep(1000);
        const r = await syCall('GET', `/repos/${SY.repo}/contents/${syEnc(path)}` + (SR.branch ? '?ref=' + encodeURIComponent(SR.branch) : ''));
        if (r.status === 404) return { ok: true };
        try { sha = (JSON.parse(r.text) || {}).sha || sha; } catch (e) { /* ignora */ }
        continue;
      }
      break;
    }
    return { err: syExplain(last) };
  }
  async function fdClean() {
    if (!SR.checked) { const c = await syRepoCheck(); if (c.err) return c; }
    const cutoff = Date.now() - FD_KEEP;
    const top = await fdLs(FD_ROOT);
    if (top.err) return top;
    const imgDel = new Set();
    for (const d of top) {
      if (d.type !== 'dir' || d.name === 'img' || !/^[A-Za-z0-9_-]+$/.test(d.name)) continue;
      const files = await fdLs(`${FD_ROOT}/${d.name}`);
      if (files.err) return files;
      for (const f of files) {
        if (f.type !== 'file' || !/^c[a-z0-9]+\.json$/.test(f.name)) continue;
        if (!(parseInt(f.name.slice(1), 36) < cutoff)) continue; // parte criada há menos de 24 h: não tem nada velho
        const b = await syBlob(f.sha);
        if (!b.obj || !Array.isArray(b.obj.msgs)) continue;
        const old = b.obj.msgs.filter((m) => m && m.t < cutoff);
        if (!old.length) continue;
        const keep = b.obj.msgs.filter((m) => !(m && m.t < cutoff));
        if (!keep.length) {
          const r = await fdDel(f.path, f.sha);
          if (r.err) return r;
          old.forEach((m) => { if (m.i) imgDel.add(m.i); });
          delete SY.own[f.path];
          if (FD.open && FD.open.name === f.path) FD.open = null;
          FD.deleted += old.length;
        } else if (d.name === SY.dev) { // parte deste computador com mensagens velhas e novas: regrava só com as novas
          SY.own[f.path] = f.sha;
          const r = await syPut(f.path, Object.assign({}, b.obj, { msgs: keep }), 'limpeza (mais de 24 h)');
          if (!r.ok) return r;
          old.forEach((m) => { if (m.i) imgDel.add(m.i); });
          if (FD.open && FD.open.name === f.path) FD.open.msgs = keep;
          FD.deleted += old.length;
        }
      }
    }
    if (imgDel.size) {
      const imgs = await fdLs(`${FD_ROOT}/img`);
      if (imgs.err) return imgs;
      const shaOf = new Map(imgs.map((x) => [`${FD_ROOT}/img/${x.name}`, x.sha]));
      for (const p of imgDel) {
        if (!/^tgx-feed\/img\/[A-Za-z0-9_-]+\.jpg$/.test(p) || !shaOf.has(p)) continue;
        const r = await fdDel(p, shaOf.get(p));
        if (r.err) return r;
      }
    }
    FD.lastClean = Date.now();
    return { ok: true };
  }

  async function fdTick() {
    try { await fdWords(); } catch (e) { errlog('palavras', e); }
    if (FD.on && FD.clean && !SR.busy && SR.token && SY.repo && Date.now() - FD.lastClean >= FD_CLEAN_EVERY && Date.now() >= FR.retryAt) {
      SR.busy = true;
      try {
        const r = await fdClean();
        FD.cleanErr = r && r.err ? r.err : '';
        if (r && r.err) FD.lastClean = Date.now() - FD_CLEAN_EVERY + 120000; // tenta de novo em 2 min
      } catch (e) { errlog('envio: limpeza', e); FD.cleanErr = 'erro inesperado: ' + ((e && e.message) || e); FD.lastClean = Date.now() - FD_CLEAN_EVERY + 120000; }
      finally { SR.busy = false; sySave(); fdSave(); fdPaint(); }
    }
    if (FD.on && !SR.busy && SR.token && SY.repo && !FD.q.length && fdPackDue() && Date.now() >= FR.retryAt) {
      SR.busy = true;
      try { const pr = await fdPack(); if (pr && pr.err) log('envio: pacote falhou', pr.err); } catch (e) { log('envio: pacote', e); }
      finally { SR.busy = false; sySave(); fdSave(); }
      return;
    }
    if (!FD.on || SR.busy || !SR.token || !SY.repo || !FD.q.length) return;
    const now = Date.now();
    if (now < FR.retryAt && !FR.force) return;
    if (!FR.force && FD.q.length < FD_BATCH && now - FD.lastW < FD_EVERY) return;
    SR.busy = true;
    fdPaint();
    try {
      const r = await fdCycle();
      if (r && r.err) {
        FD.err = r.err; FR.fails++;
        FR.retryAt = Math.max(SR.retryAt, Date.now() + Math.min(15 * 60000, SY_BACKOFF * 2 ** Math.min(FR.fails, 6)));
      } else { FD.err = ''; FR.fails = 0; FD.okAt = Date.now(); }
    } catch (e) {
      errlog('envio', e);
      FD.err = 'erro inesperado: ' + ((e && e.message) || e);
      FR.fails++;
      FR.retryAt = Date.now() + Math.min(15 * 60000, SY_BACKOFF * 2 ** Math.min(FR.fails, 6));
    } finally {
      FR.force = false; SR.busy = false;
      sySave(); fdSave(); fdPaint();
    }
  }

  /* ----- painel ----- */
  const fdOnBox = ctrl.querySelector('#tgx-feed-on');
  const fdPhotoBox = ctrl.querySelector('#tgx-feed-photos');
  const fdPeopleBox = ctrl.querySelector('#tgx-feed-people');
  const fdCleanBox = ctrl.querySelector('#tgx-feed-clean');
  const fdStatusEl = ctrl.querySelector('#tgx-feed-status');
  function fdPaint() {
    try {
      const L = [];
      if (!FD.on) L.push('Desligado.');
      else if (!SY.repo || !SR.token) L.push('Preencha o repositório e o token na seção acima.');
      else if (SR.busy && FD.q.length) L.push('⏳ Enviando…');
      else if (FD.err) L.push('⚠️ ' + FD.err + (FR.fails > 1 ? ` (tentativa ${FR.fails})` : ''));
      else if (FD.okAt) L.push('✓ Enviado ' + syAgo(FD.okAt));
      else L.push('Aguardando a primeira mensagem nova…');
      if (FR.msg) L.push(FR.msg);
      if (FD.on && FD.clean && FD.cleanErr) L.push('⚠️ Limpeza: ' + FD.cleanErr);
      if (FD.on) L.push(`${FD.q.length} na fila · ${FD.sent} mensagem(ns) e ${FD.imgs} foto(s) enviadas` + (FD.dropped ? ` · ${FD.dropped} descartada(s) (fila cheia)` : '') + (FD.clean ? ` · ${FD.deleted} apagada(s) com mais de 24 h` : ''));
      fdStatusEl.textContent = L.join('\n');
    } catch (e) { /* ignora */ }
  }
  fdOnBox.checked = !!FD.on;
  fdPhotoBox.checked = FD.photos !== false;
  fdPeopleBox.checked = !!FD.people;
  fdCleanBox.checked = FD.clean !== false;
  fdOnBox.addEventListener('change', (e) => {
    FR.msg = '';
    if (e.target.checked) {
      if (!syCleanRepo(syRepoIn.value) || !SR.token) {
        e.target.checked = false;
        FR.msg = '⚠️ Preencha o repositório (usuario/nome) e o token na seção "Sincronizar com o GitHub" e clique em "Testar conexão".';
        fdPaint();
        return;
      }
      SY.repo = syCleanRepo(syRepoIn.value);
      FD.on = true; FR.retryAt = 0; FD.err = '';
    } else FD.on = false;
    sySave(); fdSave(); fdPaint();
  });
  fdPhotoBox.addEventListener('change', (e) => { FD.photos = !!e.target.checked; fdSave(); });
  fdCleanBox.addEventListener('change', (e) => { FD.clean = !!e.target.checked; FD.lastClean = 0; fdSave(); });
  fdPeopleBox.addEventListener('change', (e) => { FD.people = !!e.target.checked; fdSave(); });
  ctrl.querySelector('#tgx-feed-now').addEventListener('click', () => {
    if (!FD.on) { FR.msg = 'Ligue o envio primeiro.'; fdPaint(); return; }
    FR.msg = ''; FR.force = true; FR.retryAt = 0; fdTick();
  });
  fdPaint();

  /* ---------------------------------------------------------
   * BACKUP DAS CONFIGURAÇÕES NO GITHUB (botões "Salvar" e "Baixar")
   * Para instalar o script num computador novo sem configurar tudo de novo.
   * Vai para o repositório PRIVADO (tgx-backup/config.json), inclusive o endereço e a chave da API do estoque.
   * NUNCA vai o token do GitHub (ele é a chave que abre o repositório: digite uma vez em cada computador).
   * O envio automático (encaminhar) também não vai, para dois computadores não encaminharem a mesma mensagem.
   * ------------------------------------------------------- */
  const BK_PATH = 'tgx-backup/config.json';
  const BK_CLEAN = {
    keywords: SY_CLEAN.keywords,
    alertsOn: syBool, wholeWord: syBool, dedupeOn: syBool, priceOn: syBool, minAlertOn: syBool,
    fwdOnlyGroups: syBool, fwdDropAuthor: syBool, histPeople: syBool, histOn: syBool,
    sound: syBool, stockOn: syBool, autoFwdWords: syBool, autoFwdPrice: syBool,
    dedupeMinutes: syInt(1, 120), histDays: syInt(0, 3650), speedPps: syInt(5, 400),
    quickForwardName: SY_CLEAN.quickForwardName,
    stockUrl: (v) => {
      if (v === '') return '';
      if (typeof v !== 'string' || v.length > 400) return undefined;
      let u = null;
      try { u = new URL(v); } catch (e) { return undefined; }
      return u.protocol === 'https:' && /(^|\.)(pessoal\.riasso\.com\.br|supabase\.co|lovable\.app|lovableproject\.com)$/.test(u.hostname) ? v : undefined;
    },
    stockKey: (v) => (typeof v === 'string' && v.length <= 800 && !/\s/.test(v) ? v : undefined),
  };
  const bkStatus = ctrl.querySelector('#tgx-bk-status');
  const bkSaveBtn = ctrl.querySelector('#tgx-bk-save');
  const bkLoadBtn = ctrl.querySelector('#tgx-bk-load');
  const bkSay = (t) => { bkStatus.textContent = t; };
  const bkApi = (p) => `/repos/${SY.repo}/contents/${p}` + (SR.branch ? '?ref=' + encodeURIComponent(SR.branch) : '');

  async function bkReady() {
    const repo = syCleanRepo(syRepoIn.value);
    if (!repo || !SR.token) return 'Preencha o repositório (usuario/nome) e o token na seção "Sincronizar com o GitHub" acima.';
    if (repo !== SY.repo) { SY.repo = repo; SR.checked = false; sySave(); }
    if (!SR.checked) { const c = await syRepoCheck(); if (c.err) return c.err; }
    return '';
  }
  async function bkSave() {
    if (SR.busy) { bkSay('Aguarde: o GitHub está ocupado com outro envio. Tente de novo em alguns segundos.'); return; }
    SR.busy = true; bkSaveBtn.disabled = bkLoadBtn.disabled = true; bkSay('Salvando…');
    try {
      const bad = await bkReady();
      if (bad) { bkSay('⚠️ ' + bad); return; }
      const out = {};
      Object.keys(BK_CLEAN).forEach((k) => { if (settings[k] !== undefined && BK_CLEAN[k](settings[k]) !== undefined) out[k] = settings[k]; });
      const g = await syCall('GET', bkApi(BK_PATH));
      if (g.status === 200) { try { SY.own[BK_PATH] = (JSON.parse(g.text) || {}).sha || ''; } catch (e) { /* ignora */ } }
      const r = await syPut(BK_PATH, { v: 1, savedAt: Date.now(), from: SY.name || '', settings: out }, 'backup das configurações');
      if (!r.ok) { bkSay('⚠️ ' + (r.err || 'não consegui salvar')); return; }
      bkSay(`✓ ${Object.keys(out).length} configurações salvas no GitHub (${new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}).`);
    } catch (e) { errlog('backup: salvar', e); bkSay('⚠️ erro inesperado: ' + ((e && e.message) || e)); }
    finally { SR.busy = false; bkSaveBtn.disabled = bkLoadBtn.disabled = false; sySave(); }
  }
  async function bkLoad() {
    if (SR.busy) { bkSay('Aguarde: o GitHub está ocupado com outro envio. Tente de novo em alguns segundos.'); return; }
    SR.busy = true; bkSaveBtn.disabled = bkLoadBtn.disabled = true; bkSay('Baixando…');
    try {
      const bad = await bkReady();
      if (bad) { bkSay('⚠️ ' + bad); return; }
      const r = await syCall('GET', bkApi(BK_PATH));
      if (r.status === 404) { bkSay('Ainda não há configurações salvas neste repositório. Clique em "Salvar" no outro computador primeiro.'); return; }
      if (r.status !== 200) { bkSay('⚠️ ' + syExplain(r)); return; }
      let obj = null;
      try { const j = JSON.parse(r.text); obj = JSON.parse(syUnB64(j.content)); } catch (e) { bkSay('⚠️ o arquivo de configurações está ilegível'); return; }
      const src = obj && typeof obj === 'object' && obj.settings && typeof obj.settings === 'object' ? obj.settings : null;
      if (!src) { bkSay('⚠️ o arquivo de configurações está vazio ou inválido'); return; }
      const changed = [];
      Object.keys(BK_CLEAN).forEach((k) => {
        if (!(k in src)) return;
        const v = BK_CLEAN[k](src[k]);
        if (v === undefined) return;
        settings[k] = v; changed.push(k);
      });
      saveSettings();
      try {
        syApplyUi(changed);
        soundBox.checked = !!settings.sound;
        speedBox.value = settings.speedPps; speedVal.textContent = settings.speedPps + ' px/s';
        stockOnBox.checked = !!settings.stockOn; stockUrlIn.value = settings.stockUrl || ''; stockKeyIn.value = settings.stockKey || '';
        stockErr = ''; syncStock(); paintStock();
      } catch (e) { errlog('backup: atualizar painel', e); }
      bkSay(`✓ ${changed.length} configurações baixadas` + (obj.from ? ` (salvas por "${String(obj.from).slice(0, 40)}")` : '') + '. Se algo não mudou na tela, recarregue o Telegram (F5).');
    } catch (e) { errlog('backup: baixar', e); bkSay('⚠️ erro inesperado: ' + ((e && e.message) || e)); }
    finally { SR.busy = false; bkSaveBtn.disabled = bkLoadBtn.disabled = false; sySave(); }
  }
  bkSaveBtn.addEventListener('click', bkSave);
  bkLoadBtn.addEventListener('click', bkLoad);

  /* ---------------------------------------------------------
   * PALAVRAS DE ALERTA: sincronização automática com a página web
   * Arquivo no repositório privado: tgx-feed/words.json  { t, by, whole, words }
   * Quem mudou por último vale. Na primeira conexão, junta as palavras daqui com as de lá (ninguém perde palavra).
   * ------------------------------------------------------- */
  const FW_PATH = 'tgx-feed/words.json';
  const FW_EVERY = 15000;
  let fwAt = 0, fwEtag = '', fwBusy = false;
  const fwSnap = () => JSON.stringify(Array.isArray(settings.keywords) ? settings.keywords : []);
  const fwRef = () => (SR.branch ? '?ref=' + encodeURIComponent(SR.branch) : '');
  async function fdWords() {
    if (!FD.on || fwBusy || SR.busy || !SR.token || !SY.repo) return;
    const first = FD.kwSnap === undefined;
    const changed = first ? (settings.keywords || []).length > 0 : fwSnap() !== FD.kwSnap;
    if (!changed && Date.now() - fwAt < FW_EVERY) return;
    fwBusy = true; SR.busy = true;
    try {
      if (!SR.checked) { const c = await syRepoCheck(); if (c.err) return; }
      fwAt = Date.now();
      const hdr = fwEtag && !changed ? { 'If-None-Match': fwEtag } : undefined;
      const g = await syCall('GET', `/repos/${SY.repo}/contents/${FW_PATH}` + fwRef(), undefined, hdr);
      if (g.status === 304) return;
      if (g.status !== 200 && g.status !== 404) return;
      let remote = null, sha = '';
      if (g.status === 200) {
        try { const j = JSON.parse(g.text); sha = j.sha || ''; fwEtag = (g.headers && g.headers.etag) || ''; remote = JSON.parse(syUnB64(j.content)); } catch (e) { remote = null; }
      }
      const rt = remote && syNum(remote.t) ? remote.t : 0;
      const rwords = remote ? SY_CLEAN.keywords(remote.words) : undefined;
      let needPush = changed || !remote;
      if (rwords && (first || rt > (FD.kwT || 0))) {
        let list = rwords;
        if (changed) { // as duas pontas mudaram: junta
          const have = new Set(list.map((w) => fold(w).s.trim()));
          (settings.keywords || []).forEach((w) => { const f = fold(w).s.trim(); if (f && !have.has(f)) { have.add(f); list = list.concat([w]); } });
          list = list.slice(0, 300);
          needPush = list.length !== rwords.length;
        } else needPush = false;
        if (JSON.stringify(list) !== fwSnap()) {
          settings.keywords = list; saveSettings();
          syApplyUi(['keywords']);
        }
        FD.kwT = rt; FD.kwSnap = fwSnap();
        if (!needPush) { fdSave(); return; }
      }
      if (needPush) {
        if (sha) SY.own[FW_PATH] = sha;
        const t = Date.now();
        const r = await syPut(FW_PATH, { v: 1, t, by: SY.name || 'script', whole: !!settings.wholeWord, words: (settings.keywords || []).slice(0, 300) }, 'palavras de alerta');
        if (r.ok) { FD.kwT = t; FD.kwSnap = fwSnap(); fwEtag = ''; }
      }
      fdSave();
    } catch (e) { errlog('palavras', e); }
    finally { fwBusy = false; SR.busy = false; sySave(); }
  }

  /* ---------------------------------------------------------
   * ABA ESCONDIDA: o navegador deixa os temporizadores da página muito lentos (até 1 vez por minuto) quando a aba
   * não está à vista. Um temporizador dentro de um Worker não é segurado: ele acorda as tarefas principais
   * enquanto a aba está escondida. Com a aba à vista, nada muda (cada tarefa só roda se já estiver atrasada).
   * ------------------------------------------------------- */
  const BG = { tasks: [], worker: null, started: false, last: {} };
  function loopEvery(name, ms, fn) {
    const run = guard(name, fn);
    const go = () => { BG.last[name] = Date.now(); return run(); };
    setInterval(go, ms);
    BG.tasks.push({ name, ms, run: () => { if (Date.now() - (BG.last[name] || 0) >= ms * 0.9) go(); } });
  }
  function bgStart() {
    if (BG.started) return;
    BG.started = true;
    try {
      const url = URL.createObjectURL(new Blob(['setInterval(function(){postMessage(1)},1000)'], { type: 'text/javascript' }));
      BG.worker = new Worker(url);
      BG.worker.onmessage = () => { if (document.hidden) BG.tasks.forEach((t) => t.run()); };
      BG.worker.onerror = () => { BG.worker = null; };
    } catch (e) { BG.worker = null; }
  }

  /* ---------------------------------------------------------
   * DIAGNÓSTICO (botão "Copiar diagnóstico" do painel): texto para colar numa conversa de suporte.
   * Não inclui senhas, chaves, token nem o texto das mensagens.
   * ------------------------------------------------------- */
  function storeUsage() {
    const rows = [];
    let total = 0;
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        const n = (localStorage.getItem(k) || '').length;
        total += n + k.length;
        if (/^tgx_/.test(k)) rows.push([k, n]);
      }
    } catch (e) { /* ignora */ }
    rows.sort((a, b) => b[1] - a[1]);
    return { total, rows };
  }

  function buildDiag() {
    const t = (f, d = '?') => { try { const v = f(); return v === undefined ? d : v; } catch (e) { return 'erro: ' + ((e && e.message) || e); } };
    const kb = (n) => (n / 1024).toFixed(0) + ' KB';
    const L = [];
    L.push(`Script v9.2 · ${new Date().toLocaleString('pt-BR')} · ${location.pathname}`);
    L.push(`Navegador: ${navigator.userAgent}`);
    L.push('Gerenciador de scripts: ' + t(() => {
      if (typeof GM_info === 'undefined' || !GM_info) return 'GM_info indisponível';
      const sc = GM_info.script || {};
      const will = GM_info.scriptWillUpdate === undefined ? '?' : GM_info.scriptWillUpdate ? 'sim' : 'NÃO';
      const chk = sc.options && sc.options.check_for_updates !== undefined ? (sc.options.check_for_updates ? 'sim' : 'NÃO') : '?';
      const url = sc.updateURL || sc.downloadURL || GM_info.scriptUpdateURL || '(nenhum)';
      return `${GM_info.scriptHandler || '?'} ${GM_info.version || ''} · versão instalada ${sc.version || '?'} · atualiza sozinho: ${will} · "Check for updates" marcado: ${chk} · de onde atualiza: ${url}`;
    }));
    const mg = W.rootScope && W.rootScope.managers;
    const has = (p) => { let o = mg; p.split('.').forEach((k) => { o = o && o[k]; }); return typeof o === 'function' ? 'ok' : 'FALTA'; };
    L.push(`Telegram Web K: ${api() ? 'encontrado' : 'NÃO encontrado (' + diagnose() + ')'}`);
    if (mg) {
      L.push('  funções: ' + ['appMessagesManager.getHistory', 'appMessagesManager.getDialogOnly', 'appMessagesManager.getMessageByPeer',
        'appMessagesManager.forwardMessages', 'appMessagesManager.readHistory', 'dialogsStorage.getFolderDialogs', 'apiManager.invokeApi']
        .map((p) => `${p.split('.')[1]}=${has(p)}`).join(' '));
    }
    L.push(`Aberto há ${t(() => Math.round((Date.now() - pageStart) / 60000))} min · mensagens no chat: ${t(() => messages.length)} · não vistas: ${t(() => unseen)} · ` +
      `já importadas: ${t(() => seen.size)} · conversas na fila: ${t(() => queue.size)} · último erro de leitura: ${lastError || '(nenhum)'}`);
    L.push(`Segundo plano (Worker): ${BG.worker ? 'ativo' : 'indisponível'} · aba escondida agora: ${document.hidden ? 'sim' : 'não'}`);

    const u = storeUsage();
    L.push(`Espaço no navegador (localStorage): ${kb(u.total * 2)} usados · maiores: ${u.rows.slice(0, 5).map((r) => `${r[0]} ${kb(r[1] * 2)}`).join(', ')}`);
    L.push(`  vezes que ficou sem espaço: ${QUOTA.hits}${QUOTA.hits ? ` (última em ${new Date(QUOTA.last).toLocaleTimeString('pt-BR')}, ao gravar ${QUOTA.key})` : ''}`);

    L.push(`Banco de preços: ${PDB.failed ? 'FALHOU (' + PDB.err + ')' : PDB.ready ? 'ok' : 'abrindo (' + PDB.stage + ')'} · ${PDB.items.size} produtos · ` +
      `${PDB.dirty.size} esperando gravar · ${PDB.sd.size} esperando enviar ao GitHub`);
    L.push(`Leitor de histórico: ${settings.histOn ? 'ligado' : 'desligado'} · estado ${HIST.state || '-'} · ${t(() => Object.keys(histState.chats).length)} conversas vistas, ` +
      `${t(() => Object.values(histState.chats).filter((s) => s && s.done).length)} lidas até o fim · ${histState.read} mensagens lidas · quebrou: ${HIST.broken ? 'sim' : 'não'} · erro: ${HIST.err || '(nenhum)'}`);
    L.push(`Alertas guardados: 🔔 ${t(() => HW.list.length)} · 💰 ${t(() => HP.list.length)}`);
    L.push(`Envio automático: ${settings.autoFwdOn ? 'ligado' : 'desligado'} · destino: ${autoInfo.dest || '(não achado)'} · enviados nesta sessão: ${autoInfo.sent} · erro: ${autoInfo.err || '(nenhum)'}`);
    L.push(`Estoque mínimo: ${settings.stockOn ? 'ligado' : 'desligado'} · ${t(() => (settings.autoKeywords || []).length)} alertas automáticos · erro: ${stockErr || '(nenhum)'}`);
    L.push(`Opções: alertas=${settings.alertsOn} palavra inteira=${settings.wholeWord} repetidas=${settings.dedupeOn}/${settings.dedupeMinutes}min preço=${settings.priceOn} menor preço=${settings.minAlertOn} ` +
      `palavras=${(settings.keywords || []).length}`);

    L.push(`Sincronização GitHub: ${SY.on ? 'ligada' : 'desligada'} · repositório ${SY.repo || '(vazio)'} · token ${SR.token ? 'salvo (' + (SR.tokenWhere === 'gm' ? 'protegido' : 'no navegador') + ')' : 'não'} · ` +
      `época ${SY.epoch} · computador ${SY.dev} "${SY.name}"`);
    L.push(`  última sincronização: ${SY.okAt ? new Date(SY.okAt).toLocaleString('pt-BR') : 'nunca'} · erro: ${SY.err || '(nenhum)'} · falhas seguidas: ${SR.fails} · ` +
      `recebidos ${SY.stats.got} arquivos · enviados ${SY.stats.sent} produtos em ${SY.stats.files} arquivos · outros computadores: ${Object.keys(SR.devices).length}`);

    const el = ERR.list.slice(-15);
    L.push(`Erros anotados (${ERR.total} nesta sessão, mostrando os ${el.length} últimos):`);
    if (!el.length) L.push('  (nenhum)');
    el.forEach((x) => L.push(`  ${new Date(x.t).toLocaleTimeString('pt-BR')} · ${x.w}${x.c > 1 ? ' ×' + x.c : ''} · ${x.m}${x.s ? ' · ' + x.s.slice(0, 160) : ''}`));
    return L.join('\n');
  }

  const diagBtn = ctrl.querySelector('#tgx-diag-copy');
  const diagOut = ctrl.querySelector('#tgx-diag-status');
  diagBtn.addEventListener('click', async () => {
    let report = '';
    try { report = buildDiag(); } catch (e) { errlog('diagnóstico', e); report = 'Não consegui montar o diagnóstico: ' + ((e && e.message) || e); }
    let ok = false;
    try { await navigator.clipboard.writeText(report); ok = true; } catch (e) { /* tenta o jeito antigo */ }
    if (!ok) {
      try {
        const ta = document.createElement('textarea');
        ta.value = report;
        ta.style.cssText = 'position:fixed;left:-9999px;top:0';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        ta.remove();
      } catch (e) { ok = false; }
    }
    diagOut.textContent = ok ? '✓ Copiado. Cole o texto na conversa comigo.' : 'Não consegui copiar sozinho. Selecione o texto abaixo e copie:\n' + report;
  });

  /* ---------------------------------------------------------
   * LOOPS
   * ------------------------------------------------------- */
  updateItem();
  // ao abrir o Telegram: abre o chat "Novas mensagens" e liga a rolagem (uma vez por carregamento da página)
  let started = false;
  function startupOnce() {
    if (started) return;
    if (!item.isConnected || item.offsetParent === null) return; // espera a lista de conversas aparecer
    started = true;
    if (CFG.openOnStart) openOverlay();
    if (CFG.startScroll === 'down' || CFG.startScroll === 'up') setDirection(CFG.startScroll);
  }

  bgStart();
  loopEvery('varredura', CFG.scanInterval, () => { ensureItem(); startupOnce(); scanChats(); });
  loopEvery('conversas', 3000, () => { scanAllDialogs(); });
  setInterval(guard('lista', () => { loadAllDialogs(); }), 1500);
  setInterval(guard('histórico', () => { histKick(); paintHist(); }), 2000);
  loopEvery('destino', 5000, () => { if (settings.autoFwdOn && !autoInfo.dest && !autoInfo.err) autoCheckDest(false); });
  setInterval(guard('tela', () => { if (isOpen()) { placeOverlay(); markSeen(); } }), 500);
  setInterval(guard('seguir', followTick), 500);
  setInterval(guard('rolagem', autoScrollTick), CFG.scrollTick);
  loopEvery('sincronização', 10000, syTick);
  loopEvery('envio', 4000, fdTick);
})();
