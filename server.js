'use strict';
/*
 * SoundTouch-Steuerung – Online-App (läuft auf Render)
 * Umgebungsvariablen:
 *   APP_PIN     PIN für die App (z. B. 4–8 Ziffern)
 *   BRIDGE_KEY  geheimer Schlüssel, mit dem sich die Filial-PCs anmelden
 *   FILIALEN    optional, z. B. "Haupt,Grünwaldkopf" (werden auch offline angezeigt)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 10000;
const APP_PIN = String(process.env.APP_PIN || '').trim();
const BRIDGE_KEY = String(process.env.BRIDGE_KEY || '').trim();
if (!APP_PIN || !BRIDGE_KEY) {
  console.error('FEHLER: Bitte die Umgebungsvariablen APP_PIN und BRIDGE_KEY setzen.');
  process.exit(1);
}
const SECRET = process.env.SECRET || crypto.createHash('sha256').update('st|' + APP_PIN + '|' + BRIDGE_KEY).digest('hex');
const PUBLIC_DIR = path.join(__dirname, 'public');
const UA = 'SoundTouch-Steuerung/2.0';
const RADIO_APIS = [
  'https://de1.api.radio-browser.info',
  'https://de2.api.radio-browser.info',
  'https://fi1.api.radio-browser.info',
  'https://all.api.radio-browser.info',
];

const bekannteFilialen = new Set(String(process.env.FILIALEN || 'Haupt,Grünwaldkopf').split(',').map(s => s.trim()).filter(Boolean));
const bruecken = new Map(); // filiale -> { ws, pending, seit }
let favoriten = { liste: [], ts: 0 };

// ---------------------------------------------------------------- Helfer
const gleich = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
function json(res, code, data, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(data));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.on('data', c => { d += c; if (d.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { reject(new Error('Ungültige Anfrage')); } });
    req.on('error', reject);
  });
}
const clientIp = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

// ---------------------------------------------------------------- Login
const sign = v => crypto.createHmac('sha256', SECRET).update(v).digest('hex');
function neuesToken() {
  const v = 'v1.' + (Date.now() + 365 * 864e5);
  return v + '.' + sign(v);
}
function eingeloggt(req) {
  const c = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('st_auth='));
  if (!c) return false;
  const t = decodeURIComponent(c.slice(8));
  const i = t.lastIndexOf('.');
  if (i < 0) return false;
  const v = t.slice(0, i);
  return gleich(t.slice(i + 1), sign(v)) && Number(v.split('.')[1]) > Date.now();
}
const versuche = new Map(); // ip -> { n, bis }
function loginGesperrt(ip) {
  const v = versuche.get(ip);
  return v && v.n >= 8 && v.bis > Date.now();
}
function fehlversuch(ip) {
  const v = versuche.get(ip);
  if (!v || v.bis < Date.now()) versuche.set(ip, { n: 1, bis: Date.now() + 15 * 60e3 });
  else v.n++;
}

// ---------------------------------------------------------------- Brücken
function anBruecke(filiale, cmd, args = {}, timeout = 15000) {
  const b = bruecken.get(filiale);
  if (!b) return Promise.reject(Object.assign(new Error(`Filiale „${filiale}“ ist offline – läuft dort der PC mit der Brücke?`), { code: 503 }));
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { b.pending.delete(id); reject(Object.assign(new Error(`Keine Antwort von ${filiale}`), { code: 504 })); }, timeout);
    b.pending.set(id, { resolve, reject, t });
    b.ws.send(JSON.stringify({ id, cmd, args }));
  });
}
function favoritenAnAlle(ausser) {
  const msg = JSON.stringify({ type: 'favoriten', liste: favoriten.liste, ts: favoriten.ts });
  for (const [, b] of bruecken) if (b.ws !== ausser && b.ws.readyState === 1) b.ws.send(msg);
}
function favoritenGeaendert(liste) {
  favoriten = { liste, ts: Date.now() };
  favoritenAnAlle(null);
}

const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
wss.on('connection', ws => {
  let filiale = null;
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  const hallo = setTimeout(() => ws.close(4000, 'Kein Hallo'), 10000);
  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    ws.isAlive = true;
    if (m.type === 'hallo') {
      clearTimeout(hallo);
      filiale = String(m.filiale || '').trim().slice(0, 40);
      if (!filiale) return ws.close(4001, 'Filiale fehlt');
      const alt = bruecken.get(filiale);
      if (alt && alt.ws !== ws) { try { alt.ws.close(4002, 'Ersetzt'); } catch { /* egal */ } }
      bruecken.set(filiale, { ws, pending: new Map(), seit: Date.now(), version: m.version || '' });
      bekannteFilialen.add(filiale);
      console.log(`Brücke verbunden: ${filiale}`);
      const ts = Number(m.favTs) || 0;
      if (Array.isArray(m.favoriten) && m.favoriten.length && ts > favoriten.ts) {
        favoriten = { liste: m.favoriten, ts };
        favoritenAnAlle(ws);
      } else if (favoriten.ts) {
        ws.send(JSON.stringify({ type: 'favoriten', liste: favoriten.liste, ts: favoriten.ts }));
      }
      return;
    }
    if (m.type === 'ping' || !filiale) return;
    const b = bruecken.get(filiale);
    const p = b && b.pending.get(m.id);
    if (!p) return;
    clearTimeout(p.t);
    b.pending.delete(m.id);
    if (m.ok) p.resolve(m.data);
    else p.reject(new Error(m.error || 'Fehler in der Filiale'));
  });
  ws.on('close', () => {
    clearTimeout(hallo);
    const b = filiale && bruecken.get(filiale);
    if (b && b.ws === ws) {
      for (const [, p] of b.pending) { clearTimeout(p.t); p.reject(new Error(`Verbindung zu ${filiale} unterbrochen`)); }
      bruecken.delete(filiale);
      console.log(`Brücke getrennt: ${filiale}`);
    }
  });
  ws.on('error', () => {});
});
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch { /* egal */ }
  }
}, 25000);

// ---------------------------------------------------------------- Radiosuche
async function radioSuche(q, land) {
  const p = new URLSearchParams({ name: q, limit: '50', hidebroken: 'true', order: 'votes', reverse: 'true' });
  if (land) p.set('countrycode', land);
  let liste;
  for (const base of RADIO_APIS) {
    try {
      const r = await fetch(`${base}/json/stations/search?${p}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(7000) });
      if (r.ok) { liste = await r.json(); break; }
    } catch { /* nächster Server */ }
  }
  if (!liste) throw new Error('Radio-Verzeichnis nicht erreichbar');
  const gut = s => /MP3|AAC/i.test(s.codec || '') ? 0 : 1;
  return liste
    .filter(s => s.url_resolved && s.hls !== 1 && !/\.m3u8(\?|$)/i.test(s.url_resolved))
    .map(s => ({
      id: s.stationuuid, name: String(s.name || '').trim(), url: s.url_resolved, codec: s.codec,
      bitrate: s.bitrate, land: s.countrycode, favicon: s.favicon || '', tags: s.tags || '',
    }))
    .sort((a, b) => gut(a) - gut(b));
}

// ---------------------------------------------------------------- API
const istIp = s => /^(\d{1,3}\.){3}\d{1,3}$/.test(String(s || ''));
const AKTIONEN = ['lautstaerke', 'strom', 'taste', 'quelle', 'radio', 'stopp'];

async function api(req, res, u) {
  const teile = u.pathname.split('/').filter(Boolean).slice(1).map(decodeURIComponent);
  const m = req.method;
  const body = m === 'GET' ? {} : await readBody(req);

  if (teile[0] === 'login' && m === 'POST') {
    const ip = clientIp(req);
    if (loginGesperrt(ip)) return json(res, 429, { error: 'Zu viele Versuche – bitte 15 Minuten warten' });
    if (!gleich(String(body.pin || '').trim(), APP_PIN)) { fehlversuch(ip); return json(res, 401, { error: 'Falscher PIN' }); }
    versuche.delete(ip);
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    return json(res, 200, { ok: true }, {
      'Set-Cookie': `st_auth=${encodeURIComponent(neuesToken())}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax${secure}`,
    });
  }
  if (!eingeloggt(req)) return json(res, 401, { error: 'Bitte anmelden' });
  if (teile[0] === 'logout') return json(res, 200, { ok: true }, { 'Set-Cookie': 'st_auth=; Path=/; Max-Age=0' });

  if (teile[0] === 'filialen' && m === 'GET') {
    return json(res, 200, [...bekannteFilialen].map(name => ({ name, online: bruecken.has(name) })));
  }

  if (teile[0] === 'favoriten') {
    if (m === 'GET') return json(res, 200, favoriten.liste);
    if (m === 'POST') {
      const s = body.sender;
      if (!s || !s.id || !/^https?:\/\//i.test(s.url || '')) return json(res, 400, { error: 'Ungültiger Sender' });
      if (!favoriten.liste.some(f => f.id === s.id)) {
        favoritenGeaendert([...favoriten.liste, {
          id: String(s.id), name: String(s.name || 'Sender').slice(0, 80), url: s.url,
          codec: s.codec || '', favicon: s.favicon || '', land: s.land || '',
        }]);
      }
      return json(res, 200, favoriten.liste);
    }
    if (m === 'DELETE' && teile[1]) {
      favoritenGeaendert(favoriten.liste.filter(f => f.id !== teile[1]));
      return json(res, 200, favoriten.liste);
    }
  }

  if (teile[0] === 'radiosuche' && m === 'GET') {
    const q = (u.searchParams.get('q') || '').trim();
    if (q.length < 2) return json(res, 400, { error: 'Bitte mindestens 2 Zeichen eingeben' });
    return json(res, 200, await radioSuche(q, (u.searchParams.get('land') || '').toUpperCase().slice(0, 2)));
  }

  // /api/f/<filiale>/...
  if (teile[0] === 'f' && teile[1]) {
    const fil = teile[1];
    const [, , a, ip, aktion] = teile;
    if (a === 'boxen' && !ip && m === 'GET') return json(res, 200, await anBruecke(fil, 'boxen'));
    if (a === 'boxen' && !ip && m === 'POST') {
      if (!istIp(body.ip)) return json(res, 400, { error: 'Bitte eine gültige IP-Adresse eingeben' });
      return json(res, 200, await anBruecke(fil, 'boxHinzu', { ip: body.ip }));
    }
    if (a === 'boxen' && ip && !aktion && m === 'DELETE') return json(res, 200, await anBruecke(fil, 'boxWeg', { ip }));
    if (a === 'boxen' && ip && AKTIONEN.includes(aktion) && m === 'POST') {
      const lang = aktion === 'radio' ? 30000 : 15000;
      return json(res, 200, await anBruecke(fil, 'aktion', { ip, aktion, body }, lang));
    }
    if (a === 'gruppe' && m === 'POST') return json(res, 200, await anBruecke(fil, 'gruppe', { leader: body.leader, boxen: body.boxen }, 25000));
    if (a === 'gruppe' && m === 'DELETE') return json(res, 200, await anBruecke(fil, 'gruppeAufloesen', {}, 25000));
    if (a === 'suchen' && m === 'POST') return json(res, 200, await anBruecke(fil, 'suchen', {}, 15000));
  }
  return json(res, 404, { error: 'Nicht gefunden' });
}

// ---------------------------------------------------------------- Statische Dateien
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon',
};
function serveStatic(res, p) {
  if (p === '/') p = '/index.html';
  const f = path.normalize(path.join(PUBLIC_DIR, p));
  if (!f.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(404); return res.end(); }
  fs.readFile(f, (e, d) => {
    if (e) { res.writeHead(404); return res.end('Nicht gefunden'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(d);
  });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  if (req.headers['x-forwarded-proto'] === 'http' && req.headers.host && !/^localhost|^127\./.test(req.headers.host)) {
    res.writeHead(301, { Location: `https://${req.headers.host}${req.url}` });
    return res.end();
  }
  try {
    if (u.pathname === '/ping') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
    if (u.pathname.startsWith('/api/')) return await api(req, res, u);
    return serveStatic(res, u.pathname);
  } catch (e) {
    if (!res.headersSent) json(res, e.code || 500, { error: e.message });
    else res.end();
  }
});
server.on('upgrade', (req, socket, head) => {
  const u = new URL(req.url, 'http://localhost');
  if (u.pathname !== '/bruecke' || !gleich(u.searchParams.get('key') || '', BRIDGE_KEY)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});
server.listen(PORT, () => console.log(`SoundTouch-Online läuft auf Port ${PORT}`));
