(function () {
  'use strict';

  const SETTINGS_KEY = 'rc_alert_settings';
  const SEEN_KEY = 'rc_alert_seen_ids';
  const HISTORY_KEY = 'rc_alert_history';
  const SYNC_KEY = 'rc_alert_last_sync';
  const STATUS_LABELS = {
    nouveau: 'Nouveau',
    en_attente: 'En attente',
    pris_en_charge: 'Pris en charge',
    equipe_mobilisee: 'Equipe mobilisee',
    en_intervention: 'En intervention',
    resolu: 'Resolu',
    annule: 'Annule',
    traite: 'Resolu'
  };

  let queue = [];
  let activeAlert = null;
  let audioContext = null;
  let sirenTimer = null;
  let channel = null;
  let reconnectTimer = null;
  let isConnecting = false;
  let reportsCache = [];
  let pushSubscription = null;
  let audioErrorReported = false;
  const reminderTimers = new Map();

  function defaults() {
    return {
      enabled: true,
      repeatSeconds: 12,
      volume: 0.7,
      reminders: [60, 180, 300],
      levels: ['faible', 'moyen', 'eleve'],
      teams: ['Equipe Alpha', 'Equipe Bravo', 'Equipe Sanitaire'],
      vapidPublicKey: ''
    };
  }

  function getSettings() {
    try { return Object.assign(defaults(), JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')); }
    catch (_) { return defaults(); }
  }

  function saveSettings(settings) {
    localSettings = settings;
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  }

  let localSettings = getSettings();

  function getSeen() {
    try { return JSON.parse(localStorage.getItem(SEEN_KEY) || '[]'); } catch (_) { return []; }
  }

  function markSeen(id) {
    const seen = getSeen().filter(x => x !== id);
    seen.unshift(id);
    localStorage.setItem(SEEN_KEY, JSON.stringify(seen.slice(0, 500)));
  }

  function hasSeen(id) { return getSeen().includes(id); }

  function getHistory() {
    try { return JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]'); } catch (_) { return []; }
  }

  function addHistory(entry) {
    const history = getHistory();
    history.unshift(entry);
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(0, 100)));
  }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, ch =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }

  function normalizeStatus(report) {
    if (!report) return 'nouveau';
    if (report.status === 'traite' || report.status === 'resolu') return 'resolu';
    return STATUS_LABELS[report.status] ? report.status : 'nouveau';
  }

  function isResolved(report) {
    return normalizeStatus(report) === 'resolu' || normalizeStatus(report) === 'annule';
  }

  function ensurePopup() {
    if (document.getElementById('alertPopupOverlay')) return;
    const overlay = document.createElement('div');
    overlay.id = 'alertPopupOverlay';
    overlay.className = 'alert-overlay';
    overlay.innerHTML =
      '<div class="alert-popup" role="dialog" aria-modal="true" aria-labelledby="alertPopupTitle">' +
        '<div class="alert-popup-header"><h2 id="alertPopupTitle">Alerte d’urgence</h2><div id="alertPopupQueue" class="alert-queue"></div></div>' +
        '<div id="alertPopupBody" class="alert-popup-body"></div>' +
        '<div class="alert-popup-actions">' +
          '<select id="alertTeamSelect" aria-label="Equipe mobilisee"></select>' +
          '<button type="button" class="alert-btn" id="alertMuteBtn">Couper temporairement</button>' +
          '<button type="button" class="alert-btn primary" id="alertAckBtn">Accuser reception</button>' +
          '<button type="button" class="alert-btn" id="alertNextBtn">Alerte suivante</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(overlay);
    document.getElementById('alertMuteBtn').addEventListener('click', muteTemporary);
    document.getElementById('alertAckBtn').addEventListener('click', acknowledgeCurrent);
    document.getElementById('alertNextBtn').addEventListener('click', advanceQueue);
  }

  function soundPulse() {
    if (!localSettings.enabled) return;
    try {
      if (!audioContext) audioContext = new (window.AudioContext || window.webkitAudioContext)();
      if (audioContext.state === 'suspended') {
        audioContext.resume().catch(error => console.error('Activation audio refusée par le navigateur', error));
      }
      const now = audioContext.currentTime;
      [0, 0.28, 0.56].forEach((offset, i) => {
        const osc = audioContext.createOscillator();
        const gain = audioContext.createGain();
        osc.type = i === 1 ? 'square' : 'sawtooth';
        osc.frequency.setValueAtTime(i === 1 ? 660 : 520, now + offset);
        gain.gain.setValueAtTime(localSettings.volume * 0.28, now + offset);
        gain.gain.exponentialRampToValueAtTime(0.001, now + offset + 0.22);
        osc.connect(gain).connect(audioContext.destination);
        osc.start(now + offset);
        osc.stop(now + offset + 0.23);
      });
    } catch (error) {
      if (!audioErrorReported) {
        audioErrorReported = true;
        console.error('Impossible de jouer le son d’alerte', error);
      }
    }
  }

  function startSiren() {
    stopSiren();
    if (!localSettings.enabled) return;
    soundPulse();
    sirenTimer = setInterval(soundPulse, Math.max(4, Number(localSettings.repeatSeconds) || 12) * 1000);
  }

  function stopSiren() {
    if (sirenTimer) clearInterval(sirenTimer);
    sirenTimer = null;
  }

  function muteTemporary() {
    stopSiren();
    setTimeout(() => {
      if (activeAlert && queue.length) startSiren();
    }, 30000);
  }

  async function testSound() {
    localSettings.enabled = true;
    soundPulse();
  }

  function dateText(report) {
    const d = new Date(report.timestamp);
    return isNaN(d.getTime()) ? '' : d.toLocaleDateString('fr-FR') + ' à ' + d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  }

  function levelText(report) {
    const level = String(report.level || '').toLowerCase();
    if (level.startsWith('eleve') || level.includes('urgent')) return 'Eleve';
    if (level.startsWith('moy')) return 'Moyen';
    if (level.startsWith('faib')) return 'Faible';
    return report.level || 'Non defini';
  }

  function showNext() {
    if (!queue.length) {
      activeAlert = null;
      stopSiren();
      document.getElementById('alertPopupOverlay').classList.remove('show');
      return;
    }
    activeAlert = queue[0];
    renderPopup(activeAlert);
    document.getElementById('alertPopupOverlay').classList.add('show');
    startSiren();
  }

  function advanceQueue() {
    if (queue.length < 2) return;
    queue.push(queue.shift());
    activeAlert = queue[0];
    renderPopup(activeAlert);
    document.getElementById('alertPopupOverlay').classList.add('show');
    startSiren();
  }

  function renderPopup(report) {
    ensurePopup();
    const teamSelect = document.getElementById('alertTeamSelect');
    teamSelect.innerHTML = '<option value="">Aucune equipe</option>' + localSettings.teams.map(team =>
      '<option value="' + esc(team) + '">' + esc(team) + '</option>').join('');
    document.getElementById('alertPopupQueue').textContent = queue.length + ' alerte(s) en file';
    document.getElementById('alertPopupBody').innerHTML =
      '<div class="alert-popup-grid">' +
        '<div class="alert-field"><small>Nature</small><div>' + esc(report.eventType || 'Evenement') + '</div></div>' +
        '<div class="alert-field"><small>Localisation</small><div>' + esc(report.location || report.brigade || 'Non renseignee') + '</div></div>' +
        '<div class="alert-field"><small>Date et heure</small><div>' + esc(dateText(report)) + '</div></div>' +
        '<div class="alert-field"><small>Gravite</small><div>' + esc(levelText(report)) + '</div></div>' +
        '<div class="alert-field"><small>Declarant</small><div>' + esc(report.volunteer || 'Non renseigne') + '</div></div>' +
        '<div class="alert-field"><small>Reference</small><div>' + esc(report.ref || report.id) + '</div></div>' +
      '</div>' +
      '<p class="alert-description"><strong>Description :</strong> ' + esc(report.description || 'Aucune description') + '</p>';
  }

  function enqueue(report) {
    if (!report || !report.id || hasSeen(report.id)) return;
    if (!AdminAuth.isAdmin) return;
    if (normalizeStatus(report) !== 'nouveau') return;
    if (!localSettings.enabled) return;
    markSeen(report.id);
    queue.push(report);
    addHistory({ id: report.id, type: 'Nouvelle alerte', reportRef: report.ref, timestamp: new Date().toISOString() });
    scheduleReminders(report);
    if (!activeAlert) showNext();
    renderCenter();
  }

  function scheduleReminders(report) {
    if (reminderTimers.has(report.id)) return;
    const timers = (localSettings.reminders || [60, 180, 300]).map((seconds, index) =>
      setTimeout(() => {
        const stillActive = queue.some(r => r.id === report.id);
        if (!stillActive) return;
        const labels = ['Rappel a 1 minute', 'Alerte renforcee a 3 minutes', 'Priorite elevee a 5 minutes'];
        addHistory({ id: report.id, type: labels[index] || ('Rappel a ' + seconds + ' secondes'), reportRef: report.ref, timestamp: new Date().toISOString() });
        if (activeAlert && activeAlert.id === report.id) startSiren();
        renderCenter();
      }, seconds * 1000)
    );
    reminderTimers.set(report.id, timers);
  }

  async function acknowledgeCurrent() {
    if (!activeAlert) return;
    const report = activeAlert;
    const team = document.getElementById('alertTeamSelect').value;
    try {
      if (!AdminAuth.isAdmin) throw new Error('Seul un responsable autorisé peut accuser réception.');
      await Store.transition(report.id, ['nouveau', 'en_attente'], 'pris_en_charge', team);
      addHistory({ id: report.id, type: 'Prise en charge', reportRef: report.ref, team, timestamp: new Date().toISOString() });
      queue = queue.filter(r => r.id !== report.id);
      (reminderTimers.get(report.id) || []).forEach(clearTimeout);
      reminderTimers.delete(report.id);
      activeAlert = null;
      showNext();
      await refreshReports();
    } catch (err) {
      alert(err.message || 'Impossible de prendre en charge.');
    }
  }

  async function transitionStatus(reportId, status, team, expectedStatuses) {
    try {
      if (!AdminAuth.isAdmin) throw new Error('Seul un responsable autorisé peut modifier le statut.');
      const current = reportsCache.find(r => r.id === reportId);
      const allowedFrom = expectedStatuses || (current ? [normalizeStatus(current)] : []);
      if (!allowedFrom.length) throw new Error('Le statut actuel du signalement est introuvable.');
      await Store.transition(reportId, allowedFrom, status, team);
      addHistory({ id: reportId, type: STATUS_LABELS[status] || status, reportRef: current.ref, team: team || '', timestamp: new Date().toISOString() });
      queue = queue.filter(r => r.id !== reportId);
      (reminderTimers.get(reportId) || []).forEach(clearTimeout);
      reminderTimers.delete(reportId);
      if (activeAlert && activeAlert.id === reportId) {
        activeAlert = null;
        showNext();
      }
      await refreshReports();
    } catch (err) {
      alert(err.message || 'Impossible de modifier le statut.');
    }
  }

  async function refreshReports(initial) {
    if (Store.mode === 'supabase' && !AdminAuth.isAdmin) {
      reportsCache = [];
      renderCenter();
      return;
    }
    try {
      const all = await Store.list();
      reportsCache = all.filter(r => !r.formType || r.formType === 'signalement');
      const byId = new Map(reportsCache.map(report => [report.id, report]));
      const acknowledged = new Set(['pris_en_charge', 'equipe_mobilisee', 'en_intervention', 'resolu', 'annule']);
      const removed = queue.filter(report => {
        const latest = byId.get(report.id);
        return !latest || acknowledged.has(normalizeStatus(latest));
      });
      if (removed.length) {
        const removedIds = new Set(removed.map(report => report.id));
        queue = queue.filter(report => !removedIds.has(report.id));
        removed.forEach(report => {
          (reminderTimers.get(report.id) || []).forEach(clearTimeout);
          reminderTimers.delete(report.id);
        });
        if (activeAlert && removedIds.has(activeAlert.id)) activeAlert = null;
        if (!activeAlert) showNext();
        else renderPopup(activeAlert);
      }
      const lastSync = Number(localStorage.getItem(SYNC_KEY));
      if (initial || !lastSync) {
        localStorage.setItem(SYNC_KEY, String(Date.now()));
      } else {
        reportsCache.forEach(report => {
          const createdAt = new Date(report.timestamp).getTime();
          if (Number.isFinite(createdAt) && createdAt > lastSync && normalizeStatus(report) === 'nouveau') {
            enqueue(report);
          }
        });
        localStorage.setItem(SYNC_KEY, String(Date.now()));
      }
      renderCenter();
      if (typeof window.loadDashboard === 'function') window.loadDashboard();
    } catch (error) {
      const indicator = document.getElementById('alertRealtime');
      if (indicator) {
        indicator.textContent = 'Chargement impossible: ' + (error.message || 'erreur');
        indicator.classList.remove('on');
      }
      console.error('Échec du chargement du Centre d’alerte', error);
    }
  }

  function renderCenter() {
    const root = document.getElementById('alertCenter');
    if (!root) return;
    const reports = reportsCache;
    const signals = reports.filter(r => !r.formType || r.formType === 'signalement');
    const newCount = signals.filter(r => normalizeStatus(r) === 'nouveau').length;
    const urgentCount = signals.filter(r => normalizeStatus(r) !== 'resolu' && normalizeStatus(r) !== 'annule' && /eleve|urgent|critique/i.test(String(r.level || ''))).length;
    const waitingCount = signals.filter(r => normalizeStatus(r) === 'en_attente' || normalizeStatus(r) === 'nouveau').length;
    const inProgressCount = signals.filter(r => ['pris_en_charge', 'equipe_mobilisee', 'en_intervention'].includes(normalizeStatus(r))).length;
    const resolvedCount = signals.filter(r => normalizeStatus(r) === 'resolu').length;
    const history = getHistory().slice(0, 8);
    const activeReports = signals.filter(r => !isResolved(r)).slice(0, 12);
    root.innerHTML =
      '<section class="alert-center">' +
        '<div class="alert-center-head"><h2>CENTRE D\'ALERTE ET DE COORDINATION DES INTERVENTIONS</h2><span id="alertRealtime" class="alert-realtime">Temps réel: hors ligne</span></div>' +
        '<div class="alert-kpis">' +
          '<div class="alert-kpi"><b>' + newCount + '</b><span>Nouveaux signalements</span></div>' +
          '<div class="alert-kpi"><b>' + urgentCount + '</b><span>Alertes urgentes</span></div>' +
          '<div class="alert-kpi"><b>' + waitingCount + '</b><span>En attente</span></div>' +
          '<div class="alert-kpi"><b>' + inProgressCount + '</b><span>Interventions en cours</span></div>' +
          '<div class="alert-kpi"><b>' + resolvedCount + '</b><span>Résolus</span></div>' +
        '</div>' +
        '<div class="alert-tools">' +
          '<button type="button" class="alert-btn" id="alertTestBtn">Tester le son</button>' +
          '<button type="button" class="alert-btn" id="alertPushBtn">Activer les notifications Push</button>' +
          '<button type="button" class="alert-btn" id="alertSettingsBtn">Paramètres</button>' +
          '<label class="alert-volume">Volume <input id="alertVolume" type="range" min="0" max="1" step="0.05" value="' + localSettings.volume + '"></label>' +
        '</div>' +
        '<div class="alert-teams"><h3>Equipes mobilisees</h3><div class="alert-team-list">' +
          (signals.filter(r => r.assigned_team).map(r => '<span>' + esc(r.assigned_team) + '</span>').join('') || '<span>Aucune equipe</span>') +
        '</div></div>' +
        '<div class="alert-history"><h3>Prise en charge des interventions</h3>' +
          (activeReports.map(r => {
            const status = normalizeStatus(r);
            const teamOptions = localSettings.teams.map(team => '<option value="' + esc(team) + '"' + (r.assigned_team === team ? ' selected' : '') + '>' + esc(team) + '</option>').join('');
            return '<div class="alert-history-item"><strong>' + esc(r.ref || r.id) + '</strong> · ' + esc(r.eventType || 'Evenement') +
              ' · <span>' + esc(STATUS_LABELS[status] || status) + '</span>' +
              '<div class="alert-tools"><select class="alert-team-select" data-id="' + esc(r.id) + '"><option value="">Equipe</option>' + teamOptions + '</select>' +
              '<button type="button" class="alert-btn alert-action" data-id="' + esc(r.id) + '" data-status="equipe_mobilisee">Mobiliser</button>' +
              '<button type="button" class="alert-btn alert-action" data-id="' + esc(r.id) + '" data-status="en_intervention">Demarrer</button>' +
              '<button type="button" class="alert-btn primary alert-action" data-id="' + esc(r.id) + '" data-status="resolu">Clôturer</button>' +
              '<button type="button" class="alert-btn alert-action" data-id="' + esc(r.id) + '" data-status="annule">Annuler</button></div></div>';
          }).join('') || '<div class="alert-history-item">Aucune intervention active</div>') +
        '</div>' +
        '<div class="alert-history"><h3>Historique des alertes</h3>' +
          (history.map(h => '<div class="alert-history-item"><strong>' + esc(h.type) + '</strong> · ' + esc(h.reportRef || h.id) + ' · ' + esc(new Date(h.timestamp).toLocaleString('fr-FR')) + '</div>').join('') || '<div class="alert-history-item">Aucune alerte historique</div>') +
        '</div>' +
      '</section>';
    bindCenter();
  }

  function bindCenter() {
    document.getElementById('alertTestBtn')?.addEventListener('click', testSound);
    document.getElementById('alertPushBtn')?.addEventListener('click', enablePush);
    document.getElementById('alertSettingsBtn')?.addEventListener('click', openAlertSettings);
    document.getElementById('alertVolume')?.addEventListener('input', e => {
      localSettings.volume = Number(e.target.value);
      saveSettings(localSettings);
    });
    document.querySelectorAll('.alert-action').forEach(button => {
      button.addEventListener('click', () => {
        const id = button.dataset.id;
        const select = Array.from(document.querySelectorAll('.alert-team-select')).find(el => el.dataset.id === id);
        transitionStatus(id, button.dataset.status, select ? select.value : '');
      });
    });
  }

  function openAlertSettings() {
    const current = getSettings();
    const enabled = confirm('OK = activer les alarmes, Annuler = les couper');
    const repeat = prompt('Delai de repetition du son (secondes)', String(current.repeatSeconds));
    const teams = prompt('Equipes mobilisees (separees par des virgules)', current.teams.join(', '));
    const reminders = prompt('Rappels en secondes (separes par des virgules)', current.reminders.join(', '));
    const vapid = prompt('Cle publique VAPID (laisser vide si votre serveur gere Push)', current.vapidPublicKey || '');
    saveSettings({
      enabled,
      repeatSeconds: Math.max(4, Number(repeat) || 12),
      volume: current.volume,
      teams: teams ? teams.split(',').map(v => v.trim()).filter(Boolean) : current.teams,
      reminders: reminders ? reminders.split(',').map(v => Number(v.trim())).filter(v => v > 0) : [60, 180, 300],
      levels: current.levels,
      vapidPublicKey: vapid.trim()
    });
    alert('Parametres des alertes enregistrés sur cet appareil.');
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - base64String.length % 4) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    return Uint8Array.from([...raw].map(ch => ch.charCodeAt(0)));
  }

  async function enablePush() {
    if (!AdminAuth.isAdmin) {
      alert('Connectez-vous avec un compte responsable autorisé avant d’activer Push.');
      return;
    }
    if (Store.mode !== 'supabase' || !Store.client) {
      alert('Push nécessite la synchronisation Supabase.');
      return;
    }
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      alert('Notifications Push non prises en charge par ce navigateur.');
      return;
    }
    if (!window.Notification) {
      alert('Notifications indisponibles sur cet appareil.');
      return;
    }
    if (!localSettings.vapidPublicKey) {
      alert('Configurez d\'abord la clé publique VAPID dans les paramètres Push.');
      return;
    }
    try {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        alert('Permission de notification refusee.');
        return;
      }
      const registration = await navigator.serviceWorker.ready;
      pushSubscription = await registration.pushManager.getSubscription();
      if (!pushSubscription) {
        pushSubscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(localSettings.vapidPublicKey)
        });
      }
      const { data: userData, error: userError } = await Store.client.auth.getUser();
      if (userError || !userData.user || !AdminAuth.hasAdminRole(userData.user)) {
        throw new Error('Session responsable invalide.');
      }
      const { error: saveError } = await Store.client.from('push_subscriptions').upsert({
          endpoint: pushSubscription.endpoint,
          subscription: pushSubscription.toJSON(),
          user_id: userData.user.id,
          authorized: true,
          updated_at: new Date().toISOString()
        }, { onConflict: 'endpoint' });
      if (saveError) throw saveError;
      alert('Abonnement Push enregistré.');
    } catch (err) {
      alert('Impossible d\'activer Push: ' + (err.message || err));
    }
  }

  function setupRealtime() {
    if (Store.mode !== 'supabase' || !Store.client) return;
    if (!AdminAuth.isAdmin) {
      if (channel) Store.client.removeChannel(channel);
      channel = null;
      isConnecting = false;
      return;
    }
    if (isConnecting) return;
    isConnecting = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (channel) Store.client.removeChannel(channel);
    channel = Store.client.channel('carnet-terrain-alerts')
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'signalements' }, payload => {
        const report = payload.new && payload.new.data;
        enqueue(report);
      })
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'signalements' }, () => refreshReports())
      .subscribe(status => {
        if (status === 'SUBSCRIBED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          isConnecting = false;
        }
        const el = document.getElementById('alertRealtime');
        if (!el) return;
        if (status === 'SUBSCRIBED') {
          el.textContent = 'Temps réel: connecté';
          el.classList.add('on');
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          el.textContent = 'Temps réel: reconnexion...';
          el.classList.remove('on');
          if (!reconnectTimer) reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            setupRealtime();
          }, 5000);
        }
      });
  }

  async function init() {
    ensurePopup();
    await window.adminAuthReady;
    await refreshReports(true);
    setupRealtime();
    window.addEventListener('carnet-admin-state', async event => {
      if (event.detail && event.detail.isAdmin) {
        await refreshReports(false);
      } else {
        reportsCache = [];
        queue = [];
        activeAlert = null;
        stopSiren();
        document.getElementById('alertPopupOverlay').classList.remove('show');
        renderCenter();
      }
      setupRealtime();
    });
    window.addEventListener('online', () => { refreshReports(); setupRealtime(); });
    navigator.serviceWorker?.addEventListener('message', event => {
      if (event.data && event.data.type === 'ACK_ALERT' && event.data.id) {
        transitionStatus(event.data.id, 'pris_en_charge', '', ['nouveau', 'en_attente']);
      }
    });
    const ackId = new URLSearchParams(location.search).get('ack');
    if (ackId && AdminAuth.isAdmin) {
      await transitionStatus(ackId, 'pris_en_charge', '', ['nouveau', 'en_attente']);
      history.replaceState(null, '', location.pathname + location.hash);
    }
  }

  window.AlertCenter = {
    transitionStatus,
    refreshReports,
    testSound,
    getSettings,
    saveSettings
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
