'use strict';
/*
 * SoundTouch-Brücke – läuft auf einem PC in der Filiale.
 * Verbindet die Boxen im WLAN mit der Online-App auf Render.
 * Start: node bruecke.js   (Node.js 22 oder neuer)
 */
const http = require('http');
const dgram = require('dgram');
const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');
const { Readable } = require('stream');

const VERSION = '2.2';
const PORT = Number(process.env.PORT) || 8765;
const DATA_FILE = path.join(__dirname, 'daten.json');
const CFG_FILE = path.join(__dirname, 'einstellungen.json');
const UA = 'SoundTouch-Steuerung/2.0';
const RADIO_APIS = [
  'https://de1.api.radio-browser.info',
  'https://de2.api.radio-browser.info',
  'https://fi1.api.radio-browser.info',
  'https://all.api.radio-browser.info',
];
const START_SENDER = [
  { q: 'Arabella', land: 'AT' },
  { q: 'Hitradio Ö3', land: 'AT' },
  { q: 'Antenne Salzburg', land: 'AT' },
  { q: 'Energy Salzburg', land: 'AT' },
  { q: 'Rock Antenne', land: 'DE' },
  { q: 'Radio Paradise', land: '' },
  { q: 'Groove Salad', land: '' },
];

const LOG_FILE = path.join(__dirname, 'bruecke.log');
function log(...a) {
  const zeile = `${new Date().toLocaleString('de-AT')} ${a.join(' ')}`;
  console.log(zeile);
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 1e6) fs.renameSync(LOG_FILE, LOG_FILE + '.alt');
    fs.appendFileSync(LOG_FILE, zeile + '\n');
  } catch { /* egal */ }
}

if (typeof WebSocket === 'undefined') {
  console.error('\n  Node.js ist zu alt. Bitte die aktuelle LTS-Version von https://nodejs.org installieren.\n');
  process.exit(1);
}

// ---------------------------------------------------------------- Einstellungen & Daten
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')); } catch { /* erster Start */ }

let daten = { boxen: [], favoriten: [], favTs: 0, zugaenge: [], zugTs: 0, autoGruppe: { aktiv: false, leader: '', boxen: [] }, startSenderGeladen: false };
try { daten = { ...daten, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) }; } catch { /* erster Start */ }
function speichern() { fs.writeFileSync(DATA_FILE, JSON.stringify(daten, null, 2)); }

const macs = new Map();        // ip -> deviceID (MAC)
const locations = new Map();   // ip -> DLNA-Beschreibungs-URL
const renderers = new Map();   // ip -> AVTransport-controlURL
const zuletzt = new Map();     // ip -> zuletzt gestarteter Sender
const sollSpielen = new Map(); // ip (Leader) -> { sender, seit, neustarts } – Radio, das laufen soll

// ---------------------------------------------------------------- XML-Helfer
const decodeXml = s => s
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, '&');
const escXml = s => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function tag(xml, name) {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(xml || '');
  return m ? decodeXml(m[1].trim()) : '';
}
function attr(xml, name, a) {
  const m = new RegExp(`<${name}\\s[^>]*?\\b${a}="([^"]*)"`).exec(xml || '');
  return m ? decodeXml(m[1]) : '';
}
function allTags(xml, name) {
  return [...(xml || '').matchAll(new RegExp(`<${name}(\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'g'))]
    .map(m => ({ attrs: m[1] || '', text: decodeXml(m[2].trim()) }));
}
const ipAttr = a => (/ipaddress="([^"]*)"/.exec(a) || [])[1] || '';
const istIp = s => /^(\d{1,3}\.){3}\d{1,3}$/.test(String(s || ''));

// ---------------------------------------------------------------- Netzwerk
function eigeneIps() {
  return Object.values(os.networkInterfaces()).flat()
    .filter(i => i && (i.family === 'IPv4' || i.family === 4) && !i.internal)
    .map(i => i.address);
}
function localIpFor(target) {
  const ips = eigeneIps();
  const pre = String(target || '').split('.').slice(0, 3).join('.');
  return ips.find(i => i.startsWith(pre + '.')) || ips[0] || '127.0.0.1';
}

// ---------------------------------------------------------------- SoundTouch-API (Port 8090)
async function st(ip, p, body) {
  const opt = { signal: AbortSignal.timeout(4000) };
  if (body !== undefined) Object.assign(opt, { method: 'POST', body, headers: { 'Content-Type': 'application/xml' } });
  let r;
  try { r = await fetch(`http://${ip}:8090${p}`, opt); }
  catch { throw new Error(`Box ${ip} nicht erreichbar`); }
  const t = await r.text();
  if (!r.ok || /<errors/.test(t)) throw new Error(`Box ${ip}: ${tag(t, 'error') || 'Fehler ' + r.status}`);
  return t;
}

async function getMac(ip) {
  if (!macs.get(ip)) macs.set(ip, attr(await st(ip, '/info'), 'info', 'deviceID'));
  return macs.get(ip);
}
function ipForMac(mac, zoneXml) {
  for (const [ip, m] of macs) if (m === mac) return ip;
  const mem = allTags(zoneXml, 'member').find(x => x.text === mac);
  return mem ? ipAttr(mem.attrs) : '';
}

async function status(ip) {
  try {
    const [info, np, vol, zone] = await Promise.all([
      st(ip, '/info'), st(ip, '/now_playing'), st(ip, '/volume'), st(ip, '/getZone').catch(() => ''),
    ]);
    const mac = attr(info, 'info', 'deviceID');
    macs.set(ip, mac);
    const source = attr(np, 'nowPlaying', 'source');
    const master = attr(zone, 'zone', 'master');
    const members = allTags(zone, 'member').map(m => ({ mac: m.text, ip: ipAttr(m.attrs) }));
    const role = master && members.length ? (master === mac ? 'leader' : 'follower') : null;
    let title = tag(np, 'track') || tag(np, 'stationName') || tag(np, 'itemName');
    const z = zuletzt.get(ip);
    if (!title && z && !['STANDBY', 'AUX', 'BLUETOOTH', 'INVALID_SOURCE'].includes(source)) title = z.name;
    return {
      ip, ok: true, mac,
      name: tag(info, 'name') || ip,
      type: tag(info, 'type'),
      source,
      standby: source === 'STANDBY',
      playStatus: tag(np, 'playStatus'),
      title,
      subtitle: tag(np, 'artist') || tag(np, 'album') || '',
      art: tag(np, 'art') || (z && title === z.name ? z.favicon || '' : ''),
      volume: Number(tag(vol, 'actualvolume')) || 0,
      muted: tag(vol, 'muteenabled') === 'true',
      role, master, members,
      masterIp: role === 'follower' ? ipForMac(master, zone) : '',
    };
  } catch (e) {
    return { ip, ok: false, error: e.message };
  }
}

async function taste(ip, k) {
  await st(ip, '/key', `<key state="press" sender="Gabbo">${k}</key>`);
  await st(ip, '/key', `<key state="release" sender="Gabbo">${k}</key>`);
}
async function istStandby(ip) {
  return attr(await st(ip, '/now_playing'), 'nowPlaying', 'source') === 'STANDBY';
}
async function strom(ip, an) {
  if (an === await istStandby(ip)) await taste(ip, 'POWER');
}
async function lautstaerke(ip, v) {
  v = Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
  await st(ip, '/volume', `<volume>${v}</volume>`);
}
async function quelle(ip, src) {
  const xml = src === 'AUX'
    ? '<ContentItem source="AUX" sourceAccount="AUX"></ContentItem>'
    : '<ContentItem source="BLUETOOTH"></ContentItem>';
  await st(ip, '/select', xml);
}

// ---------------------------------------------------------------- Gruppen
async function resolveMaster(ip) {
  const z = await st(ip, '/getZone').catch(() => '');
  const master = attr(z, 'zone', 'master');
  if (!master || master === await getMac(ip)) return ip;
  return ipForMac(master, z) || ip;
}
async function gruppeAufloesen(ip) {
  const z = await st(ip, '/getZone');
  const master = attr(z, 'zone', 'master');
  if (!master) return;
  const masterIp = ipForMac(master, z) || ip;
  const mz = masterIp === ip ? z : await st(masterIp, '/getZone');
  const members = allTags(mz, 'member').filter(m => m.text !== master)
    .map(m => `<member ipaddress="${escXml(ipAttr(m.attrs))}">${escXml(m.text)}</member>`).join('');
  if (members) await st(masterIp, '/removeZoneSlave', `<zone master="${escXml(master)}">${members}</zone>`);
}
async function gruppeBilden(masterIp, ips) {
  const andere = ips.filter(i => i !== masterIp);
  if (!andere.length) throw new Error('Bitte mindestens zwei Boxen auswählen');
  for (const i of [masterIp, ...andere]) await gruppeAufloesen(i).catch(() => {});
  const mm = await getMac(masterIp);
  const members = (await Promise.all(andere.map(async i => `<member ipaddress="${i}">${await getMac(i)}</member>`))).join('');
  await st(masterIp, '/setZone', `<zone master="${mm}" senderIPAddress="${masterIp}">${members}</zone>`);
}

// ---------------------------------------------------------------- DLNA (Radio abspielen)
function ssdp(unicastZiele = [], dauer = 2500) {
  return new Promise(resolve => {
    const found = new Map();
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const msg = Buffer.from('M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 2\r\n'
      + 'ST: urn:schemas-upnp-org:device:MediaRenderer:1\r\n\r\n');
    sock.on('message', (buf, rinfo) => {
      const m = /^location:\s*(\S+)/im.exec(buf.toString());
      if (m && !found.has(rinfo.address)) found.set(rinfo.address, m[1]);
    });
    sock.on('error', () => {});
    sock.bind(0, () => {
      try { sock.setMulticastInterface(localIpFor(unicastZiele[0] || daten.boxen[0]?.ip)); } catch { /* egal */ }
      const senden = () => {
        try { sock.send(msg, 1900, '239.255.255.250'); } catch { /* egal */ }
        for (const ip of unicastZiele) { try { sock.send(msg, 1900, ip); } catch { /* egal */ } }
      };
      senden();
      setTimeout(senden, 700);
    });
    setTimeout(() => {
      try { sock.close(); } catch { /* egal */ }
      for (const [ip, l] of found) locations.set(ip, l);
      resolve(found);
    }, dauer);
  });
}

async function findRenderer(ip) {
  if (renderers.has(ip)) return renderers.get(ip);
  if (!locations.has(ip)) await ssdp([ip]);
  const loc = locations.get(ip);
  if (!loc) throw new Error(`Box ${ip} meldet sich nicht als DLNA-Player`);
  const desc = await (await fetch(loc, { signal: AbortSignal.timeout(4000) })).text();
  const av = allTags(desc, 'service').map(s => s.text).find(s => /AVTransport/.test(tag(s, 'serviceType')));
  if (!av) throw new Error('Box hat keinen DLNA-Player (AVTransport)');
  const url = new URL(tag(av, 'controlURL'), tag(desc, 'URLBase') || loc).href;
  renderers.set(ip, url);
  return url;
}

async function soap(ctrl, action, args) {
  const inner = Object.entries(args).map(([k, v]) => `<${k}>${escXml(v)}</${k}>`).join('');
  const body = '<?xml version="1.0" encoding="utf-8"?>'
    + '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">'
    + `<s:Body><u:${action} xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">${inner}</u:${action}></s:Body></s:Envelope>`;
  const r = await fetch(ctrl, {
    method: 'POST', body, signal: AbortSignal.timeout(8000),
    headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPACTION: `"urn:schemas-upnp-org:service:AVTransport:1#${action}"` },
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`DLNA ${action}: ${tag(t, 'errorDescription') || 'Fehler ' + r.status}`);
  return t;
}

function mimeFor(codec, url) {
  const c = String(codec || '').toUpperCase();
  if (c.includes('AAC') || /\.(aac|m4a)(\?|$)/i.test(url)) return 'audio/aac';
  if (c.includes('OGG') || /\.ogg(\?|$)/i.test(url)) return 'audio/ogg';
  if (c.includes('FLAC')) return 'audio/flac';
  return 'audio/mpeg';
}

// .m3u / .pls auflösen – die Box braucht den echten Stream
async function streamUrl(url) {
  if (/\.m3u8(\?|$)/i.test(url)) throw new Error('Dieser Sender nutzt HLS (.m3u8) – das kann die Box nicht abspielen');
  if (!/\.(m3u|pls)(\?|$)/i.test(url)) return url;
  const t = await (await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(6000) })).text();
  const m = /^(?:File\d+=)?\s*(https?:\/\/\S+)/im.exec(t);
  if (!m) throw new Error('Playlist enthält keinen Stream');
  return m[1];
}

async function radioSpielen(ip, sender) {
  if (!sender || !/^https?:\/\//i.test(sender.url || '')) throw new Error('Ungültiger Sender');
  const ziel = await resolveMaster(ip);
  if (await istStandby(ziel).catch(() => false)) {
    await taste(ziel, 'POWER');
    await new Promise(r => setTimeout(r, 1500));
  }
  const ctrl = await findRenderer(ziel);
  const url = await streamUrl(sender.url);
  const mime = mimeFor(sender.codec, url);
  const proxied = `http://${localIpFor(ziel)}:${PORT}/stream?u=${encodeURIComponent(url)}&m=${encodeURIComponent(mime)}`;
  const didl = '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" '
    + 'xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/"><item id="1" parentID="0" restricted="1">'
    + `<dc:title>${escXml(sender.name)}</dc:title><upnp:class>object.item.audioItem.audioBroadcast</upnp:class>`
    + (sender.favicon ? `<upnp:albumArtURI>${escXml(sender.favicon)}</upnp:albumArtURI>` : '')
    + `<res protocolInfo="http-get:*:${mime}:*">${escXml(proxied)}</res></item></DIDL-Lite>`;
  await soap(ctrl, 'Stop', { InstanceID: 0 }).catch(() => {});
  await soap(ctrl, 'SetAVTransportURI', { InstanceID: 0, CurrentURI: proxied, CurrentURIMetaData: didl });
  await soap(ctrl, 'Play', { InstanceID: 0, Speed: 1 });
  const z = await st(ziel, '/getZone').catch(() => '');
  for (const i of [ziel, ...allTags(z, 'member').map(m => ipAttr(m.attrs))]) if (i) zuletzt.set(i, sender);
  sollSpielen.set(ziel, { sender, seit: Date.now(), neustarts: [] });
}

async function stopp(ip) {
  const ziel = await resolveMaster(ip);
  try { await soap(await findRenderer(ziel), 'Stop', { InstanceID: 0 }); }
  catch { await taste(ziel, 'PAUSE'); }
}

// Stream-Weiterleitung: die Box holt den Sender über diesen PC (HTTPS, Weiterleitungen usw.)
async function proxyStream(req, res, u, mime) {
  if (!/^https?:\/\//i.test(u)) { res.writeHead(400); return res.end(); }
  if (req.method === 'HEAD') { res.writeHead(200, { 'Content-Type': mime }); return res.end(); }
  const ac = new AbortController();
  let zu = false;
  res.on('close', () => { zu = true; ac.abort(); });
  let kopf = false, fehler = 0;
  // Bricht der Sender ab, sofort neu verbinden – die Box merkt davon nur eine kurze Pause.
  while (!zu && fehler < 20) {
    const start = Date.now();
    try {
      const up = await fetch(u, { headers: { 'User-Agent': UA, 'Icy-MetaData': '0' }, signal: ac.signal, redirect: 'follow' });
      if (!up.ok || !up.body) throw new Error('HTTP ' + up.status);
      if (!kopf) {
        const ct = up.headers.get('content-type') || '';
        res.writeHead(200, { 'Content-Type': /^audio\//i.test(ct) ? ct.split(';')[0] : mime, 'Cache-Control': 'no-cache' });
        kopf = true;
      }
      for await (const teil of up.body) {
        if (zu) break;
        if (!res.write(teil)) await new Promise(r => { res.once('drain', r); res.once('close', r); });
      }
    } catch { /* unten neu verbinden */ }
    if (zu) break;
    if (!kopf) { fehler++; if (fehler >= 3) break; }
    else if (Date.now() - start > 60000) fehler = 0;
    else fehler++;
    log(`Radio-Stream unterbrochen – verbinde neu (${fehler}) …`);
    await new Promise(r => setTimeout(r, Math.min(1000 * fehler, 5000)));
  }
  if (!kopf && !res.headersSent) res.writeHead(502);
  res.end();
}

// ---------------------------------------------------------------- Radiosuche (radio-browser.info)
async function radioSuche(q, land) {
  const p = new URLSearchParams({ name: q, limit: '50', hidebroken: 'true', order: 'votes', reverse: 'true' });
  if (land) p.set('countrycode', land);
  let liste, fehler;
  for (const base of RADIO_APIS) {
    try {
      const r = await fetch(`${base}/json/stations/search?${p}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(7000) });
      if (r.ok) { liste = await r.json(); break; }
    } catch (e) { fehler = e; }
  }
  if (!liste) throw new Error('Radio-Verzeichnis nicht erreichbar' + (fehler ? '' : ''));
  const gut = s => /MP3|AAC/i.test(s.codec || '') ? 0 : 1;
  return liste
    .filter(s => s.url_resolved && s.hls !== 1 && !/\.m3u8(\?|$)/i.test(s.url_resolved))
    .map(s => ({
      id: s.stationuuid, name: String(s.name || '').trim(), url: s.url_resolved, codec: s.codec,
      bitrate: s.bitrate, land: s.countrycode, favicon: s.favicon || '', tags: s.tags || '',
    }))
    .sort((a, b) => gut(a) - gut(b));
}

async function startSenderLaden() {
  if (daten.startSenderGeladen || daten.favoriten.length) return;
  let ok = 0;
  for (const s of START_SENDER) {
    try {
      const treffer = (await radioSuche(s.q, s.land))[0];
      if (treffer && !daten.favoriten.some(f => f.id === treffer.id)) { daten.favoriten.push(treffer); ok++; }
    } catch { /* später nochmal */ }
  }
  if (ok) { daten.startSenderGeladen = true; daten.favTs = Date.now(); speichern(); log(`${ok} Start-Sender gespeichert.`); senden({ type: 'hallo', ...hallo() }); }
}

async function boxenSuchen() {
  const found = await ssdp([], 3000);
  const neu = [];
  await Promise.all([...found.keys()].map(async ip => {
    try {
      await st(ip, '/info');
      if (!daten.boxen.some(b => b.ip === ip)) { daten.boxen.push({ ip }); neu.push(ip); }
    } catch { /* keine SoundTouch */ }
  }));
  if (neu.length) speichern();
  return neu;
}


// ---------------------------------------------------------------- Befehle von der Online-App
const istBox = ip => daten.boxen.some(b => b.ip === ip);
function boxPruefen(ip) { if (!istBox(ip)) throw new Error('Unbekannte Box'); }

const befehle = {
  async boxen() { return Promise.all(daten.boxen.map(b => status(b.ip))); },
  async aktion({ ip, aktion, body = {} }) {
    boxPruefen(ip);
    switch (aktion) {
      case 'lautstaerke': await lautstaerke(ip, body.wert); break;
      case 'strom': if (!body.an) sollSpielen.delete(ip); await strom(ip, !!body.an); break;
      case 'taste':
        if (!/^(PLAY_PAUSE|PLAY|PAUSE|NEXT_TRACK|PREV_TRACK|MUTE|PRESET_[1-6])$/.test(body.taste || '')) throw new Error('Unbekannte Taste');
        await taste(ip, body.taste); break;
      case 'quelle': sollSpielen.delete(ip);
        if (!['AUX', 'BLUETOOTH'].includes(body.quelle)) throw new Error('Unbekannte Quelle');
        await quelle(ip, body.quelle); break;
      case 'radio': await radioSpielen(ip, body.sender); break;
      case 'stopp': sollSpielen.delete(ip); await stopp(ip); break;
      default: throw new Error('Unbekannte Aktion');
    }
    return { ok: true };
  },
  async boxHinzu({ ip }) {
    if (!istIp(ip)) throw new Error('Bitte eine gültige IP-Adresse eingeben');
    if (!istBox(ip)) { daten.boxen.push({ ip }); speichern(); }
    return { ok: true };
  },
  async boxWeg({ ip }) {
    daten.boxen = daten.boxen.filter(b => b.ip !== ip);
    speichern();
    return { ok: true };
  },
  async gruppe({ leader, boxen = [] }) {
    const ips = boxen.filter(istBox);
    if (!ips.includes(leader)) throw new Error('Bitte ein Hauptgerät wählen');
    await gruppeBilden(leader, ips);
    return { ok: true };
  },
  async gruppeAufloesen() {
    for (const b of daten.boxen) await gruppeAufloesen(b.ip).catch(() => {});
    return { ok: true };
  },
  async suchen() { return { neu: await boxenSuchen() }; },
  async autoGruppeHolen() { return daten.autoGruppe || { aktiv: false, leader: '', boxen: [] }; },
  async autoGruppeSetzen({ aktiv, leader, boxen = [] }) {
    if (aktiv) {
      const ips = boxen.filter(istBox);
      if (!istBox(leader)) throw new Error('Bitte eine Hauptbox wählen');
      if (ips.filter(i => i !== leader).length < 1) throw new Error('Bitte mindestens eine weitere Box anhaken');
      daten.autoGruppe = { aktiv: true, leader, boxen: [...new Set([leader, ...ips])] };
      wachter.letzterStand = null;
    } else {
      daten.autoGruppe = { ...(daten.autoGruppe || {}), aktiv: false };
    }
    speichern();
    return daten.autoGruppe;
  },
};

// ---------------------------------------------------------------- Verbindung zur Online-App
let ws = null;
let wartezeit = 2000;
const hallo = () => ({
  filiale: cfg.filiale, version: VERSION,
  favoriten: daten.favoriten, favTs: daten.favTs || (daten.favoriten.length ? 1 : 0),
  zugaenge: daten.zugaenge, zugTs: daten.zugTs || 0,
});
function senden(obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }

function verbinden() {
  const url = cfg.server.replace(/^http/i, 'ws').replace(/\/+$/, '') + '/bruecke?key=' + encodeURIComponent(cfg.schluessel);
  let offen = false;
  try { ws = new WebSocket(url); } catch (e) { log('Verbindungsfehler:', e.message); return neuVerbinden(); }
  ws.addEventListener('open', () => {
    offen = true;
    wartezeit = 2000;
    log(`Mit ${cfg.server} verbunden – Filiale „${cfg.filiale}“ ist online.`);
    senden({ type: 'hallo', ...hallo() });
  });
  ws.addEventListener('message', async ev => {
    let m;
    try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString()); } catch { return; }
    if (m.type === 'favoriten') {
      if (Array.isArray(m.liste) && Number(m.ts) >= (daten.favTs || 0)) { daten.favoriten = m.liste; daten.favTs = Number(m.ts); speichern(); }
      return;
    }
    if (m.type === 'zugaenge') {
      if (Array.isArray(m.liste) && Number(m.ts) >= (daten.zugTs || 0)) { daten.zugaenge = m.liste; daten.zugTs = Number(m.ts); speichern(); }
      return;
    }
    if (!m.id || !befehle[m.cmd]) return;
    try { senden({ id: m.id, ok: true, data: await befehle[m.cmd](m.args || {}) }); }
    catch (e) { senden({ id: m.id, ok: false, error: e.message }); }
  });
  ws.addEventListener('close', ev => {
    if (offen) log('Verbindung getrennt' + (ev.code === 4002 ? ' (andere Brücke mit gleichem Filialnamen hat übernommen)' : '') + '.');
    else if (ev.code === 1006) log('Online-App nicht erreichbar oder Schlüssel falsch – neuer Versuch …');
    neuVerbinden();
  });
  ws.addEventListener('error', () => {});
}
let timer;
function neuVerbinden() {
  clearTimeout(timer);
  timer = setTimeout(verbinden, wartezeit);
  wartezeit = Math.min(wartezeit * 2, 60000);
}
// Lebenszeichen: hält die Verbindung und den Render-Server wach
setInterval(() => senden({ type: 'ping' }), 30000);
setInterval(() => { if (cfg.server) fetch(cfg.server.replace(/\/+$/, '') + '/ping', { signal: AbortSignal.timeout(20000) }).catch(() => {}); }, 10 * 60e3);

// ---------------------------------------------------------------- Auto-Gruppe
// Hauptbox an -> alle anderen mit einschalten und synchron koppeln; Hauptbox aus -> alle aus.
const wachter = { letzterStand: null, beschaeftigt: false };
const warte = ms => new Promise(r => setTimeout(r, ms));
async function boxStandby(ip) { return istStandby(ip).catch(() => null); }
async function alleEinschalten(ag) {
  const andere = ag.boxen.filter(i => i !== ag.leader && istBox(i));
  await warte(2500); // Hauptbox erst hochfahren lassen
  const z = await st(ag.leader, '/getZone').catch(() => '');
  const drin = allTags(z, 'member').map(m => ipAttr(m.attrs));
  if (!andere.every(i => drin.includes(i))) {
    await gruppeBilden(ag.leader, ag.boxen);
    log(`Auto-Gruppe: ${andere.length} Box(en) mit der Hauptbox gekoppelt.`);
  }
  await warte(4000);
  // Boxen, die trotz Gruppe noch schlafen: einschalten und neu dazunehmen
  for (const ip of andere) {
    if (await boxStandby(ip) === true) {
      await taste(ip, 'POWER').catch(() => {});
      await warte(1500);
      const mm = await getMac(ag.leader);
      await st(ag.leader, '/addZoneSlave', `<zone master="${mm}" senderIPAddress="${ag.leader}"><member ipaddress="${ip}">${await getMac(ip)}</member></zone>`).catch(() => {});
    }
  }
}
async function alleAusschalten(ag) {
  await warte(3000); // meist schaltet die Gruppe von selbst mit aus
  for (const ip of ag.boxen.filter(i => i !== ag.leader && istBox(i))) {
    if (await boxStandby(ip) === false) await taste(ip, 'POWER').catch(() => {});
  }
  log('Auto-Gruppe: alle Boxen ausgeschaltet.');
}
setInterval(async () => {
  const ag = daten.autoGruppe;
  if (!ag || !ag.aktiv || !istBox(ag.leader) || wachter.beschaeftigt) return;
  const standby = await boxStandby(ag.leader);
  if (standby === null) return; // Hauptbox nicht erreichbar
  const vorher = wachter.letzterStand;
  wachter.letzterStand = standby;
  if (vorher === null || vorher === standby) return;
  wachter.beschaeftigt = true;
  try {
    if (!standby) { log('Auto-Gruppe: Hauptbox eingeschaltet.'); await alleEinschalten(ag); }
    else await alleAusschalten(ag);
  } catch (e) { log('Auto-Gruppe Fehler:', e.message); }
  finally { wachter.beschaeftigt = false; }
}, 3000);

// ---------------------------------------------------------------- Radio-Wächter
// Bleibt eine Box mit Radio ungewollt stehen, startet die Brücke den Sender neu.
// Nicht neu gestartet wird bei: Standby, Pause, anderer Quelle (AUX, Bluetooth, Spotify, Presets …).
const RADIO_QUELLEN = ['UPNP', 'STORED_MUSIC', 'INVALID_SOURCE', ''];
let waechterLaeuft = false;
setInterval(async () => {
  if (waechterLaeuft || !sollSpielen.size) return;
  waechterLaeuft = true;
  try {
    for (const [ip, info] of [...sollSpielen]) {
      if (!istBox(ip)) { sollSpielen.delete(ip); continue; }
      const np = await st(ip, '/now_playing').catch(() => null);
      if (!np) continue; // Box gerade nicht erreichbar
      const quelle = attr(np, 'nowPlaying', 'source');
      const stand = tag(np, 'playStatus');
      if (quelle === 'STANDBY' || !RADIO_QUELLEN.includes(quelle)) { sollSpielen.delete(ip); continue; }
      const steht = stand === 'STOP_STATE' || quelle === 'INVALID_SOURCE';
      if (!steht || Date.now() - info.seit < 20000) continue;
      info.neustarts = info.neustarts.filter(t => Date.now() - t < 10 * 60e3);
      if (info.neustarts.length >= 5) { log(`Radio auf ${ip} bleibt stehen – gebe nach 5 Versuchen auf.`); sollSpielen.delete(ip); continue; }
      log(`Radio auf ${ip} ist stehen geblieben – starte „${info.sender.name}“ neu.`);
      const n = [...info.neustarts, Date.now()];
      try { await radioSpielen(ip, info.sender); } catch (e) { log('Neustart fehlgeschlagen:', e.message); }
      const neu = sollSpielen.get(ip);
      if (neu) neu.neustarts = n;
    }
  } finally { waechterLaeuft = false; }
}, 10000);

// ---------------------------------------------------------------- Ersteinrichtung
async function fragen() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const frage = (t, d) => new Promise(r => rl.question(d ? `${t} [${d}]: ` : `${t}: `, a => r(a.trim() || d || '')));
  console.log('\n  Ersteinrichtung der SoundTouch-Brücke\n  -------------------------------------\n');
  let server = cfg.server || '';
  while (!/^https?:\/\/\S+$/i.test(server)) server = await frage('  Adresse der Online-App (z. B. https://soundtouch-app.onrender.com)');
  let schluessel = cfg.schluessel || '';
  while (!schluessel) schluessel = await frage('  Brücken-Schlüssel (BRIDGE_KEY aus Render)');
  let filiale = '';
  while (!filiale) filiale = await frage('  Name dieser Filiale (Haupt oder Grünwaldkopf)', 'Haupt');
  rl.close();
  cfg = { server: server.replace(/\/+$/, ''), schluessel, filiale: filiale.slice(0, 40) };
  fs.writeFileSync(CFG_FILE, JSON.stringify(cfg, null, 2));
  console.log('\n  Gespeichert in einstellungen.json. Ändern: Datei löschen und neu starten.\n');
}

// ---------------------------------------------------------------- Start
(async () => {
  if (!cfg.server || !cfg.schluessel || !cfg.filiale) await fragen();

  // Alte daten.json (Version 1/3) übernehmen: nur Boxen dieser Filiale
  if (daten.boxen.some(b => b.filiale)) {
    const eigene = daten.boxen.filter(b => b.filiale === cfg.filiale);
    daten.boxen = (eigene.length ? eigene : daten.boxen).map(b => ({ ip: b.ip }));
    delete daten.filialen;
    speichern();
  }

  // kleiner HTTP-Server nur für die Radio-Streams (die Boxen holen sie hier ab)
  http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname === '/stream') return proxyStream(req, res, u.searchParams.get('u') || '', u.searchParams.get('m') || 'audio/mpeg');
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`SoundTouch-Brücke „${cfg.filiale}“ läuft. Bedienung über ${cfg.server}`);
  }).listen(PORT, '0.0.0.0', () => {
    console.log(`\n  SoundTouch-Brücke läuft – Filiale „${cfg.filiale}“`);
    console.log(`  App: ${cfg.server}`);
    console.log(`  Boxen eingetragen: ${daten.boxen.length}${daten.boxen.length ? '' : ' (in der App unter Einstellungen → Boxen suchen)'}`);
    console.log('\n  Dieses Fenster offen lassen. Beenden mit Strg+C.\n');
    verbinden();
    startSenderLaden().catch(() => {});
  }).on('error', e => {
    console.error(e.code === 'EADDRINUSE' ? `\n  Port ${PORT} ist belegt – läuft die Brücke oder das alte Programm schon? Bitte das andere Fenster schließen.\n` : e.message);
    process.exit(1);
  });
})();
