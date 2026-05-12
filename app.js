// mesh-relay-capacity — capacity model for a tiny coturn + signaling + token-server
// stack on Hetzner Cloud. Vanilla JS, no dependencies, no build step.
//
// All assumptions live in CONSTANTS below so they can be audited / forked.

'use strict';

// -------- CONSTANTS (sources documented in index.html#sources) --------

const PLANS = {
  cx22:  { vcpu: 2, ram_gb: 4, egress_tb: 20, price_eur: 3.79,
           cpu_factor: 1.0,  label: 'CX22 (shared)' },
  cx32:  { vcpu: 4, ram_gb: 8, egress_tb: 20, price_eur: 6.80,
           cpu_factor: 1.0,  label: 'CX32 (shared)' },
  cpx22: { vcpu: 2, ram_gb: 4, egress_tb: 20, price_eur: 5.99,
           cpu_factor: 1.6,  label: 'CPX22 (dedicated AMD)' },
};

// Per-session, per-direction bitrate (kbps). Relay cost is 2x (both directions
// transit the VPS). Lower-bound conservative numbers.
const KBPS_PER_DIR = {
  text:    3,      // Yjs awareness + small CRDT ops
  audio:   40,     // Opus voice
  video:   400,    // 360p-ish, modest motion
  videohd: 1500,   // 720p / 1080p
};

// coturn handles ~3,000–6,000 concurrent TURN allocations per vCPU.
// We use 4500 as midpoint, adjusted for dedicated cores.
const TURN_ALLOCS_PER_VCPU = 4500;
// STUN-only is far cheaper (~tens of thousands per vCPU); we don't model
// STUN separately since the non-relayed flow doesn't cost the VPS.

// File descriptors per TURN allocation. Per coturn docs: "at least 1 file
// descriptor or more (different types of sessions consume different number)".
// Use 2 as a conservative working assumption.
const FD_PER_RELAYED_SESSION = 2;
// Fixed fd overhead for the rest (logs, listeners, signaling, dns, ...).
const FD_OVERHEAD = 200;

// Node.js + `ws` density: ~30k idle WebSockets per 4 GB RAM (midpoint of the
// 20k–50k commonly cited range). Scales ~linearly with RAM under the model.
const WS_PEERS_PER_GB = 7500;
// We assume signaling + token + coturn together leave ~3 GB available to ws.
const RAM_AVAILABLE_RATIO = 0.75;

// Hetzner egress accounting:
//   - 20 TB / 30 days ≈ 61.7 Mbps sustained
//   - Only egress counts. Ingress is free.
//   - Overage: €1/TB in EU/US.
const SECONDS_PER_MONTH = 30 * 86400;
const EGRESS_OVERAGE_EUR_PER_TB = 1.0;

// -------- DOM HOOKS --------

const $ = (id) => document.getElementById(id);

const inputs = [
  'plan','vcpu','ram','egress','price','fdlimit',
  'apps','sessions','parts',
  'mixText','mixAudio','mixVideo','mixVideoHD',
  'nat','peakHours','activeDays','sessionLen',
];

// Map of mix slider -> output element
const MIX_OUTPUTS = {
  mixText:   'mixTextOut',
  mixAudio:  'mixAudioOut',
  mixVideo:  'mixVideoOut',
  mixVideoHD:'mixVideoHDOut',
};

// -------- HELPERS --------

function readForm() {
  const planKey = $('plan').value;
  const plan = PLANS[planKey] || {};
  const isCustom = planKey === 'custom';

  return {
    planKey,
    plan: isCustom
      ? { vcpu: +$('vcpu').value, ram_gb: +$('ram').value,
          egress_tb: +$('egress').value, price_eur: +$('price').value,
          cpu_factor: 1.0, label: 'Custom' }
      : plan,
    fdlimit: +$('fdlimit').value,
    apps: +$('apps').value,
    sessions: +$('sessions').value,
    parts: +$('parts').value,
    mix: normalizeMix({
      text:    +$('mixText').value,
      audio:   +$('mixAudio').value,
      video:   +$('mixVideo').value,
      videohd: +$('mixVideoHD').value,
    }),
    natTurnRatio: +$('nat').value,
    peakHours:   +$('peakHours').value,
    activeDays:  +$('activeDays').value,
    sessionLen:  +$('sessionLen').value,
  };
}

function normalizeMix(m) {
  const sum = m.text + m.audio + m.video + m.videohd;
  if (sum <= 0) return { text: 1, audio: 0, video: 0, videohd: 0 };
  return {
    text:    m.text    / sum,
    audio:   m.audio   / sum,
    video:   m.video   / sum,
    videohd: m.videohd / sum,
  };
}

function fmtNumber(n, digits = 0) {
  if (!isFinite(n)) return '∞';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e4) return (n / 1e3).toFixed(0) + 'k';
  return n.toLocaleString(undefined, { maximumFractionDigits: digits });
}

function fmtMbps(mbps)  { return mbps >= 100 ? mbps.toFixed(0) : mbps.toFixed(1); }
function fmtTB(tb)      { return tb.toFixed(2); }
function fmtEur(eur)    { return eur.toFixed(2); }

function statusBadge(pct) {
  if (pct < 50)  return { cls: 'ok',   label: 'comfortable' };
  if (pct < 80)  return { cls: 'warn', label: 'tight' };
  if (pct < 100) return { cls: 'warn', label: 'near limit' };
  return            { cls: 'crit', label: 'over budget' };
}

// -------- THE MODEL --------

function compute(f) {
  // Average peer kbps (single direction) weighted by mix.
  const avgKbpsPerDir =
      KBPS_PER_DIR.text    * f.mix.text +
      KBPS_PER_DIR.audio   * f.mix.audio +
      KBPS_PER_DIR.video   * f.mix.video +
      KBPS_PER_DIR.videohd * f.mix.videohd;

  // Per RELAYED session, both directions transit the VPS, so egress = 2 * per-dir.
  const kbpsPerRelayedSession = 2 * avgKbpsPerDir;

  // Of f.sessions concurrent peak sessions, only natTurnRatio actually relay.
  const relayedSessions = f.sessions * f.natTurnRatio;
  const directSessions  = f.sessions - relayedSessions;

  // Peak egress at this load (Mbps).
  const peakKbps = relayedSessions * kbpsPerRelayedSession;
  const peakMbps = peakKbps / 1000;

  // Budget: 20 TB / month sustained.
  const budgetMbps = (f.plan.egress_tb * 1e12 * 8) / SECONDS_PER_MONTH / 1e6;
  // Concurrent users * peak hours / day * active days / month.
  const peakHoursPerMonth = f.peakHours * f.activeDays;
  const offPeakHoursPerMonth = 24 * f.activeDays - peakHoursPerMonth;
  // Off-peak we assume ~10% of peak load.
  const monthlyGBfromPeak    = (peakMbps      * 1e6 / 8) * peakHoursPerMonth    * 3600 / 1e9;
  const monthlyGBfromOffPeak = (peakMbps*0.10 * 1e6 / 8) * offPeakHoursPerMonth * 3600 / 1e9;
  const monthlyTB = (monthlyGBfromPeak + monthlyGBfromOffPeak) / 1000;
  const budgetTB  = f.plan.egress_tb;

  // ---- Ceilings (max concurrent peak sessions before each one breaks) ----

  // 1. Bandwidth ceiling: budgetMbps / per-session-Mbps, scaled back up to total sessions
  const mbpsPerRelayedSession = kbpsPerRelayedSession / 1000;
  const bandwidthCeilingSessions =
        mbpsPerRelayedSession > 0
          ? (budgetMbps / mbpsPerRelayedSession) / f.natTurnRatio
          : Infinity;

  // 2. coturn CPU ceiling: TURN_ALLOCS_PER_VCPU * vcpu * cpu_factor / natTurnRatio
  const cpuCeilingSessions =
        (TURN_ALLOCS_PER_VCPU * f.plan.vcpu * f.plan.cpu_factor) / f.natTurnRatio;

  // 3. File descriptor ceiling: (fdlimit - overhead) / fd_per_session / natTurnRatio
  const fdCeilingSessions =
        Math.max(0, (f.fdlimit - FD_OVERHEAD) / FD_PER_RELAYED_SESSION) / f.natTurnRatio;

  // 4. Node signaling RAM ceiling: peers/GB * available RAM / participants-per-session
  const peerCeiling = WS_PEERS_PER_GB * f.plan.ram_gb * RAM_AVAILABLE_RATIO;
  const signalingCeilingSessions = peerCeiling / Math.max(1, f.parts);

  const ceilings = [
    { name: 'Egress bandwidth (sustained 20 TB)',
      limit: bandwidthCeilingSessions,
      detail: `${budgetMbps.toFixed(1)} Mbps budget ÷ ${mbpsPerRelayedSession.toFixed(3)} Mbps per relayed session, then ÷ ${(f.natTurnRatio*100).toFixed(0)}% TURN ratio` },
    { name: 'coturn CPU (~4,500 allocations / vCPU)',
      limit: cpuCeilingSessions,
      detail: `${(TURN_ALLOCS_PER_VCPU * f.plan.vcpu * f.plan.cpu_factor).toLocaleString()} TURN allocations ÷ ${(f.natTurnRatio*100).toFixed(0)}% TURN ratio` },
    { name: 'File descriptors',
      limit: fdCeilingSessions,
      detail: `(${f.fdlimit.toLocaleString()} − ${FD_OVERHEAD} overhead) ÷ ${FD_PER_RELAYED_SESSION} fd/session ÷ ${(f.natTurnRatio*100).toFixed(0)}% TURN ratio` },
    { name: 'Signaling peers (Node ws RAM)',
      limit: signalingCeilingSessions,
      detail: `${Math.round(peerCeiling).toLocaleString()} concurrent peers ÷ ${f.parts} participants/session` },
  ];

  // Bottleneck = lowest ceiling.
  const bottleneck = ceilings.reduce((a, b) => (b.limit < a.limit ? b : a));

  // Monthly cost: base + overage.
  const overageTB = Math.max(0, monthlyTB - budgetTB);
  const overageEur = overageTB * EGRESS_OVERAGE_EUR_PER_TB;
  const costMo = f.plan.price_eur + overageEur;

  // Concurrent signaling peers actually needed at this load.
  const concurrentPeers = f.sessions * f.parts;

  return {
    avgKbpsPerDir,
    kbpsPerRelayedSession,
    relayedSessions,
    directSessions,
    peakMbps,
    budgetMbps,
    monthlyTB,
    budgetTB,
    overageTB,
    overageEur,
    costMo,
    ceilings,
    bottleneck,
    concurrentPeers,
    peerCeiling,
    mix: f.mix,
  };
}

// -------- RENDER --------

function render() {
  const f = readForm();
  const r = compute(f);

  // Mix sliders auto-display their effective normalized %
  for (const [id, outId] of Object.entries(MIX_OUTPUTS)) {
    const out = $(outId);
    const key = id.replace('mix','').toLowerCase().replace('videohd','videohd');
    const pct = (r.mix[key === 'videohd' ? 'videohd' : key] * 100);
    out.textContent = pct.toFixed(0) + '%';
  }
  $('sessionsOut').textContent = f.sessions.toLocaleString();

  // Top result cards.
  $('peakMbps').textContent  = fmtMbps(r.peakMbps);
  $('budgetMbps').textContent = r.budgetMbps.toFixed(0);
  const headroomPct = r.budgetMbps > 0 ? (r.peakMbps / r.budgetMbps * 100) : 0;
  $('headroom').textContent = headroomPct.toFixed(0) + '% of budget';

  $('monthlyTB').textContent = fmtTB(r.monthlyTB);
  if (r.overageTB > 0) {
    $('overage').textContent =
      `Over by ${r.overageTB.toFixed(2)} TB → +€${fmtEur(r.overageEur)} overage`;
  } else {
    $('overage').textContent =
      `${((r.monthlyTB / r.budgetTB) * 100).toFixed(0)}% of 20 TB used`;
  }

  $('relayed').textContent = fmtNumber(r.relayedSessions, 0);
  $('relayedDetail').textContent =
    `${fmtNumber(r.directSessions, 0)} direct P2P + ${fmtNumber(r.relayedSessions, 0)} relayed (${(f.natTurnRatio*100).toFixed(0)}% TURN)`;

  $('peers').textContent  = fmtNumber(r.concurrentPeers, 0);
  $('peerCeil').textContent = fmtNumber(r.peerCeiling, 0);

  $('costMo').textContent = fmtEur(r.costMo);
  $('costDetail').textContent = r.overageTB > 0
    ? `€${fmtEur(f.plan.price_eur)} base + €${fmtEur(r.overageEur)} overage at €1/TB`
    : `Base ${f.plan.label} only — no overage`;

  // Bottleneck card.
  const limit = r.bottleneck.limit;
  const pctUsed = limit > 0 ? (f.sessions / limit * 100) : 0;
  const badge = statusBadge(pctUsed);
  $('bottleneck').innerHTML =
      `${r.bottleneck.name.split(' (')[0]} ` +
      `<span class="status ${badge.cls}">${badge.label}</span>`;
  $('bottleneckDetail').textContent =
      `Ceiling: ${fmtNumber(limit, 0)} concurrent sessions — current load is ${pctUsed.toFixed(0)}% of that.`;
  const card = $('bottleneckCard');
  card.classList.remove('warn', 'crit');
  if (badge.cls !== 'ok') card.classList.add(badge.cls);

  // Ceiling table.
  const body = $('ceilingsBody');
  body.innerHTML = '';
  // Sort: lowest ceiling first
  const sorted = [...r.ceilings].sort((a, b) => a.limit - b.limit);
  for (const c of sorted) {
    const used = c.limit > 0 ? (f.sessions / c.limit * 100) : 0;
    const b = statusBadge(used);
    const tr = document.createElement('tr');
    tr.innerHTML =
        `<td><strong>${c.name}</strong><div class="hint">${c.detail}</div></td>` +
        `<td class="num">${fmtNumber(c.limit, 0)}</td>` +
        `<td class="num">${used.toFixed(0)}%</td>` +
        `<td><span class="status ${b.cls}">${b.label}</span></td>`;
    body.appendChild(tr);
  }

  // Egress card colorization.
  const egressCard = document.querySelectorAll('.result-card')[2];
  egressCard.classList.remove('warn', 'crit');
  const egressPct = (r.monthlyTB / r.budgetTB) * 100;
  if (egressPct > 100) egressCard.classList.add('crit');
  else if (egressPct > 75) egressCard.classList.add('warn');

  // Raw numbers.
  $('rawJson').textContent = JSON.stringify({
    inputs: f,
    derived: {
      avgKbpsPerDir: +r.avgKbpsPerDir.toFixed(2),
      kbpsPerRelayedSession: +r.kbpsPerRelayedSession.toFixed(2),
      peakMbps: +r.peakMbps.toFixed(2),
      budgetMbps: +r.budgetMbps.toFixed(2),
      monthlyTB: +r.monthlyTB.toFixed(3),
      relayedSessions: +r.relayedSessions.toFixed(0),
      directSessions: +r.directSessions.toFixed(0),
      ceilings: r.ceilings.map(c => ({ name: c.name, limit: Math.round(c.limit) })),
      bottleneck: r.bottleneck.name,
      overageTB: +r.overageTB.toFixed(3),
      costMo: +r.costMo.toFixed(2),
    },
  }, null, 2);
}

// -------- PRESETS --------

const PRESETS = {
  daily:    { sessions: 80,   parts: 3, mix: [80, 12, 6, 2],   nat: '0.25', peakHours: 3, activeDays: 25, sessionLen: 25 },
  workshop: { sessions: 300,  parts: 8, mix: [55, 25, 15, 5],  nat: '0.25', peakHours: 2, activeDays: 8,  sessionLen: 90 },
  qa:       { sessions: 600,  parts: 2, mix: [95, 4, 1, 0],    nat: '0.50', peakHours: 1, activeDays: 4,  sessionLen: 60 },
  video:    { sessions: 80,   parts: 5, mix: [10, 20, 50, 20], nat: '0.25', peakHours: 4, activeDays: 20, sessionLen: 30 },
  stress:   { sessions: 1500, parts: 6, mix: [20, 20, 40, 20], nat: '0.50', peakHours: 6, activeDays: 28, sessionLen: 45 },
};

function applyPreset(name) {
  const p = PRESETS[name];
  if (!p) return;
  $('sessions').value = p.sessions;
  $('parts').value = p.parts;
  $('mixText').value     = p.mix[0];
  $('mixAudio').value    = p.mix[1];
  $('mixVideo').value    = p.mix[2];
  $('mixVideoHD').value  = p.mix[3];
  $('nat').value = p.nat;
  $('peakHours').value = p.peakHours;
  $('activeDays').value = p.activeDays;
  $('sessionLen').value = p.sessionLen;
  render();
}

// -------- WIRE UP --------

function showCustomFields() {
  const isCustom = $('plan').value === 'custom';
  $('custom-fields').hidden = !isCustom;
  // Sync the visible price field to the selected preset for clarity.
  if (!isCustom) {
    const p = PLANS[$('plan').value];
    if (p) {
      $('vcpu').value = p.vcpu;
      $('ram').value = p.ram_gb;
      $('egress').value = p.egress_tb;
      $('price').value = p.price_eur;
    }
  }
}

function wire() {
  for (const id of inputs) {
    const el = $(id);
    if (!el) continue;
    const ev = (el.type === 'range' || el.type === 'number') ? 'input' : 'change';
    el.addEventListener(ev, () => {
      if (id === 'plan') showCustomFields();
      render();
    });
  }
  document.querySelectorAll('.presets button').forEach(b => {
    b.addEventListener('click', () => applyPreset(b.dataset.preset));
  });
  // Theme toggle
  const themeKey = 'mrc-theme';
  const root = document.documentElement;
  try {
    const saved = localStorage.getItem(themeKey);
    if (saved === 'light' || saved === 'dark') root.setAttribute('data-theme', saved);
  } catch (_) {}
  $('theme-toggle').addEventListener('click', () => {
    let current = root.getAttribute('data-theme');
    if (!current) {
      const prefersLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
      current = prefersLight ? 'light' : 'dark';
    }
    const next = current === 'dark' ? 'light' : 'dark';
    root.setAttribute('data-theme', next);
    try { localStorage.setItem(themeKey, next); } catch (_) {}
  });

  showCustomFields();
  render();
}

document.addEventListener('DOMContentLoaded', wire);
