/* =====================================================================
   servidor.js: a sala com código do Super Sports Island no Cloudflare.
   Só repassa mensagens entre os aparelhos da MESMA sala. Não guarda nada em
   banco, não registra quem jogou e não tem conta, senha nem cookie.
   ===================================================================== */
import { DurableObject } from 'cloudflare:workers';

const MAX_APARELHOS = 8;      // por sala
const MAX_MSG = 16000;        // letras por mensagem
const MSG_POR_SEG = 60;       // por aparelho (o jogo usa até 25)
const SEG = {
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'", 'Cache-Control': 'no-store',
  'Strict-Transport-Security': 'max-age=31536000'
};
const nega = (status, txt) => new Response(txt, { status, headers: { ...SEG, 'Content-Type': 'text/plain; charset=utf-8' } });

/* freio contra quem tenta adivinhar códigos de sala: 60 tentativas por minuto por endereço */
const tent = new Map();
const freio = (ip, max) => {
  const t = Date.now(); if (tent.size > 5000) tent.clear();
  const q = tent.get(ip); if (!q || t - q.t > 60000) { tent.set(ip, { t, n: 1 }); return false }
  return ++q.n > max;
};
const resumo = async t => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t))).slice(0, 12)].map(b => b.toString(16).padStart(2, '0')).join('');

/* QUEM DÁ PARA CHAMAR. Turma: quem tem a mesma chave secreta, que só passa entre aparelhos
   que já estiveram na mesma sala. Perto: quem sai para a internet pelo mesmo endereço (aqui só
   fica um resumo dele). Em IPv4 o endereço pode ser dividido por várias casas, então o nome
   só passa quando os DOIS aparelhos tocam em "Procurar" ao mesmo tempo. */
const vizinhos = async (req, u) => {
  const t = u.searchParams.get('t'); if (t !== null) return /^[0-9a-f]{32}$/.test(t) ? ['w:' + await resumo('t:' + t), 1] : null;
  const v = u.searchParams.get('v') || ''; if (/^(\d{1,3}\.){3}\d{1,3}$/.test(v)) return ['w:' + await resumo('4:' + v), 0];
  const ip = req.headers.get('CF-Connecting-IP') || ''; if (!ip.includes(':')) return ['w:' + await resumo('4:' + ip), 0];
  const [a, b = ''] = ip.toLowerCase().split('::'), A = a.split(':'), B = b ? b.split(':') : [];
  const h = ip.includes('::') ? [...A, ...Array(Math.max(0, 8 - A.length - B.length)).fill('0'), ...B] : A;
  // em IPv6 cada casa tem o seu próprio bloco: quem está no mesmo bloco está na mesma rede
  return ['w:' + await resumo('6:' + h.slice(0, 4).map(x => parseInt(x || '0', 16).toString(16)).join(':')), 1];
};

export default {
  async fetch(req, env) {
    const u = new URL(req.url), perto = u.pathname === '/perto', m = perto ? ['', ''] : /^\/sala\/(\d{6})$/.exec(u.pathname);
    if (!m) return req.method === 'GET' && (req.headers.get('Accept') || '').includes('text/html')
      ? new Response(null, { status: 302, headers: { ...SEG, Location: '/' } }) : nega(404, 'Não encontrado');
    if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return nega(426, 'Só o jogo entra aqui');
    // só a página deste mesmo site pode abrir a conexão
    let o = ''; try { o = new URL(req.headers.get('Origin') || '').host } catch { }
    if (o !== u.host) return nega(403, 'Origem não permitida');
    const ip = req.headers.get('CF-Connecting-IP') || '';
    if (perto ? freio('p' + ip, 240) : freio(ip, 60)) return nega(429, 'Muitas tentativas. Espere um minuto.');
    const s = u.searchParams.get('s') || ''; if (!/^[0-9a-f]{32}$/.test(s)) return nega(400, 'Pedido inválido');
    let seguro = 0; if (perto) { const v = await vizinhos(req, u); if (!v) return nega(400, 'Pedido inválido'); [m[1], seguro] = v }
    // o número de cada aparelho sai de um segredo dele: ninguém consegue se passar por outro
    const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(m[1] + s));
    const peer = [...new Uint8Array(h).slice(0, 8)].map(b => b.toString(16).padStart(2, '0')).join('');
    return env.SALA.get(env.SALA.idFromName(m[1])).fetch(new Request(`https://sala/?p=${peer}&n=${u.searchParams.get('n') === '1' ? 1 : 0}${perto ? `&g=${m[1].slice(2)}&q=${seguro}&x=${u.searchParams.get('x') === m[1].slice(2) ? 1 : 0}` : ''}`, { headers: { Upgrade: 'websocket' } }));
  }
};

export class Sala extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.d = new Map();        // aparelho -> [conversa da sala, partida]
    this.f = new WeakMap();    // freio por conexão
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    // a sala cochila quando ninguém fala (não gasta nada). Ao acordar, pede para cada um repetir seu estado
    for (const w of this.vivos()) this.manda(w, { t: 're' });
  }
  vivos() { return this.ctx.getWebSockets().filter(w => w.readyState === 1) }
  manda(w, o) { try { w.send(typeof o === 'string' ? o : JSON.stringify(o)) } catch { } }
  async fetch(req) {
    const u = new URL(req.url), p = u.searchParams.get('p'), novo = u.searchParams.get('n') === '1', grupo = u.searchParams.get('g'), seguro = u.searchParams.get('q') === '1', ponte = !grupo && this.env.TURN_KEY_ID && this.env.TURN_KEY_API_TOKEN;
    const [cli, srv] = Object.values(new WebSocketPair());
    const L = this.vivos().map(w => ({ w, ...w.deserializeAttachment() })), out = L.filter(q => q.p !== p), dono = out.find(q => q.h);
    const erro = grupo ? (u.searchParams.get('x') === '1' ? 4410 : out.length >= 16 ? 4413 : 0) : novo ? (dono ? 4409 : 0) : !dono ? 4404 : out.length >= MAX_APARELHOS ? 4413 : 0;
    if (erro) { srv.accept(); srv.close(erro, 'recusado'); return new Response(null, { status: 101, webSocket: cli }) }
    this.ctx.acceptWebSocket(srv); srv.serializeAttachment({ p, h: novo && !grupo, z: grupo ? seguro ? 2 : 1 : 0 });
    for (const q of L) if (q.p === p) try { q.w.close(4000, 'trocou') } catch { }
    this.manda(srv, { t: 'oi', eu: p, g: grupo || undefined, q: seguro ? 1 : undefined, pt: ponte ? 1 : undefined, l: out.map(q => [q.p, ...(this.d.get(q.p) || [{}, {}])]) });
    if (ponte) this.ctx.waitUntil(this.ponte(srv));
    if (!this.d.has(p)) this.d.set(p, [{}, {}]);
    for (const q of out) this.manda(q.w, { t: 'e', p });
    return new Response(null, { status: 101, webSocket: cli });
  }
  /* PONTE: senha de uso curto para os aparelhos conversarem pelo ponto da Cloudflare mais perto */
  async ponte(w) {
    try {
      if (!this.ice || Date.now() - this.ice.t > 3600e3) this.ice = { t: Date.now(), p: fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(this.env.TURN_KEY_ID.trim())}/credentials/generate-ice-servers`, { method: 'POST', headers: { Authorization: 'Bearer ' + this.env.TURN_KEY_API_TOKEN.trim(), 'Content-Type': 'application/json' }, body: '{"ttl":21600}' }).then(r => { if (!r.ok) throw new Error('código ' + r.status); return r.json() }).then(j => j.iceServers) };
      this.manda(w, { t: 'ice', l: await this.ice.p });
    } catch (e) { this.ice = null; this.manda(w, { t: 'ice', l: null, e: String(e?.message || 'falha').slice(0, 30) }) }
  }
  webSocketMessage(w, m) {
    const a = w.deserializeAttachment(); if (!a) return;
    const t = Date.now(), f = this.f.get(w) || { t, n: MSG_POR_SEG * 2 };
    f.n = Math.min(MSG_POR_SEG * 2, f.n + (t - f.t) / 1000 * MSG_POR_SEG) - 1; f.t = t; this.f.set(w, f);
    if (f.n < 0 || typeof m !== 'string' || m.length > MAX_MSG) return w.close(4429, 'excesso');
    let c, d, so; try { [c, d, so] = JSON.parse(m) } catch { return w.close(4400, 'inválido') }
    if ((c !== 0 && c !== 1) || !d || typeof d !== 'object' || Array.isArray(d)) return w.close(4400, 'inválido');
    if (a.z) {
      for (const k in d) if (k !== (c ? 'r' : 'w')) delete d[k];
      if (c) {   // nome de quem dá para chamar
        if (JSON.stringify(d).length > 1600) return;
        const s = JSON.stringify({ t: 'p', p: a.p, c, d });
        if (a.z === 1) { a.o = t + 7000; w.serializeAttachment(a) } else { const q = this.d.get(a.p) || [{}, {}]; q[1] = d; this.d.set(a.p, q) }
        for (const x of this.vivos()) if (x !== w && (a.z === 2 || (x.deserializeAttachment()?.o || 0) > t)) this.manda(x, s);
        return;
      }
    }
    if (!a.h) { delete d.h; delete d.s; delete d.tk }   // só quem criou a sala comanda o jogo
    const q = this.d.get(a.p) || [{}, {}]; q[c] = d; this.d.set(a.p, q);
    // quem já está ligado direto não precisa receber por aqui
    const S = c === 1 && Array.isArray(so) ? new Set(so.slice(0, MAX_APARELHOS)) : null, s = JSON.stringify({ t: 'p', p: a.p, c, d });
    for (const x of this.vivos()) if (x !== w && (!S || S.has(x.deserializeAttachment()?.p))) this.manda(x, s);
  }
  webSocketClose(w) { try { w.close(1000) } catch { } this.saiu(w) }
  webSocketError(w) { this.saiu(w) }
  saiu(w) {
    const a = w.deserializeAttachment(); if (!a) return;
    const R = this.vivos().filter(x => x !== w); if (R.some(x => x.deserializeAttachment()?.p === a.p)) return;
    this.d.delete(a.p); for (const x of R) this.manda(x, { t: 's', p: a.p });
  }
}
