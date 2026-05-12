# mesh-relay-capacity

Interactive capacity estimator for the small relay stack (coturn + Node signaling + TURN-token issuer) behind a portfolio of [rootless](https://github.com/baditaflorin/rootless-computing) GitHub Pages apps, sized for a €3.79 Hetzner CX22 VPS.

Answers the question: *how many concurrent users does a €4 VPS actually hold for 50 mesh apps?*

**Live site:** https://baditaflorin.github.io/mesh-relay-capacity/

This calculator is itself a rootless app — no backend, no analytics, no tracking. Everything runs in your browser. Fork it, change the constants in `app.js`, deploy to Pages.

## The short answer

For the typical mix (mostly Yjs text/CRDT, occasional small video calls), a single CX22:

- supports **low five-figures of concurrent peers** on signaling and coturn,
- but only **~60 simultaneous HD video calls** before egress bandwidth saturates,
- and uses **roughly 1–3 TB** of the 20 TB monthly quota for a day-to-day load profile.

Bandwidth is the only ceiling that actually bites. The estimator lets you slide your workload mix and shows exactly which limit hits first.

## What it models

Four ceilings, in the order they typically break:

1. **Egress bandwidth** — Hetzner's 20 TB/month = ~62 Mbps sustained. Each relayed bidirectional session costs `2 × kbps_per_direction` of egress. Direct P2P (the 75–90% of sessions on consumer networks) costs the VPS nothing.
2. **File descriptors** — Each TURN allocation consumes ≥1 fd. Default Ubuntu `ulimit -n` of 1024 is the single most common ops bug. The estimator lets you set this to its likely value.
3. **coturn CPU** — ~3,000–6,000 concurrent TURN allocations per vCPU; midpoint of 4,500 used. STUN-only is roughly 10× cheaper but doesn't cost VPS bandwidth either.
4. **Node `ws` RAM** — ~30k concurrent idle WebSockets per 4 GB. Scales linearly with RAM.

Inputs:

- VPS plan (CX22 / CX32 / CPX22, or custom box)
- Number of apps using the relay
- Peak concurrent sessions and participants per session
- Workload mix: text/CRDT, audio, video, video HD (auto-normalized to 100%)
- Audience NAT profile (residential / mixed / corporate / mobile carrier — sets TURN ratio)
- Peak hours/day and active days/month
- Average session length

Outputs:

- Peak Mbps and percentage of the 62 Mbps budget
- Projected monthly egress vs. the 20 TB quota
- Concurrent TURN-relayed sessions and signaling peers
- The limiting factor (with status: comfortable / tight / over budget)
- Monthly cost estimate including overage at €1/TB
- A table of all four ceilings with current load %
- Raw numbers, exposed as JSON for auditing

## Presets

Click to load typical scenarios:

| Preset | Approx shape |
|---|---|
| Day-to-day mix | 80 concurrent text-heavy sessions, 25 days/mo, residential NAT |
| Big workshop day | 300 sessions, 8 participants each, ~25% video, twice a month |
| Conference Q&A surge | 600 mostly-text sessions, 2 participants, 50% TURN (mobile-heavy audience) |
| Video-heavy room | 80 sessions, 70% video, 4h/day |
| Stress test | 1,500 sessions, mixed media — see what breaks |

## How the math works

All constants are at the top of [`app.js`](app.js) and documented inline. Summary:

```
peak_egress_mbps = sessions × turn_ratio × 2 × avg_kbps_per_dir / 1000

monthly_TB ≈ peak_egress × peak_hours_per_month
           + (peak_egress × 0.1) × off_peak_hours_per_month
           (converted to TB)

bandwidth_ceiling   = budget_mbps / mbps_per_session / turn_ratio
cpu_ceiling         = 4500 × vcpus × cpu_factor / turn_ratio
fd_ceiling          = (fdlimit - 200) / 2 / turn_ratio
signaling_ceiling   = peers_per_gb × ram_gb × 0.75 / participants_per_session

bottleneck = min(all_ceilings)
```

`cpu_factor` is 1.0 for shared vCPUs (CX-line) and 1.6 for dedicated AMD EPYC (CPX-line) — a rough adjustment for not having to share with noisy neighbors.

## Constants and their sources

| Constant | Value | Source |
|---|---|---|
| Egress quota | 20 TB / mo, all CX/CPX-line | [Hetzner Cloud pricing](https://www.hetzner.com/cloud) |
| Egress overage | €1/TB (EU/US), €7.40/TB (Singapore) | Hetzner billing |
| coturn allocations | ~3–6k / vCPU (TURN), ~tens of k / vCPU (STUN) | [coturn docs](https://github.com/coturn/coturn) |
| fd per allocation | ≥1 | coturn docs |
| Default Ubuntu `ulimit -n` | 1024 | Ubuntu defaults; fix with `LimitNOFILE=1048576` in systemd |
| TURN need on home networks | 10–25% of sessions | webrtcHacks measurements, Twilio NetworkTraversal data |
| TURN need on corporate / symmetric NAT | 50%+ | same sources |
| Node `ws` density | 20k–50k idle WS / 4 GB | `ws` + `uWebSockets.js` published benchmarks |
| Text CRDT bandwidth | 1–5 kbps per peer per direction | Yjs awareness + small ops, observed |
| Voice (Opus) | 30–50 kbps per direction | Opus codec |
| Video low-res | 200–500 kbps per direction | WebRTC defaults at 360p |
| Video HD | 1–2 Mbps per direction | WebRTC at 720p–1080p |

## What this model does NOT account for

- DDoS / open-internet STUN spray. Real but episodic. Use coturn's `total-quota` and `user-quota` directives plus a per-session `max-bps` to cap.
- TLS handshake CPU under huge connection storms. Negligible at steady state.
- Disk I/O. Logging is the only writer; you'll never come close.
- Asymmetric flows (one-to-many broadcasts where one peer pushes to N others). Treated as N independent sessions — close enough.

## Upgrade path (when this CX22 isn't enough)

| Trigger | Move | Why |
|---|---|---|
| 75% of 20 TB monthly traffic | Spin up a **second** CX22 (`turn2`), split DNS | 2× bandwidth + redundancy. €7.58/mo total. The right move at any scale. |
| Sustained > 50% CPU on coturn | CPX22 (dedicated AMD EPYC) | Shared vCPUs throttle under steady load; dedicated cores don't. €5.99/mo. |
| Many media-heavy apps in parallel | CX32 (4 vCPU / 8 GB) | CPU headroom for more parallel TURN streams. Same 20 TB quota. |
| Single-month overage < 25 TB | Pay the overage | €1/TB. A 25 TB month costs €5 extra; not worth migrating. |

## Deploying your own copy

This is a [rootless app](https://github.com/baditaflorin/rootless-computing) per the rootless-computing manifesto — no build step, no backend, no dependencies.

1. Fork this repo.
2. Settings → Pages → Source: `main` branch, `/ (root)` folder.
3. Open the URL Pages gives you.

That's the entire deploy. Change `app.js` constants to model your own infrastructure (DigitalOcean, OVH, Linode, your colo box, whatever).

## License

MIT — see [LICENSE](LICENSE).
