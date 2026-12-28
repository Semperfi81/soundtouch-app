'use strict';
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

let boxen = [];
let favoriten = [];
let filialen = [];
let filiale = localStorage.getItem('filiale') || '';
let ziel = localStorage.getItem('ziel') || '';
let ich = { name: '', admin: false };
const ziehen = new Map(); // ip -> Zeitpunkt, bis zu dem Polling den Regler nicht überschreibt

// ---------------------------------------------------------------- Helfer
class NichtAngemeldet extends Error {}
async function api(p, { method = 'GET', body } = {}) {
  const r = await fetch('/api' + p, {
    method, credentials: 'same-origin', body: body ? JSON.stringify(body) : undefined,
    headers: body ? { 'Content-Type': 'application/json' } : {},
  });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && !p.startsWith('/login')) { zeigeLogin(); throw new NichtAngemeldet('Bitte anmelden'); }
  if (!r.ok) throw new Error(j.error || 'Fehler ' + r.status);
  return j;
}
const fp = p => `/f/${encodeURIComponent(filiale)}${p}`;

let toastTimer;
function toast(text, fehler = false) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.toggle('fehler', fehler);
  t.classList.add('zeigen');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('zeigen'), fehler ? 4500 : 2200);
}
async function aktion(fn, ok) {
  try { await fn(); if (ok) toast(ok); setTimeout(laden, 600); }
  catch (e) { if (!(e instanceof NichtAngemeldet)) toast(e.message, true); }
}
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const boxName = ip => (boxen.find(b => b.ip === ip) || {}).name || ip;
const leaderVon = b => (b.role === 'follower' && b.masterIp) ? b.masterIp : b.ip;
const filialeOnline = () => (filialen.find(f => f.name === filiale) || {}).online;

function senderBild(s) {
  return s.favicon
    ? `<img src="${esc(s.favicon)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.outerHTML='<div class=initial>📻</div>'">`
    : `<div class="initial">${esc((s.name || '?').trim()[0] || '📻')}</div>`;
}

// ---------------------------------------------------------------- Login
function zeigeLogin() {
  $('#login').hidden = false;
  setTimeout(() => $('#pin').focus(), 50);
}
$('#login-form').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    await api('/login', { method: 'POST', body: { pin: $('#pin').value } });
    $('#pin').value = '';
    $('#login').hidden = true;
    start();
  } catch (x) { toast(x.message, true); $('#pin').select(); }
});
$('#abmelden').addEventListener('click', async () => {
  try { await api('/logout', { method: 'POST', body: {} }); } catch { /* egal */ }
  zeigeLogin();
});

// ---------------------------------------------------------------- Tabs
$$('nav button').forEach(btn => btn.addEventListener('click', () => zeigeTab(btn.dataset.tab)));
function zeigeTab(name) {
  $$('nav button').forEach(b => b.classList.toggle('aktiv', b.dataset.tab === name));
  $$('.tab').forEach(t => t.classList.toggle('aktiv', t.id === 'tab-' + name));
  if (name === 'gruppe') renderGruppe();
  if (name === 'einst') renderEinst();
  window.scrollTo(0, 0);
}

// ---------------------------------------------------------------- Filialen
async function ladeFilialen() {
  filialen = await api('/filialen');
  if (!filialen.some(f => f.name === filiale)) filiale = (filialen.find(f => f.online) || filialen[0] || {}).name || '';
  localStorage.setItem('filiale', filiale);
  const html = filialen.map(f => `<option value="${esc(f.name)}"${f.name === filiale ? ' selected' : ''}>${f.online ? '' : '⚠ '}${esc(f.name)}</option>`).join('');
  if ($('#filiale').innerHTML !== html) $('#filiale').innerHTML = html;
}
$('#filiale').addEventListener('change', e => {
  filiale = e.target.value;
  localStorage.setItem('filiale', filiale);
  boxen = [];
  $('#boxen-liste').innerHTML = '';
  laden().then(() => { renderGruppe(); renderEinst(); });
});

// ---------------------------------------------------------------- Laden
let ladeZaehler = 0;
async function laden() {
  try {
    if (ladeZaehler++ % 4 === 0) await ladeFilialen();
    const off = $('#offline');
    if (!filiale) { off.hidden = false; off.textContent = 'Noch keine Filiale verbunden. Bitte die Brücke auf einem PC in der Filiale starten.'; return; }
    if (!filialeOnline()) {
      off.hidden = false;
      off.innerHTML = `<b>${esc(filiale)} ist offline.</b><br>Der PC mit der Brücke ist aus, schläft oder hat kein Internet.`;
      boxen = []; renderBoxen(); renderZiel();
      return;
    }
    off.hidden = true;
    boxen = await api(fp('/boxen'));
    renderBoxen();
    renderZiel();
  } catch (e) {
    if (!(e instanceof NichtAngemeldet)) toast(e.message, true);
  }
}
// Aktualisieren: holt die neueste App-Version und lädt alles neu
async function appNeuLaden() {
  $('#aktualisieren').classList.add('dreht');
  try {
    const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null;
    if (reg) await reg.update().catch(() => {});
    if (window.caches) for (const k of await caches.keys()) await caches.delete(k);
  } catch { /* egal */ }
  location.reload();
}
$('#aktualisieren').addEventListener('click', appNeuLaden);
$('#neue-version').addEventListener('click', appNeuLaden);
setInterval(() => { if (!document.hidden && $('#login').hidden) laden(); }, 4000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && $('#login').hidden) { ladeZaehler = 0; laden(); } });

// ---------------------------------------------------------------- Boxen
function renderBoxen() {
  const liste = $('#boxen-liste');
  $('#boxen-leer').hidden = boxen.length > 0 || !filialeOnline();
  const vorhanden = new Map($$('#boxen-liste .box').map(el => [el.dataset.ip, el]));
  boxen.forEach((b, i) => {
    let el = vorhanden.get(b.ip);
    if (!el) el = neueBoxKarte(b.ip);
    vorhanden.delete(b.ip);
    if (liste.children[i] !== el) liste.insertBefore(el, liste.children[i] || null);
    aktualisiereBox(el, b);
  });
  vorhanden.forEach(el => el.remove());
}

function neueBoxKarte(ip) {
  const el = $('#tpl-box').content.firstElementChild.cloneNode(true);
  el.dataset.ip = ip;
  const regler = el.querySelector('input[type=range]');
  let sendeTimer;
  const senden = () => api(fp(`/boxen/${ip}/lautstaerke`), { method: 'POST', body: { wert: Number(regler.value) } })
    .catch(e => { if (!(e instanceof NichtAngemeldet)) toast(e.message, true); });
  regler.addEventListener('input', () => {
    el.querySelector('.wert').textContent = regler.value;
    ziehen.set(ip, Date.now() + 3500);
    clearTimeout(sendeTimer);
    sendeTimer = setTimeout(senden, 150);
  });
  const schritt = d => {
    regler.value = Math.max(0, Math.min(100, Number(regler.value) + d));
    regler.dispatchEvent(new Event('input'));
  };
  el.querySelector('.leiser').addEventListener('click', () => schritt(-3));
  el.querySelector('.lauter').addEventListener('click', () => schritt(3));
  el.querySelector('.strom').addEventListener('click', () => {
    const b = boxen.find(x => x.ip === ip);
    aktion(() => api(fp(`/boxen/${ip}/strom`), { method: 'POST', body: { an: !b || b.standby } }));
  });
  el.querySelector('.pp').addEventListener('click', () => aktion(() => api(fp(`/boxen/${ip}/taste`), { method: 'POST', body: { taste: 'PLAY_PAUSE' } })));
  el.querySelectorAll('.chips button').forEach(btn => btn.addEventListener('click', () => {
    if (btn.dataset.q === 'RADIO') {
      const b = boxen.find(x => x.ip === ip);
      setzeZiel(b ? leaderVon(b) : ip);
      zeigeTab('radio');
      return;
    }
    aktion(() => api(fp(`/boxen/${ip}/quelle`), { method: 'POST', body: { quelle: btn.dataset.q } }), btn.textContent + ' gewählt');
  }));
  return el;
}

function aktualisiereBox(el, b) {
  el.classList.toggle('offline', !b.ok);
  el.classList.toggle('follower', b.role === 'follower');
  el.querySelector('.name').textContent = b.ok ? b.name : b.ip;
  el.querySelector('.typ').textContent = b.ok ? `${b.type} · ${b.ip}` : 'nicht erreichbar';
  const rolle = el.querySelector('.rolle');
  rolle.className = 'rolle ' + (b.role || '');
  rolle.textContent = b.role === 'leader' ? 'Leader' : b.role === 'follower' ? 'Follower' : '';
  el.querySelector('.strom').classList.toggle('an', b.ok && !b.standby);
  el.querySelectorAll('button, input').forEach(x => { x.disabled = !b.ok; });

  let titel = '', unter = '';
  if (!b.ok) { titel = 'Box nicht erreichbar'; unter = 'Strom und WLAN prüfen'; }
  else if (b.standby) { titel = 'Standby'; }
  else if (b.role === 'follower') { titel = b.title || 'Spielt mit'; unter = 'in Gruppe mit ' + boxName(b.masterIp); }
  else if (b.source === 'AUX') { titel = 'AUX-Eingang'; }
  else if (b.source === 'BLUETOOTH') { titel = 'Bluetooth'; unter = b.title || ''; }
  else { titel = b.title || (b.source || 'Bereit'); unter = b.subtitle || (b.playStatus === 'PAUSE_STATE' ? 'Pausiert' : ''); }
  el.querySelector('.titel').textContent = titel;
  el.querySelector('.untertitel').textContent = unter;
  const cover = el.querySelector('.cover');
  if (b.ok && b.art && !b.standby && /^https:/.test(b.art)) { cover.style.backgroundImage = `url("${b.art.replace(/"/g, '')}")`; cover.textContent = ''; }
  else { cover.style.backgroundImage = ''; cover.textContent = b.standby ? '⏻' : b.source === 'AUX' ? '🔌' : b.source === 'BLUETOOTH' ? '🔷' : '🎵'; }
  el.querySelectorAll('.chips button').forEach(btn => btn.classList.toggle('aktiv',
    b.ok && !b.standby && (btn.dataset.q === b.source || (btn.dataset.q === 'RADIO' && !['AUX', 'BLUETOOTH'].includes(b.source)))));

  if (b.ok && !(ziehen.get(b.ip) > Date.now())) {
    el.querySelector('input[type=range]').value = b.volume;
    el.querySelector('.wert').textContent = b.volume;
  }
}

// ---------------------------------------------------------------- Radio
function setzeZiel(ip) { ziel = ip; localStorage.setItem('ziel', ip); renderZiel(); }
function renderZiel() {
  const sel = $('#ziel');
  const optionen = boxen.filter(b => b.ok && b.role !== 'follower').map(b => {
    const mit = b.role === 'leader' ? boxen.filter(x => x.role === 'follower' && x.masterIp === b.ip).map(x => x.name) : [];
    return { ip: b.ip, text: mit.length ? `${b.name} + ${mit.join(' + ')} (Gruppe)` : b.name };
  });
  if (!optionen.some(o => o.ip === ziel)) ziel = optionen[0] ? optionen[0].ip : '';
  const html = optionen.map(o => `<option value="${esc(o.ip)}"${o.ip === ziel ? ' selected' : ''}>${esc(o.text)}</option>`).join('')
    || '<option value="">Keine Box erreichbar</option>';
  if (sel.innerHTML !== html) sel.innerHTML = html;
}
$('#ziel').addEventListener('change', e => setzeZiel(e.target.value));

function spiele(sender) {
  if (!ziel) return toast('Keine Box erreichbar', true);
  toast(`Starte ${sender.name} …`);
  aktion(() => api(fp(`/boxen/${ziel}/radio`), { method: 'POST', body: { sender } }), `${sender.name} läuft auf ${boxName(ziel)}`);
}

async function ladeFavoriten() {
  try { favoriten = await api('/favoriten'); renderFavoriten(); }
  catch (e) { if (!(e instanceof NichtAngemeldet)) toast(e.message, true); }
}
function renderFavoriten() {
  $('#fav-leer').hidden = favoriten.length > 0;
  $('#favoriten').innerHTML = favoriten.map((s, i) => `
    <button class="sender" data-i="${i}">
      ${senderBild(s)}<span class="sname">${esc(s.name)}</span>
      <span class="weg" data-weg="${esc(s.id)}" role="button" aria-label="Entfernen">✕</span>
    </button>`).join('');
}
$('#favoriten').addEventListener('click', e => {
  const weg = e.target.closest('[data-weg]');
  if (weg) {
    api('/favoriten/' + encodeURIComponent(weg.dataset.weg), { method: 'DELETE' })
      .then(f => { favoriten = f; renderFavoriten(); }).catch(x => toast(x.message, true));
    return;
  }
  const b = e.target.closest('.sender');
  if (!b || $('#favoriten').classList.contains('bearbeiten')) return;
  spiele(favoriten[Number(b.dataset.i)]);
});
$('#fav-bearbeiten').addEventListener('click', e => {
  const an = $('#favoriten').classList.toggle('bearbeiten');
  e.target.textContent = an ? 'Fertig' : 'Bearbeiten';
});

let treffer = [];
$('#suche').addEventListener('submit', async e => {
  e.preventDefault();
  const q = $('#suchbegriff').value.trim();
  if (!q) return;
  const box = $('#ergebnisse');
  box.innerHTML = '<p class="hinweis">Suche …</p>';
  try {
    treffer = await api(`/radiosuche?q=${encodeURIComponent(q)}&land=${$('#land').value}`);
    box.innerHTML = treffer.length ? '<div class="karte">' + treffer.map((s, i) => `
      <div class="treffer">
        ${senderBild(s)}
        <div class="info"><div>${esc(s.name)}</div><div>${esc([s.land, s.codec, s.bitrate ? s.bitrate + ' kbit/s' : '', s.tags.split(',').slice(0, 3).join(', ')].filter(Boolean).join(' · '))}</div></div>
        <button class="icon klein" data-fav="${i}" aria-label="Zu Favoriten">${favoriten.some(f => f.id === s.id) ? '★' : '☆'}</button>
        <button class="icon klein" data-play="${i}" aria-label="Abspielen">▶</button>
      </div>`).join('') + '</div>'
      : '<p class="hinweis">Nichts gefunden. Anderen Namen oder „Alle“ Länder probieren.</p>';
  } catch (x) { box.innerHTML = ''; if (!(x instanceof NichtAngemeldet)) toast(x.message, true); }
});
$('#ergebnisse').addEventListener('click', async e => {
  const p = e.target.closest('[data-play]');
  if (p) return spiele(treffer[Number(p.dataset.play)]);
  const f = e.target.closest('[data-fav]');
  if (f) {
    try {
      favoriten = await api('/favoriten', { method: 'POST', body: { sender: treffer[Number(f.dataset.fav)] } });
      f.textContent = '★';
      renderFavoriten();
      toast('Zu Favoriten hinzugefügt');
    } catch (x) { toast(x.message, true); }
  }
});

// Spotify-App öffnen: Android über Intent (mit Rückfall auf Play Store/Web), iPhone über spotify://,
// am PC die Spotify-Webseite bzw. Desktop-App.
$('#spotify-knopf').addEventListener('click', e => {
  const ua = navigator.userAgent;
  const android = /Android/i.test(ua);
  const ios = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  e.preventDefault();
  if (!android && !ios) {
    // PC: Spotify-App für Windows/Mac öffnen; ist sie nicht installiert, die Download-Seite zeigen
    let weg = false;
    const merken = () => { weg = true; };
    window.addEventListener('blur', merken, { once: true });
    location.href = 'spotify:';
    setTimeout(() => {
      window.removeEventListener('blur', merken);
      if (!weg && !document.hidden) window.open('https://www.spotify.com/download', '_blank');
    }, 2000);
    return;
  }
  if (android) {
    location.href = 'intent://open#Intent;scheme=spotify;package=com.spotify.music;'
      + 'S.browser_fallback_url=' + encodeURIComponent('https://www.spotify.com') + ';end';
    return;
  }
  const weg = Date.now();
  location.href = 'spotify://';
  // Ist die App nicht installiert, bleibt die Seite sichtbar → Webseite öffnen
  setTimeout(() => { if (!document.hidden && Date.now() - weg < 2500) window.open('https://www.spotify.com', '_blank'); }, 1500);
});

// ---------------------------------------------------------------- Gruppe
let autoGruppe = null;
async function ladeAutoGruppe() {
  autoGruppe = null;
  $('#auto-aktiv').checked = false;
  $('#auto-status').textContent = '';
  if (!filialeOnline()) return;
  try {
    autoGruppe = await api(fp('/autogruppe'));
    $('#auto-aktiv').checked = !!autoGruppe.aktiv;
    if (autoGruppe.aktiv && !boxen.some(b => b.role)) {
      $$('#gruppe-liste input[type=checkbox]').forEach(x => { x.checked = autoGruppe.boxen.includes(x.value); });
      $$('#gruppe-liste input[name=leader]').forEach(x => { x.checked = x.value === autoGruppe.leader; });
    }
    $('#auto-status').textContent = autoGruppe.aktiv
      ? `Aktiv: ${boxName(autoGruppe.leader)} schaltet ${autoGruppe.boxen.filter(i => i !== autoGruppe.leader).map(boxName).join(', ')} mit.`
      : 'Aus.';
  } catch (e) { if (!(e instanceof NichtAngemeldet)) $('#auto-status').textContent = e.message; }
}
$('#auto-aktiv').addEventListener('change', async e => {
  const aktiv = e.target.checked;
  const boxenIps = $$('#gruppe-liste input[type=checkbox]:checked').map(x => x.value);
  const leader = ($('#gruppe-liste input[name=leader]:checked') || {}).value;
  try {
    await api(fp('/autogruppe'), { method: 'POST', body: { aktiv, leader, boxen: boxenIps } });
    toast(aktiv ? 'Automatik eingeschaltet' : 'Automatik ausgeschaltet');
  } catch (x) { e.target.checked = !aktiv; if (!(x instanceof NichtAngemeldet)) toast(x.message, true); }
  ladeAutoGruppe();
});

function renderGruppe() {
  ladeAutoGruppe();
  const ok = boxen.filter(b => b.ok);
  const aktuellerLeader = (ok.find(b => b.role === 'leader') || ok[0] || {}).ip;
  $('#gruppe-liste').innerHTML = ok.map(b => `
    <div class="gzeile">
      <label><input type="checkbox" value="${esc(b.ip)}" ${b.role ? 'checked' : ''}> ${esc(b.name)}</label>
      <label class="lead"><input type="radio" name="leader" value="${esc(b.ip)}" ${b.ip === aktuellerLeader ? 'checked' : ''}> Leader</label>
    </div>`).join('') || '<p class="hinweis">Keine Box erreichbar.</p>';
  const leader = ok.find(b => b.role === 'leader');
  $('#gruppe-status').textContent = leader
    ? `Aktive Gruppe: ${leader.name} (Leader) + ${ok.filter(b => b.role === 'follower').map(b => b.name).join(', ')}`
    : 'Zurzeit keine Gruppe aktiv – jede Box spielt für sich.';
}
$('#gruppe-bilden').addEventListener('click', () => {
  const ips = $$('#gruppe-liste input[type=checkbox]:checked').map(x => x.value);
  const leader = ($('#gruppe-liste input[name=leader]:checked') || {}).value;
  if (ips.length < 2) return toast('Bitte mindestens zwei Boxen anhaken', true);
  if (!ips.includes(leader)) ips.push(leader);
  aktion(async () => { await api(fp('/gruppe'), { method: 'POST', body: { leader, boxen: ips } }); setzeZiel(leader); await laden(); renderGruppe(); }, 'Gruppe gebildet');
});
$('#gruppe-aufloesen').addEventListener('click', () => {
  aktion(async () => { await api(fp('/gruppe'), { method: 'DELETE', body: {} }); await laden(); renderGruppe(); }, 'Gruppe aufgelöst');
});

// ---------------------------------------------------------------- Einstellungen
async function ladeIch() {
  try { ich = await api('/ich'); } catch { /* egal */ }
  $('#ich').textContent = ich.admin ? 'Angemeldet mit dem Chef-PIN.' : ich.name ? `Angemeldet als ${ich.name}.` : '';
  $('#zugaenge-bereich').hidden = !ich.admin;
  if (ich.admin) ladeZugaenge();
}
async function ladeZugaenge() {
  try {
    const liste = await api('/zugaenge');
    $('#zugaenge').innerHTML = liste.map(z => `
      <div class="ezeile">
        <div class="info"><div>${esc(z.name)}</div><div>eigener PIN</div></div>
        <button class="klein rot" data-zweg="${esc(z.id)}" data-name="${esc(z.name)}">Löschen</button>
      </div>`).join('') || '<p class="hinweis">Noch keine Zugänge – nur der Chef-PIN funktioniert.</p>';
  } catch (e) { if (!(e instanceof NichtAngemeldet)) toast(e.message, true); }
}
$('#zugaenge').addEventListener('click', async e => {
  const b = e.target.closest('[data-zweg]');
  if (!b || !confirm(`Zugang von ${b.dataset.name} löschen?`)) return;
  try { await api('/zugaenge/' + encodeURIComponent(b.dataset.zweg), { method: 'DELETE' }); ladeZugaenge(); toast('Zugang gelöscht'); }
  catch (x) { toast(x.message, true); }
});
$('#zugang-neu').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    await api('/zugaenge', { method: 'POST', body: { name: $('#zugang-name').value, pin: $('#zugang-pin').value } });
    toast(`Zugang für ${$('#zugang-name').value.trim()} angelegt`);
    $('#zugang-name').value = ''; $('#zugang-pin').value = '';
    ladeZugaenge();
  } catch (x) { toast(x.message, true); }
});

function renderEinst() {
  ladeIch();
  $('#einst-filialen').innerHTML = filialen.map(f => `
    <div class="ezeile">
      <div class="info"><div><span class="punkt${f.online ? ' an' : ''}"></span>${esc(f.name)}${f.name === filiale ? ' ✓' : ''}</div>
      <div>${f.online ? 'online' : 'offline'}</div></div>
    </div>`).join('') || '<p class="hinweis">Noch keine Filiale verbunden.</p>';
  $('#einst-boxen-titel').textContent = 'Boxen in ' + (filiale || '–');
  $('#einst-boxen').innerHTML = boxen.map(b => `
    <div class="ezeile">
      <div class="info"><div>${esc(b.ok ? b.name : b.ip)}</div><div>${esc(b.ip)} · ${b.ok ? esc(b.type) : 'nicht erreichbar'}</div></div>
      <button class="klein rot" data-entfernen="${esc(b.ip)}">Entfernen</button>
    </div>`).join('') || `<p class="hinweis">${filialeOnline() ? 'Keine Boxen eingetragen.' : 'Filiale ist offline.'}</p>`;
}
$('#einst-boxen').addEventListener('click', e => {
  const b = e.target.closest('[data-entfernen]');
  if (!b || !confirm(`Box ${b.dataset.entfernen} aus der Liste entfernen?`)) return;
  aktion(async () => { await api(fp('/boxen/' + b.dataset.entfernen), { method: 'DELETE' }); await laden(); renderEinst(); }, 'Entfernt');
});
$('#boxen-suchen').addEventListener('click', async e => {
  e.target.disabled = true; e.target.textContent = 'Suche läuft …';
  try {
    const r = await api(fp('/suchen'), { method: 'POST', body: {} });
    toast(r.neu.length ? `${r.neu.length} neue Box(en) gefunden` : 'Keine neuen Boxen gefunden');
    await laden(); renderEinst();
  } catch (x) { if (!(x instanceof NichtAngemeldet)) toast(x.message, true); }
  e.target.disabled = false; e.target.textContent = 'Boxen automatisch suchen';
});
$('#box-neu').addEventListener('submit', e => {
  e.preventDefault();
  const ip = $('#box-ip').value.trim();
  aktion(async () => { await api(fp('/boxen'), { method: 'POST', body: { ip } }); $('#box-ip').value = ''; await laden(); renderEinst(); }, 'Box hinzugefügt');
});

// ---------------------------------------------------------------- Start
function start() {
  ladeIch();
  ladeZaehler = 0;
  laden();
  ladeFavoriten();
}
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').then(reg => {
    // Neue Version gefunden → Hinweis zeigen
    reg.addEventListener('updatefound', () => {
      const neu = reg.installing;
      if (neu) neu.addEventListener('statechange', () => {
        if (neu.state === 'installed' && navigator.serviceWorker.controller) $('#neue-version').hidden = false;
      });
    });
    // Beim Zurückkehren in die App nach Updates schauen (höchstens alle 10 Minuten)
    let zuletztGeprueft = Date.now();
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && Date.now() - zuletztGeprueft > 10 * 60e3) { zuletztGeprueft = Date.now(); reg.update().catch(() => {}); }
    });
  }).catch(() => {});
}
start();
