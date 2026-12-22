# Soundroom

Turn several phones and laptops into one synchronized surround speaker system — right in the browser. No accounts, no database, and no app install.

## Features

- **Rooms (in memory)**
  - Home screen with **Create room** and **Join room**.
  - Server generates a unique random 6-digit numeric code (leading zeros preserved). Users never choose codes.
  - Large code display, copy code, copy link, native share button, and an offline-generated QR code.
  - Custom 6-digit numeric keypad (with keyboard & paste support) and clear errors for invalid, unknown, or rate-limited attempts.
  - Connected device list with inline renaming, host/guest role badges, live RTT/drift readout, and automatic host handoff if the host leaves.
  - Host can toggle **Allow everyone to control playback**.
  - Empty rooms (and their uploaded audio files) are automatically deleted after **5 minutes**.
  - Per-IP sliding-window rate limiting with escalating lockouts on both HTTP and WebSocket join paths.

- **Audio Sources**
  1. **Uploaded audio files (50 MB max)** — decoded and played via the Web Audio API with full real-time speaker routing, spatial orbit, and room reverb.
  2. **YouTube links** — played via the official YouTube IFrame Player API (`https://www.youtube.com/iframe_api`). Nothing is downloaded or extracted.

- **Spatial Audio (uploaded files only, all speakers stay active)**
  - **Synced 8D Room Orbit**: `Off`, `Slow 8D`, `Fast 8D`, or `Ping-Pong`. A virtual sound orb moves on the exact server clock across every connected device (shown live in the top-down Room layout SVG). Each device smoothly swells/softens with subtle air-absorption filtering as the orb passes its zone, with a safe volume floor so no speaker ever goes silent.
  - **Procedural Room Acoustics (stereo `ConvolverNode` reverb)**: `Dry`, `Living room`, `Hall`, or `Arena` — synthesized in-browser with zero external impulse files.

- **Synchronization**
  - Repeated NTP-style WebSocket ping/pong clock offset estimation, keeping the lowest-latency samples from a rolling window.
  - Authoritative server playback state with future-scheduled start and seek times.
  - Waits for connected devices to load and report ready before starting (with a **Play anyway** override for the host).
  - Continuous drift measurement and correction (smooth `playbackRate` micro-nudging for small drift, hard resync for large drift).
  - Late joiners and reconnecting devices jump straight to the current live position.
  - Per-device **manual delay offset slider** (`-500 ms` earlier to compensate Bluetooth lag → `+500 ms` later) plus local and room-wide synchronized **test beep** calibration.

- **Speaker Positions (uploaded files only, all speakers stay active)**
  Every device always keeps **all** of its own speakers active — no device ever mutes its left or right speaker:
  - **Full mix**: Full stereo (`L→L`, `R→R`).
  - **Front left**: Left channel routed equally to **both** L and R speakers (dual-mono).
  - **Front right**: Right channel routed equally to **both** L and R speakers (dual-mono).
  - **Rear**: Real surround signal (`L − R`), high-pass (`180 Hz`) + low-pass (`7 kHz`) + `18 ms` Haas delay, routed equally to **both** speakers. Automatically blends filtered delayed mono if the track is mono so it is never silent.
  - **Bass**: Mono sum `(L + R) × 0.5` through a cascaded 24 dB/oct low-pass filter at `120 Hz`, routed equally to **both** speakers.
  - The UI clearly explains that YouTube always plays the full mix.

- **Phone Behavior & Design**
  - Unlocks Web Audio on the first user tap, shows a **Tap to enable sound** banner when autoplay is blocked, requests a **Screen Wake Lock** (with auto-reacquire), and recovers WebSocket/clock/audio after the tab is backgrounded.
  - Top-down architectural SVG **Room diagram** showing speaker zones, listener sweet spot, live soundwaves, beep pulse rings, and connected devices.
  - Distinctive light and dark themes + toggleable on-screen **debug readout** (clock offset, RTT, jitter, drift, playback rate, manual delay, sample count, audio state).

## Running Locally

**Requirements:** Node.js 18+ (tested on Node 26).

```bash
cd soundroom
npm install
npm start
```

Open `http://localhost:3000` on your laptop. The terminal will also print your LAN URL (for example `http://192.168.1.42:3000`) so phones on the same Wi-Fi can open it directly.

### Running Tests

```bash
npm test
```

## Deploying with HTTPS (Recommended for Real Phones)

Some mobile browser APIs — especially **Screen Wake Lock**, reliable clipboard copy, and native **Share** sheets — require a secure context (`https://`). YouTube and Spotify embeds also behave best over HTTPS.

### Option 1: Caddy (easiest automatic HTTPS)

Point your domain's DNS `A` record to your server, run Soundroom on port `3000` with `TRUST_PROXY=1`:

```bash
TRUST_PROXY=1 PORT=3000 PUBLIC_URL=https://sound.example.com node server/index.js
```

Use a `Caddyfile`:

```caddyfile
sound.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

Caddy automatically obtains and renews TLS certificates and forwards WebSocket upgrades (`/ws`) with zero extra config.

### Option 2: Nginx reverse proxy

```nginx
server {
    listen 443 ssl http2;
    server_name sound.example.com;

    client_max_body_size 55M; # Required so 50 MB audio uploads are not rejected

    location /ws {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Remember to set `TRUST_PROXY=1` so the join rate limiter sees each client's real IP address rather than `127.0.0.1`.

### Option 3: Quick HTTPS tunnel for local testing

If you want to test HTTPS on real phones without deploying to a VPS:

```bash
cloudflared tunnel --url http://localhost:3000
```

Then open the generated `https://*.trycloudflare.com` URL (or scan the QR code from it) on your phones.

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP / WebSocket listen port |
| `HOST` | `0.0.0.0` | Listen interface |
| `TRUST_PROXY` | `0` | Set to `1` behind Caddy/Nginx/Cloudflare so rate limiting uses `X-Forwarded-For` |
| `PUBLIC_URL` | auto | Optional canonical origin used for server-generated invite links & QR codes |

## Honest Limitations & What Couldn't Be Tested on Real Devices

Because this build was created and verified in a single desktop development environment without physical phones, Bluetooth speakers, or live multi-device acoustic microphones, the following could **not** be directly tested on real hardware:

1. **Real acoustic sync tightness across physical phones/laptops**: Actual speaker-to-speaker phase alignment depends on Wi-Fi jitter, each OS audio driver's unexposed output latency (`outputLatency` is often `0` or inaccurate on mobile Safari/Chrome), and room acoustics.
2. **iOS Safari & Android Chrome autoplay / backgrounding quirks**: Real lock-screen suspensions, incoming phone calls (`interrupted` `AudioContext` state), and power-saving tab throttling need hands-on testing on physical iOS and Android devices.
3. **Screen Wake Lock behavior on physical phones**: Wake lock requires HTTPS in production and can be silently revoked by OS battery-saver modes.
4. **Bluetooth speaker latency compensation**: The `-500 ms` to `+500 ms` slider and room-wide sync beep test are implemented, but exact offset calibration with real Bluetooth codecs (SBC/AAC/aptX) requires listening on physical hardware.
5. **YouTube IFrame cross-device drift on live external streams**:
   - YouTube's embed API can buffer unevenly on mobile networks and only supports discrete `playbackRate` steps on some videos (no continuous micro-nudge like Web Audio).
6. **Hardware channel mixing**: Dual-mono routing (`L→L&R`, `R→L&R`) is implemented in the Web Audio graph, and was not acoustically measured on physical multi-driver phone speakers or laptops.

## License

MIT
