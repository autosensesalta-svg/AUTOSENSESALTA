import json
import threading
import time
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import serial

SERIAL_PORT = "COM3"
BAUDRATE = 115200
HTTP_PORT = 8080

state_lock = threading.Lock()
state = {
    "connected": False,
    "port": SERIAL_PORT,
    "error": "",
    "has_fix": False,
    "fix_quality": 0,
    "lat": None,
    "lon": None,
    "speed_kmh": 0.0,
    "course": 0.0,
    "altitude_m": None,
    "hdop": None,
    "sats_used": 0,
    "sats_in_view": 0,
    "satellites": [],
    "utc_time": "--:--:--",
    "arg_time": "--:--:--",
    "date": "--/--/----",
    "last_packet_age": None,
    "last_packet_ts": 0.0,
    "track": [],
    "raw_lines": [],
}

_gsv_temp = {}


def nmea_to_decimal(coord_str, hemi):
    if not coord_str or not hemi:
        return None
    val = float(coord_str)
    deg = int(val // 100)
    minutes = val - deg * 100
    dec = deg + minutes / 60.0
    if hemi in ("S", "W"):
        dec = -dec
    return round(dec, 6)


def parse_nmea_line(line):
    global _gsv_temp
    if "*" in line:
        line = line.split("*", 1)[0]
    parts = line.split(",")
    tag = parts[0]

    with state_lock:
        state["last_packet_ts"] = time.time()
        state["raw_lines"].append(line)
        if len(state["raw_lines"]) > 14:
            state["raw_lines"] = state["raw_lines"][-14:]

        try:
            if tag in ("$GPRMC", "$GNRMC") and len(parts) >= 10:
                t_raw = parts[1]
                d_raw = parts[9]
                if len(t_raw) >= 6:
                    hh, mm, ss = int(t_raw[0:2]), int(t_raw[2:4]), int(t_raw[4:6])
                    state["utc_time"] = f"{hh:02d}:{mm:02d}:{ss:02d}"
                    dt_utc = datetime(2026, 1, 1, hh, mm, ss)
                    dt_arg = dt_utc - timedelta(hours=3)
                    state["arg_time"] = dt_arg.strftime("%H:%M:%S")
                if len(d_raw) == 6:
                    state["date"] = f"{d_raw[0:2]}/{d_raw[2:4]}/20{d_raw[4:6]}"

                valid = parts[2] == "A"
                state["has_fix"] = valid
                if valid:
                    lat = nmea_to_decimal(parts[3], parts[4])
                    lon = nmea_to_decimal(parts[5], parts[6])
                    if lat is not None and lon is not None:
                        state["lat"] = lat
                        state["lon"] = lon
                        if not state["track"] or state["track"][-1] != [lat, lon]:
                            state["track"].append([lat, lon])
                            if len(state["track"]) > 300:
                                state["track"] = state["track"][-300:]
                    if parts[7]:
                        state["speed_kmh"] = round(float(parts[7]) * 1.852, 1)
                    if parts[8]:
                        state["course"] = round(float(parts[8]), 1)

            elif tag in ("$GPGGA", "$GNGGA") and len(parts) >= 10:
                if parts[6]:
                    state["fix_quality"] = int(parts[6])
                if parts[7]:
                    state["sats_used"] = int(parts[7])
                if parts[8]:
                    state["hdop"] = float(parts[8])
                if parts[9]:
                    state["altitude_m"] = round(float(parts[9]), 1)
                if state["fix_quality"] > 0 and parts[2] and parts[4]:
                    lat = nmea_to_decimal(parts[2], parts[3])
                    lon = nmea_to_decimal(parts[4], parts[5])
                    if lat is not None and lon is not None:
                        state["has_fix"] = True
                        state["lat"] = lat
                        state["lon"] = lon

            elif tag in ("$GPGSV", "$GNGSV") and len(parts) >= 4:
                total_msgs = int(parts[1]) if parts[1] else 1
                msg_num = int(parts[2]) if parts[2] else 1
                sats_view = int(parts[3]) if parts[3] else 0
                state["sats_in_view"] = sats_view

                if msg_num == 1:
                    _gsv_temp = {}
                for i in range(4, len(parts) - 3, 4):
                    prn = parts[i]
                    elev = parts[i + 1]
                    azim = parts[i + 2]
                    snr = parts[i + 3] if (i + 3) < len(parts) else ""
                    if prn:
                        _gsv_temp[prn] = {
                            "prn": prn,
                            "snr": int(snr) if snr.isdigit() else 0,
                            "elev": elev,
                            "azim": azim,
                        }
                if msg_num >= total_msgs:
                    sats_list = sorted(
                        _gsv_temp.values(), key=lambda x: x["snr"], reverse=True
                    )
                    state["satellites"] = sats_list
        except Exception:
            pass


def serial_reader():
    while True:
        try:
            ser = serial.Serial(SERIAL_PORT, BAUDRATE, timeout=1)
            with state_lock:
                state["connected"] = True
                state["error"] = ""
            while True:
                raw = ser.readline()
                if not raw:
                    continue
                line = raw.decode("utf-8", errors="ignore").strip()
                if line.startswith("$GP") or line.startswith("$GN"):
                    parse_nmea_line(line)
        except Exception as e:
            with state_lock:
                state["connected"] = False
                state["error"] = str(e)
            time.sleep(1.5)


HTML_PAGE = r"""<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>GPS NEO-6M en Vivo — ESP32-S3</title>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" />
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: 'Segoe UI', system-ui, -apple-system, sans-serif;
    background: #0b1120;
    color: #e2e8f0;
    display: flex;
    height: 100vh;
    overflow: hidden;
  }
  #sidebar {
    width: 370px;
    min-width: 330px;
    background: #0f172a;
    border-right: 1px solid #1e293b;
    display: flex;
    flex-direction: column;
    padding: 16px;
    gap: 12px;
    overflow-y: auto;
  }
  #map-wrap {
    flex: 1;
    position: relative;
  }
  #map {
    width: 100%;
    height: 100%;
    background: #0b1120;
  }
  h1 {
    font-size: 17px;
    font-weight: 700;
    color: #38bdf8;
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .badge {
    font-size: 11px;
    font-weight: 700;
    padding: 4px 10px;
    border-radius: 999px;
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }
  .badge-wait { background: #f59e0b22; color: #fbbf24; border: 1px solid #f59e0b66; }
  .badge-fix  { background: #10b98122; color: #34d399; border: 1px solid #10b98166; }
  .badge-err  { background: #ef444422; color: #f87171; border: 1px solid #ef444466; }
  .card {
    background: #162033;
    border: 1px solid #24324a;
    border-radius: 12px;
    padding: 12px 14px;
  }
  .grid2 {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px;
  }
  .label {
    font-size: 11px;
    color: #94a3b8;
    text-transform: uppercase;
    letter-spacing: 0.6px;
  }
  .big {
    font-size: 28px;
    font-weight: 800;
    font-family: ui-monospace, Consolas, monospace;
    margin-top: 2px;
  }
  .mono {
    font-family: ui-monospace, Consolas, monospace;
    font-size: 13px;
    color: #f8fafc;
  }
  .c-green { color: #34d399; }
  .c-blue  { color: #38bdf8; }
  .c-amber { color: #fbbf24; }
  .sat-row {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 6px;
    font-size: 12px;
    font-family: ui-monospace, Consolas, monospace;
  }
  .sat-bar-bg {
    flex: 1;
    height: 10px;
    background: #0b1120;
    border-radius: 6px;
    overflow: hidden;
  }
  .sat-bar {
    height: 100%;
    border-radius: 6px;
    transition: width 0.3s ease;
  }
  .btn-row {
    display: flex;
    gap: 8px;
  }
  button, a.btn {
    flex: 1;
    border: none;
    border-radius: 9px;
    padding: 9px 10px;
    font-size: 12px;
    font-weight: 700;
    cursor: pointer;
    text-align: center;
    text-decoration: none;
    color: #fff;
    background: #2563eb;
  }
  button.sec { background: #1e293b; border: 1px solid #334155; color: #cbd5e1; }
  button:hover, a.btn:hover { filter: brightness(1.12); }
  #console {
    background: #070b14;
    border: 1px solid #1e293b;
    border-radius: 8px;
    padding: 8px;
    font-family: ui-monospace, Consolas, monospace;
    font-size: 10.5px;
    color: #7dd3fc;
    height: 125px;
    overflow-y: auto;
    white-space: pre;
    line-height: 1.4;
  }
  #banner {
    position: absolute;
    top: 14px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 1000;
    background: rgba(15, 23, 42, 0.92);
    border: 1px solid #38bdf866;
    padding: 8px 16px;
    border-radius: 999px;
    font-size: 13px;
    font-weight: 600;
    color: #e2e8f0;
    backdrop-filter: blur(6px);
    box-shadow: 0 8px 20px rgba(0,0,0,0.45);
  }
  .pulse-dot {
    width: 18px;
    height: 18px;
    background: #38bdf8;
    border: 3px solid #fff;
    border-radius: 50%;
    box-shadow: 0 0 0 6px rgba(56,189,248,0.35);
  }
  @media (max-width: 820px) {
    body { flex-direction: column; }
    #sidebar { width: 100%; height: 48vh; border-right: none; border-bottom: 1px solid #1e293b; }
    #map-wrap { height: 52vh; }
  }
</style>
</head>
<body>
  <div id="sidebar">
    <h1>
      <span>🛰️ GPS ESP32-S3</span>
      <span id="fix-badge" class="badge badge-wait">Buscando...</span>
    </h1>

    <div class="grid2">
      <div class="card">
        <div class="label">Velocidad</div>
        <div class="big c-green"><span id="speed">0.0</span> <span style="font-size:13px">km/h</span></div>
      </div>
      <div class="card">
        <div class="label">Satélites</div>
        <div class="big c-blue"><span id="sats-used">0</span><span style="font-size:15px;color:#64748b"> / <span id="sats-view">0</span></span></div>
      </div>
    </div>

    <div class="card">
      <div class="label" style="margin-bottom:6px">Coordenadas Satelitales</div>
      <div class="mono">LAT: <span id="lat">Esperando fix...</span></div>
      <div class="mono" style="margin-top:3px">LON: <span id="lon">Esperando fix...</span></div>
      <div class="grid2" style="margin-top:8px">
        <div><span class="label">Altitud:</span> <span class="mono" id="alt">--</span></div>
        <div><span class="label">Hora ARG:</span> <span class="mono c-amber" id="time">--:--:--</span></div>
      </div>
    </div>

    <div class="btn-row">
      <button onclick="centerMap()">🎯 Centrar</button>
      <button class="sec" onclick="toggleLayer()" id="layer-btn">🌍 Satélite</button>
      <a class="btn" id="gmaps-btn" href="https://maps.google.com" target="_blank" style="background:#059669">📍 Maps</a>
    </div>

    <div class="card">
      <div class="label">Señal de Satélites en Vivo (dB-Hz)</div>
      <div id="sat-bars" style="margin-top:6px;color:#64748b;font-size:12px">Esperando señal...</div>
    </div>

    <div class="card" style="padding:10px">
      <div class="label" style="margin-bottom:6px">Tramas NMEA (COM3 en vivo)</div>
      <div id="console">Conectando al ESP32-S3...</div>
    </div>
  </div>

  <div id="map-wrap">
    <div id="banner">🛰️ Esperando ubicación exacta (acercá la antena cerámica a la ventana)...</div>
    <div id="map"></div>
  </div>

<script>
  const map = L.map('map').setView([-34.6037, -58.3816], 5);

  const osmLayer = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap'
  }).addTo(map);

  const satLayer = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 19,
    attribution: 'Esri Satellite'
  });

  let usingSat = false;
  function toggleLayer() {
    if (usingSat) {
      map.removeLayer(satLayer);
      osmLayer.addTo(map);
      document.getElementById('layer-btn').textContent = '🌍 Satélite';
    } else {
      map.removeLayer(osmLayer);
      satLayer.addTo(map);
      document.getElementById('layer-btn').textContent = '🗺️ Calles';
    }
    usingSat = !usingSat;
  }

  const icon = L.divIcon({ className: '', html: '<div class="pulse-dot"></div>', iconSize: [18, 18], iconAnchor: [9, 9] });
  let marker = null;
  let polyline = L.polyline([], { color: '#38bdf8', weight: 4, opacity: 0.85 }).addTo(map);
  let hasCenteredOnce = false;
  let lastCoords = null;

  function centerMap() {
    if (lastCoords) {
      map.flyTo(lastCoords, 17, { duration: 0.8 });
    }
  }

  async function poll() {
    try {
      const r = await fetch('/api/gps');
      const d = await r.json();

      const badge = document.getElementById('fix-badge');
      const banner = document.getElementById('banner');

      if (!d.connected) {
        badge.className = 'badge badge-err';
        badge.textContent = 'Sin USB';
        banner.textContent = '⚠️ Desconectado de ' + d.port + ': ' + d.error;
      } else if (d.has_fix && d.lat !== null && d.lon !== null) {
        badge.className = 'badge badge-fix';
        badge.textContent = 'FIX 3D OK';
        banner.textContent = '✅ Ubicación fijada en vivo — ' + d.sats_used + ' satélites activos (' + d.arg_time + ')';
        banner.style.borderColor = '#10b98188';
      } else {
        badge.className = 'badge badge-wait';
        badge.textContent = 'Buscando (' + d.sats_in_view + ' sat)';
        banner.textContent = '🛰️ Viendo ' + d.sats_in_view + ' satélites (' + d.arg_time + ') — esperando fijar posición...';
        banner.style.borderColor = '#f59e0b88';
      }

      document.getElementById('speed').textContent = d.speed_kmh.toFixed(1);
      document.getElementById('sats-used').textContent = d.sats_used;
      document.getElementById('sats-view').textContent = d.sats_in_view;
      document.getElementById('time').textContent = d.arg_time;
      document.getElementById('alt').textContent = d.altitude_m !== null ? d.altitude_m + ' m' : '--';

      if (d.lat !== null && d.lon !== null) {
        document.getElementById('lat').textContent = d.lat.toFixed(6);
        document.getElementById('lon').textContent = d.lon.toFixed(6);
        document.getElementById('gmaps-btn').href = 'https://www.google.com/maps?q=' + d.lat + ',' + d.lon;

        lastCoords = [d.lat, d.lon];
        if (!marker) {
          marker = L.marker(lastCoords, { icon }).addTo(map);
        } else {
          marker.setLatLng(lastCoords);
        }
        if (d.track && d.track.length > 0) {
          polyline.setLatLngs(d.track);
        }
        if (!hasCenteredOnce) {
          hasCenteredOnce = true;
          map.flyTo(lastCoords, 17, { duration: 1.2 });
        }
      }

      const satBars = document.getElementById('sat-bars');
      if (d.satellites && d.satellites.length > 0) {
        satBars.innerHTML = d.satellites.slice(0, 8).map(s => {
          const pct = Math.min(100, Math.round((s.snr / 45) * 100));
          const col = s.snr >= 30 ? '#10b981' : (s.snr >= 20 ? '#38bdf8' : '#f59e0b');
          return `<div class="sat-row">
            <span style="width:44px;color:#94a3b8">SAT ${s.prn}</span>
            <div class="sat-bar-bg"><div class="sat-bar" style="width:${pct}%;background:${col}"></div></div>
            <span style="width:38px;text-align:right;color:${col}">${s.snr}dB</span>
          </div>`;
        }).join('');
      } else {
        satBars.textContent = 'Buscando satélites en el cielo...';
      }

      if (d.raw_lines && d.raw_lines.length > 0) {
        const el = document.getElementById('console');
        el.textContent = d.raw_lines.join('\n');
        el.scrollTop = el.scrollHeight;
      }
    } catch (e) {}
  }

  poll();
  setInterval(poll, 1000);
</script>
</body>
</html>
"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        return

    def do_GET(self):
        if self.path == "/api/gps":
            with state_lock:
                payload = dict(state)
                if payload["last_packet_ts"] > 0:
                    payload["last_packet_age"] = round(time.time() - payload["last_packet_ts"], 1)
            body = json.dumps(payload).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            self.wfile.write(body)
        else:
            body = HTML_PAGE.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(body)


if __name__ == "__main__":
    t = threading.Thread(target=serial_reader, daemon=True)
    t.start()
    print(f"SERVIDOR_MAPA_LISTO en http://127.0.0.1:{HTTP_PORT}")
    server = ThreadingHTTPServer(("127.0.0.1", HTTP_PORT), Handler)
    server.serve_forever()
