import { escapeHtml, SPEAKER_POSITION_META } from './utils.js?v=3';

/**
 * Top-down architectural SVG room diagram showing speaker zones, listener sweet spot,
 * animated acoustic waves during playback, beep pulse rings, and live connected devices.
 */

const ZONE_COORDS = {
  'front-left':  { x: 108, y: 104, label: 'FRONT L',  short: 'FL',   chipDir: 'below' },
  full:          { x: 250, y: 80,  label: 'FULL MIX', short: 'FULL', chipDir: 'below' },
  'front-right': { x: 392, y: 104, label: 'FRONT R',  short: 'FR',   chipDir: 'below' },
  rear:          { x: 250, y: 294, label: 'REAR',     short: 'REAR', chipDir: 'above' },
  bass:          { x: 102, y: 258, label: 'BASS',     short: 'SUB',  chipDir: 'above' },
};

const LISTENER = { x: 250, y: 186 };

function truncName(name, max = 14) {
  if (!name) return 'Speaker';
  return name.length > max ? `${name.slice(0, max - 1)}…` : name;
}

export class RoomDiagram {
  constructor(container, { onSelectPosition } = {}) {
    this.container = container;
    this.onSelectPosition = onSelectPosition || (() => {});
    this.beepTimer = null;
    this.beepActive = false;

    this.container.addEventListener('click', (e) => {
      const zoneEl = e.target.closest('[data-zone]');
      if (!zoneEl) return;
      const zone = zoneEl.getAttribute('data-zone');
      if (zone && ZONE_COORDS[zone]) {
        this.onSelectPosition(zone);
      }
    });
  }

  pulseBeep(durationMs = 2600) {
    this.beepActive = true;
    const svg = this.container.querySelector('.room-svg');
    if (svg) svg.classList.add('is-beeping');
    clearTimeout(this.beepTimer);
    this.beepTimer = setTimeout(() => {
      this.beepActive = false;
      const currentSvg = this.container.querySelector('.room-svg');
      if (currentSvg) currentSvg.classList.remove('is-beeping');
    }, durationMs);
  }

  /**
   * Smoothly move the glowing virtual spatial sound orb without re-rendering the whole SVG.
   * orb: { x, y } in normalized room coords (-1..1), or null to hide.
   */
  updateOrb(orb) {
    const group = this.container.querySelector('#spatial-orb');
    if (!group) return;
    if (!orb) {
      group.setAttribute('opacity', '0');
      return;
    }
    const px = 250 + orb.x * 168;
    const py = 186 + orb.y * 124;
    group.setAttribute('transform', `translate(${px.toFixed(1)}, ${py.toFixed(1)})`);
    group.setAttribute('opacity', '1');
  }

  render({ clients = [], myClientId = null, myPosition = 'full', isPlaying = false, sourceType = null, hop = null }) {
    // Allow placing devices in surround zones before a file is uploaded;
    // only lock to 'full' when YouTube is active.
    const canRoute = sourceType !== 'youtube';
    const hopActiveId = hop?.active && canRoute ? hop.toClientId : null;

    // Group clients by their effective visual zone
    // For YouTube, show everyone in 'full' (since embeds always play full mix)
    const buckets = {
      'front-left': [],
      full: [],
      'front-right': [],
      rear: [],
      bass: [],
    };
    for (const c of clients) {
      const z = canRoute && buckets[c.position] ? c.position : 'full';
      buckets[z].push(c);
    }

    const activeZones = Object.keys(ZONE_COORDS).filter((z) => buckets[z].length > 0);
    const activeMyZone = canRoute ? myPosition : 'full';

    const wavePaths = activeZones.map((zone) => {
      const pt = ZONE_COORDS[zone];
      const dx = LISTENER.x - pt.x;
      const dy = LISTENER.y - pt.y;
      const dist = Math.hypot(dx, dy);
      if (dist < 1) return '';
      const angle = Math.atan2(dy, dx);
      const cls = isPlaying ? 'wave-arc active' : 'wave-arc';
      const radii = zone === 'bass' ? [34, 52, 70] : [30, 48, 66];
      const spread = zone === 'bass' ? 1.1 : 0.62;
      return radii.map((r, i) => {
        const x1 = pt.x + Math.cos(angle - spread) * r;
        const y1 = pt.y + Math.sin(angle - spread) * r;
        const x2 = pt.x + Math.cos(angle + spread) * r;
        const y2 = pt.y + Math.sin(angle + spread) * r;
        return `<path class="${cls} wave-${zone}" style="animation-delay:${i * 0.28}s" d="M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${r} ${r} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)}" />`;
      }).join('');
    }).join('');

    const zoneNodes = Object.entries(ZONE_COORDS).map(([zone, cfg]) => {
      const list = buckets[zone];
      const hasMe = list.some((c) => c.clientId === myClientId);
      const hasHop = Boolean(hopActiveId && list.some((c) => c.clientId === hopActiveId));
      const isSelected = activeMyZone === zone;
      const isDimmed = !canRoute && zone !== 'full';
      const count = list.length;

      const classes = [
        'room-zone',
        `zone-${zone}`,
        count > 0 ? 'has-devices' : '',
        isSelected ? 'is-mine' : '',
        hasHop ? 'is-hop-active' : '',
        isDimmed ? 'is-dimmed' : '',
      ].filter(Boolean).join(' ');

      const speakerRadius = zone === 'bass' ? 24 : 20;

      // Render up to 3 compact, dynamically-sized device chips clearly separated from wall labels
      const visible = list.slice(0, 3);
      const chipMeta = visible.map((c) => {
        const label = truncName(c.name, 14);
        const w = Math.max(76, Math.min(126, label.length * 5.8 + 30));
        return { client: c, label, w };
      });
      const totalGap = 6;
      const totalW = chipMeta.reduce((sum, m) => sum + m.w, 0) + Math.max(0, chipMeta.length - 1) * totalGap;
      let cursorX = cfg.x - totalW / 2;

      const chips = chipMeta.map((m) => {
        const c = m.client;
        const hw = m.w / 2;
        const tx = Math.max(26 + hw, Math.min(474 - hw, cursorX + hw));
        cursorX += m.w + totalGap;
        const cy = cfg.chipDir === 'above'
          ? cfg.y - speakerRadius - 18
          : cfg.y + speakerRadius + 31;
        const ty = Math.max(48, Math.min(324, cy));
        const dotColor = c.status === 'blocked' || c.status === 'error'
          ? 'var(--danger)'
          : c.ready || c.status === 'playing'
            ? 'var(--teal)'
            : 'var(--amber)';
        const isMe = c.clientId === myClientId;
        const isHopTarget = Boolean(hopActiveId && c.clientId === hopActiveId);
        return `
          <g class="device-chip ${isMe ? 'is-self' : ''} ${isHopTarget ? 'is-hopping' : ''}" transform="translate(${tx.toFixed(1)}, ${ty.toFixed(1)})">
            <rect x="${(-hw).toFixed(1)}" y="-11" width="${m.w.toFixed(1)}" height="22" rx="11" />
            <circle cx="${(-hw + 12).toFixed(1)}" cy="0" r="3.6" style="fill:${dotColor}" />
            <text x="${(-hw + 21).toFixed(1)}" y="3.5" text-anchor="start">${escapeHtml(m.label)}</text>
          </g>
        `;
      }).join('');

      const extraCount = list.length > 3
        ? `<text class="zone-extra" x="${cfg.x}" y="${cfg.chipDir === 'above' ? cfg.y - speakerRadius - 36 : cfg.y + speakerRadius + 52}" text-anchor="middle">+${list.length - 3} more</text>`
        : '';

      const meta = SPEAKER_POSITION_META[zone];
      const titleText = canRoute
        ? `${meta.label} — ${meta.detail}`
        : zone === 'full'
          ? 'Full mix (YouTube plays full mix on every device)'
          : `${meta.label} (available for uploaded audio files)`;

      // Draw acoustic line toward listener when active
      const guideLine = count > 0
        ? `<line class="acoustic-line" x1="${cfg.x}" y1="${cfg.y}" x2="${LISTENER.x}" y2="${LISTENER.y}" />`
        : '';

      return `
        ${guideLine}
        <g class="${classes}" data-zone="${zone}" role="button" tabindex="${canRoute ? '0' : '-1'}" aria-label="${escapeHtml(titleText)}">
          <title>${escapeHtml(titleText)}</title>
          <circle class="beep-ring" cx="${cfg.x}" cy="${cfg.y}" r="${speakerRadius + 4}" />
          <circle class="zone-halo" cx="${cfg.x}" cy="${cfg.y}" r="${speakerRadius + 7}" />
          <circle class="zone-core" cx="${cfg.x}" cy="${cfg.y}" r="${speakerRadius}" />
          ${zone === 'bass'
            ? `<circle class="sub-cone" cx="${cfg.x}" cy="${cfg.y}" r="11" /><circle class="sub-cap" cx="${cfg.x}" cy="${cfg.y}" r="4.5" />`
            : `<text class="zone-short" x="${cfg.x}" y="${cfg.y + 4}" text-anchor="middle">${cfg.short}</text>`
          }
          <text class="zone-label" x="${cfg.x}" y="${cfg.y + speakerRadius + 14}" text-anchor="middle">${cfg.label}${hasMe ? ' · YOU' : ''}</text>
          ${chips}
          ${extraCount}
        </g>
      `;
    }).join('');

    const svgClasses = [
      'room-svg',
      isPlaying ? 'is-playing' : '',
      this.beepActive ? 'is-beeping' : '',
      canRoute ? 'can-route' : 'full-only',
    ].filter(Boolean).join(' ');

    this.container.innerHTML = `
      <svg class="${svgClasses}" viewBox="0 0 500 364" role="img" aria-label="Top-down room speaker layout">
        <defs>
          <pattern id="roomGrid" width="24" height="24" patternUnits="userSpaceOnUse">
            <path d="M 24 0 L 0 0 0 24" fill="none" class="grid-line" stroke-width="1"/>
          </pattern>
        </defs>

        <!-- Room architectural shell -->
        <rect x="20" y="16" width="460" height="332" rx="22" class="room-floor" />
        <rect x="20" y="16" width="460" height="332" rx="22" fill="url(#roomGrid)" />

        <!-- Subtle directional walls -->
        <text x="250" y="34" class="wall-label" text-anchor="middle">FRONT WALL · SCREEN</text>
        <text x="250" y="341" class="wall-label" text-anchor="middle">REAR WALL</text>

        <!-- Acoustic sweet-spot rings around listener -->
        <circle cx="${LISTENER.x}" cy="${LISTENER.y}" r="94" class="sweet-ring" />
        <circle cx="${LISTENER.x}" cy="${LISTENER.y}" r="58" class="sweet-ring sweet-ring-inner" />

        <!-- Soundwave arcs radiating from active zones -->
        <g class="waves-layer">${wavePaths}</g>

        <!-- Top-down sofa / listener sweet spot -->
        <g class="listener-couch" transform="translate(${LISTENER.x}, ${LISTENER.y})">
          <rect x="-46" y="-14" width="92" height="34" rx="10" class="couch-base" />
          <rect x="-52" y="-10" width="12" height="28" rx="5" class="couch-arm" />
          <rect x="40" y="-10" width="12" height="28" rx="5" class="couch-arm" />
          <rect x="-38" y="12" width="76" height="10" rx="5" class="couch-back" />
          <circle cx="0" cy="0" r="8" class="listener-head" />
          <text x="0" y="38" class="listener-label" text-anchor="middle">SWEET SPOT</text>
        </g>

        <!-- Speaker zone nodes & connected devices -->
        <g class="zones-layer">${zoneNodes}</g>

        <!-- Moving virtual sound orb for Spatial Orbit (8D multi-device sweep) -->
        <g id="spatial-orb" class="spatial-orb" opacity="0" pointer-events="none">
          <circle class="orb-halo" r="18" />
          <circle class="orb-ring" r="11" />
          <circle class="orb-core" r="5" />
        </g>
      </svg>
    `;
  }
}
