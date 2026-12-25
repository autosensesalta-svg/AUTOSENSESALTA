import time
import math
import json
import ubluetooth
from machine import Pin, SPI, UART
from mcp2515 import MCP2515

# ==========================================================
# 1. MCP2515 (CAN-Bus 8MHz · 500 / 250 / 125 kbps Universal)
# ==========================================================
can = None
can_ok = False
can_bitrate = 500
can_cache = {}  # { can_id_int: bytes }

try:
    spi = SPI(1, baudrate=1000000, polarity=0, phase=0, sck=Pin(12), mosi=Pin(11), miso=Pin(13))
    can = MCP2515(spi, 10)
    can_ok = can.init_can(500, MCP2515.MODE_NORMAL)
except Exception:
    can_ok = False

# ==========================================================
# 2. GPS NEO-6M (UART1: RX=18, TX=17 · 9600 baud)
# ==========================================================
gps_uart = UART(1, baudrate=9600, rx=Pin(18), tx=Pin(17), rxbuf=4096)
nmea_buf = b""
gps_fix = False
gps_lat = 0.0
gps_lon = 0.0
gps_speed_kmh = 0.0
gps_sats = 0
last_gps_lat = None
last_gps_lon = None

# ==========================================================
# 3. ESP32-CAM EN RETROVISOR (UART2: TX=4 -> U0R, RX=5 <- U0T)
# ==========================================================
cam_uart = UART(2, baudrate=115200, tx=Pin(4), rx=Pin(5), rxbuf=1024)
cam_buf = b""
cam_ready = False
cam_occupied = 0
cam_score = 0
cam_last_file = ""

# ==========================================================
# 4. MOTOR DE VIAJES (RAFAGA AL CERRAR PUERTA + 2 CONFIRMACIONES)
# ==========================================================
# Reglas de puertas configurables desde la app (por defecto UCH Renault Logan 0x60D)
door_rules = [
    {"name": "Puerta Acompañante", "can_id": 0x60D, "byte": 0, "bit": 4, "active": 1},
    {"name": "Puerta Trasera Izq", "can_id": 0x60D, "byte": 0, "bit": 5, "active": 1},
    {"name": "Puerta Trasera Der", "can_id": 0x60D, "byte": 0, "bit": 6, "active": 1},
]

door_was_open = False
door_currently_open = False
door_opened_recently = False
last_door_name = ""

# Estado de rafaga de fotos al cerrar la puerta:
# +2 seg primera foto (con luz de techo encendida), luego 1 foto cada 5 seg hasta 60 seg.
# Corta temprano apenas 2 fotos seguidas coincidan (1,1 o 0,0).
burst_active = False
burst_end_ms = 0
burst_next_check_ms = 0
burst_consec_occ = 0
burst_consec_empty = 0
burst_shots_taken = 0

trip_state = "LIBRE"  # LIBRE | VERIFICANDO | EN_VIAJE
trip_count = 0
trip_start_ms = 0
trip_distance_km = 0.0
trip_start_lat = 0.0
trip_start_lon = 0.0
trip_start_photo = ""
trip_history = []


def load_saved_trips():
    global trip_history, trip_count
    try:
        with open("trips.json", "r") as f:
            trip_history = json.load(f)
            trip_count = len(trip_history)
    except Exception:
        trip_history = []
        trip_count = 0


def save_trip_record(rec):
    global trip_history, trip_count
    trip_history.append(rec)
    if len(trip_history) > 30:
        trip_history = trip_history[-30:]
    trip_count += 1
    try:
        with open("trips.json", "w") as f:
            json.dump(trip_history, f)
    except Exception:
        pass


load_saved_trips()

obd_values = {0x0C: None, 0x0D: None, 0x05: None, 0x04: None, 0x11: None, 0x2F: None}


def haversine_km(lat1, lon1, lat2, lon2):
    r = 6371.0
    dlat = math.radians(lat2 - lat1)
    dlon = math.radians(lon2 - lon1)
    a = math.sin(dlat / 2) ** 2 + math.cos(math.radians(lat1)) * math.cos(math.radians(lat2)) * math.sin(dlon / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(a)))


def nmea_to_dec(raw, hemi):
    val = float(raw)
    deg = int(val // 100)
    dec = deg + (val - deg * 100) / 60.0
    if hemi in ("S", "W"):
        dec = -dec
    return dec


def start_camera_burst(first_delay_ms=2000):
    """Inicia ventana de verificacion de 60s sacando 1 foto cada 5s (primera a +2s)."""
    global burst_active, burst_end_ms, burst_next_check_ms
    global burst_consec_occ, burst_consec_empty, burst_shots_taken, trip_state
    now = time.ticks_ms()
    burst_active = True
    burst_end_ms = time.ticks_add(now, 60000)
    burst_next_check_ms = time.ticks_add(now, first_delay_ms)
    burst_consec_occ = 0
    burst_consec_empty = 0
    burst_shots_taken = 0
    if trip_state == "LIBRE":
        trip_state = "VERIFICANDO"
    print("RAFAGA_INICIADA_60S")


def stop_camera_burst():
    global burst_active, burst_consec_occ, burst_consec_empty
    burst_active = False
    burst_consec_occ = 0
    burst_consec_empty = 0


def poll_gps():
    global nmea_buf, gps_fix, gps_lat, gps_lon, gps_speed_kmh, gps_sats
    global last_gps_lat, last_gps_lon, trip_distance_km
    if not gps_uart.any():
        return
    try:
        chunk = gps_uart.read()
        if not chunk:
            return
        nmea_buf += chunk
        if len(nmea_buf) > 2048:
            nmea_buf = nmea_buf[-512:]
        while b"\n" in nmea_buf:
            line, nmea_buf = nmea_buf.split(b"\n", 1)
            text = line.decode("utf-8", "ignore").strip()
            if text.startswith("$GP") or text.startswith("$GN"):
                print(text)
                parts = text.split(",")
                if (text.startswith("$GPRMC") or text.startswith("$GNRMC")) and len(parts) > 7:
                    gps_fix = (parts[2] == "A")
                    if gps_fix and parts[3] and parts[5]:
                        try:
                            new_lat = nmea_to_dec(parts[3], parts[4])
                            new_lon = nmea_to_dec(parts[5], parts[6])
                            if parts[7]:
                                gps_speed_kmh = float(parts[7]) * 1.852
                            if trip_state == "EN_VIAJE" and last_gps_lat is not None and gps_speed_kmh > 3.0:
                                step_km = haversine_km(last_gps_lat, last_gps_lon, new_lat, new_lon)
                                if 0.005 < step_km < 1.0:
                                    trip_distance_km += step_km
                            gps_lat = new_lat
                            gps_lon = new_lon
                            last_gps_lat = new_lat
                            last_gps_lon = new_lon
                        except Exception:
                            pass
                elif (text.startswith("$GPGGA") or text.startswith("$GNGGA")) and len(parts) > 7:
                    if parts[7]:
                        try:
                            gps_sats = int(parts[7])
                        except Exception:
                            pass
    except Exception:
        pass


def check_doors_from_can():
    global door_was_open, door_currently_open, door_opened_recently, last_door_name
    any_open = False
    opened_name = ""

    for rule in door_rules:
        data = can_cache.get(rule["can_id"])
        if data and rule["byte"] < len(data):
            bit_val = (data[rule["byte"]] >> rule["bit"]) & 1
            if bit_val == rule["active"]:
                any_open = True
                opened_name = rule["name"]
                break

    door_currently_open = any_open
    if any_open:
        last_door_name = opened_name
        door_opened_recently = True

    # Momento exacto: la puerta se acaba de CERRAR -> arrancar rafaga (+2s, cada 5s hasta 60s)
    if door_was_open and not any_open:
        door_opened_recently = False
        start_camera_burst(2000)
    # Respaldo: si dejaron puerta mal cerrada y el auto ya circulo > 15 km/h
    elif door_opened_recently and not burst_active and gps_speed_kmh > 15.0:
        door_opened_recently = False
        start_camera_burst(500)

    door_was_open = any_open


def send_cam_cmd(cmd_str):
    try:
        cam_uart.write((cmd_str + "\n").encode())
    except Exception:
        pass


def handle_cam_result(occupied, score, fname):
    global trip_state, trip_start_ms, trip_distance_km, trip_start_lat, trip_start_lon, trip_start_photo
    global cam_occupied, cam_score, cam_last_file
    global burst_consec_occ, burst_consec_empty
    cam_occupied = occupied
    cam_score = score
    cam_last_file = fname

    if burst_active:
        if occupied == 1:
            burst_consec_occ += 1
            burst_consec_empty = 0
        else:
            burst_consec_empty += 1
            burst_consec_occ = 0

        # Confirmado por 2 fotos seguidas con pasajero -> INICIAR VIAJE y cortar rafaga
        if burst_consec_occ >= 2:
            if trip_state in ("LIBRE", "VERIFICANDO"):
                trip_state = "EN_VIAJE"
                trip_start_ms = time.ticks_ms()
                trip_distance_km = 0.0
                trip_start_lat = gps_lat
                trip_start_lon = gps_lon
                trip_start_photo = fname
                print("EVENTO_VIAJE_INICIADO", score, fname)
            stop_camera_burst()
            return

        # Confirmado por 2 fotos seguidas asientos vacios -> CERRAR VIAJE o descartar falsa alarma
        if burst_consec_empty >= 2:
            if trip_state == "EN_VIAJE":
                dur_sec = int(time.ticks_diff(time.ticks_ms(), trip_start_ms) / 1000)
                rec = {
                    "id": trip_count + 1,
                    "km": round(trip_distance_km, 2),
                    "sec": dur_sec,
                    "door": last_door_name,
                    "s_lat": round(trip_start_lat, 5),
                    "s_lon": round(trip_start_lon, 5),
                    "e_lat": round(gps_lat, 5),
                    "e_lon": round(gps_lon, 5),
                    "img_in": trip_start_photo,
                    "img_out": fname,
                }
                save_trip_record(rec)
                trip_state = "LIBRE"
                trip_distance_km = 0.0
                print("EVENTO_VIAJE_FINALIZADO", rec)
            elif trip_state == "VERIFICANDO":
                trip_state = "LIBRE"
                print("FALSA_ALARMA_DESCARTADA")
            stop_camera_burst()
            return


def poll_cam():
    global cam_buf, cam_ready, burst_next_check_ms, burst_shots_taken, trip_state

    if burst_active:
        now = time.ticks_ms()
        if time.ticks_diff(now, burst_end_ms) >= 0:
            # Fin de ventana de 60 segundos sin doble confirmacion
            if trip_state == "VERIFICANDO":
                trip_state = "LIBRE"
            stop_camera_burst()
        elif time.ticks_diff(now, burst_next_check_ms) >= 0:
            burst_shots_taken += 1
            burst_next_check_ms = time.ticks_add(now, 5000)  # 1 foto cada 5 segundos
            send_cam_cmd("CHECK")

    if not cam_uart.any():
        return
    try:
        chunk = cam_uart.read()
        if not chunk:
            return
        cam_buf += chunk
        if len(cam_buf) > 512:
            cam_buf = cam_buf[-256:]
        while b"\n" in cam_buf:
            line, cam_buf = cam_buf.split(b"\n", 1)
            text = line.decode("utf-8", "ignore").strip()
            if text.startswith("CAM:READY"):
                cam_ready = True
            elif text.startswith("CAM:OCCUPIED="):
                occ, scr, fn = 0, 0, ""
                for tok in text[4:].split(","):
                    if tok.startswith("OCCUPIED="):
                        occ = int(tok.split("=")[1])
                    elif tok.startswith("SCORE="):
                        scr = int(tok.split("=")[1])
                    elif tok.startswith("FILE="):
                        fn = tok.split("=")[1]
                handle_cam_result(occ, scr, fn)
    except Exception:
        pass


def poll_can():
    if not can_ok or can is None:
        return
    for _ in range(14):
        cid, data = can.receive_message()
        if cid is None:
            break
        if cid in can_cache or len(can_cache) < 40:
            can_cache[cid] = data
        if 0x7E8 <= cid <= 0x7EF and len(data) >= 4 and data[1] == 0x41:
            pid = data[2]
            if pid == 0x0C and len(data) >= 5:
                obd_values[0x0C] = (data[3], data[4])
            elif pid in obd_values:
                obd_values[pid] = data[3]
    check_doors_from_can()


def request_obd_pid(pid):
    if not can_ok or can is None:
        return
    try:
        can.send_message(0x7DF, bytes([0x02, 0x01, pid, 0x00, 0x00, 0x00, 0x00, 0x00]))
        t0 = time.ticks_ms()
        while time.ticks_diff(time.ticks_ms(), t0) < 45:
            poll_can()
            time.sleep_ms(3)
    except Exception:
        pass


# ==========================================================
# 5. BLUETOOTH LE (BLE) - ELM327 + CAN UNIVERSAL + VIAJES
# ==========================================================
ble = ubluetooth.BLE()
ble.active(True)

SERVICE_UUID = ubluetooth.UUID('0000fff0-0000-1000-8000-00805f9b34fb')
CHAR_TX = (ubluetooth.UUID('0000fff1-0000-1000-8000-00805f9b34fb'), ubluetooth.FLAG_NOTIFY | ubluetooth.FLAG_READ)
CHAR_RX = (ubluetooth.UUID('0000fff2-0000-1000-8000-00805f9b34fb'), ubluetooth.FLAG_WRITE | ubluetooth.FLAG_WRITE_NO_RESPONSE)
SERVICE = (SERVICE_UUID, (CHAR_TX, CHAR_RX),)
((tx_handle, rx_handle),) = ble.gatts_register_services((SERVICE,))

conn_handle = None
rx_buffer = b""


def adv():
    name = b"OBDII-ESP32"
    payload = bytearray([2, 1, 6, len(name) + 1, 9]) + name
    ble.gap_advertise(100000, payload)


def ble_irq(event, data):
    global conn_handle, rx_buffer
    if event == 1:
        conn_handle, _, _ = data
    elif event == 2:
        conn_handle = None
        adv()
    elif event == 3:
        conn_handle, attr_handle = data
        if attr_handle == rx_handle:
            rx_buffer += ble.gatts_read(rx_handle)


ble.irq(ble_irq)
adv()


def send_reply(msg):
    global conn_handle
    if conn_handle is not None:
        try:
            full = (msg + "\r\r>").encode()
            for i in range(0, len(full), 20):
                ble.gatts_notify(conn_handle, tx_handle, full[i:i + 20])
                time.sleep_ms(12)
        except Exception:
            pass


def build_can_snapshot_str():
    if not can_cache:
        return "NO DATA"
    parts = []
    for cid, data in can_cache.items():
        hex_bytes = "".join("%02X" % b for b in data)
        parts.append("%03X:%s" % (cid, hex_bytes))
    return ";".join(parts)


def process_cmd(cmd):
    global can_ok, can_bitrate
    c = cmd.strip().upper().replace(" ", "")
    if not c:
        return

    # --- Comandos extendidos Universal CAN / Viajes / Camara ---
    if c == "ATCANSNAP":
        send_reply(build_can_snapshot_str())
        return
    if c.startswith("ATCANRATE"):
        if "125" in c:
            rate = 125
        elif "250" in c:
            rate = 250
        else:
            rate = 500
        if can is not None:
            can_cache.clear()
            can_bitrate = rate
            can_ok = can.init_can(rate, MCP2515.MODE_NORMAL)
            send_reply("OK" if can_ok else "ERR")
        else:
            send_reply("ERR")
        return
    if c == "ATGPS":
        send_reply("GPS:%d,%.6f,%.6f,%.1f,%d" % (1 if gps_fix else 0, gps_lat, gps_lon, gps_speed_kmh, gps_sats))
        return
    if c == "ATTRIP":
        dur = int(time.ticks_diff(time.ticks_ms(), trip_start_ms) / 1000) if trip_state == "EN_VIAJE" else 0
        send_reply(
            "TRIP:%s,%d,%.2f,%d,%d,%d,%d,%s"
            % (trip_state, trip_count, trip_distance_km, dur, cam_occupied, cam_score, 1 if door_currently_open else 0, cam_last_file)
        )
        return
    if c == "ATTRIPLIST":
        send_reply(json.dumps(trip_history[-5:]))
        return
    if c == "ATCAMCAL":
        send_cam_cmd("CAL")
        send_reply("OK")
        return
    if c == "ATCAMCHK":
        send_cam_cmd("CHECK")
        send_reply("OK")
        return
    if c == "ATCAMBURST":
        start_camera_burst(500)
        send_reply("OK")
        return
    if c.startswith("ATDOORCFG"):
        # Formato: ATDOORCFG60D,0,3,1
        try:
            vals = c.replace("ATDOORCFG", "").split(",")
            door_rules.append({
                "name": "Puerta Aprendida",
                "can_id": int(vals[0], 16),
                "byte": int(vals[1]),
                "bit": int(vals[2]),
                "active": int(vals[3]),
            })
            send_reply("OK")
        except Exception:
            send_reply("ERR")
        return

    # --- Comandos estandar ELM327 OBD-II ---
    if c in ("ATZ", "ATWS"):
        send_reply("ELM327 v1.5")
    elif c in ("ATDP", "ATDPN"):
        send_reply("ISO 15765-4 (CAN 11/%d)" % can_bitrate)
    elif c == "ATRV":
        send_reply("13.8V")
    elif c.startswith("AT"):
        send_reply("OK")
    elif c == "0100":
        send_reply("41 00 BE 3E B8 11")
    elif c == "0120":
        send_reply("41 20 80 02 00 01")
    elif c == "010C":
        request_obd_pid(0x0C)
        if obd_values[0x0C] is not None:
            a, b = obd_values[0x0C]
            send_reply("41 0C %02X %02X" % (a, b))
        else:
            send_reply("41 0C 00 00")
    elif c == "010D":
        request_obd_pid(0x0D)
        if obd_values[0x0D] is not None:
            send_reply("41 0D %02X" % obd_values[0x0D])
        else:
            send_reply("41 0D %02X" % min(255, max(0, int(gps_speed_kmh))))
    elif c == "0105":
        request_obd_pid(0x05)
        if obd_values[0x05] is not None:
            send_reply("41 05 %02X" % obd_values[0x05])
        else:
            send_reply("41 05 7D")
    elif c == "0104":
        request_obd_pid(0x04)
        val = obd_values[0x04] if obd_values[0x04] is not None else 0
        send_reply("41 04 %02X" % val)
    elif c == "0111":
        request_obd_pid(0x11)
        val = obd_values[0x11] if obd_values[0x11] is not None else 0
        send_reply("41 11 %02X" % val)
    elif c == "012F":
        request_obd_pid(0x2F)
        if obd_values[0x2F] is not None:
            send_reply("41 2F %02X" % obd_values[0x2F])
        else:
            send_reply("NO DATA")
    elif c == "03":
        send_reply("43 00")
    elif c == "04":
        send_reply("44")
    else:
        send_reply("NO DATA")


print("ESP32_UNIVERSAL_CAN_BURST_READY", "CAN_OK=" + str(can_ok))

while True:
    poll_can()
    poll_gps()
    poll_cam()

    if b"\r" in rx_buffer or b"\n" in rx_buffer:
        parts = rx_buffer.replace(b"\r", b"\n").split(b"\n")
        rx_buffer = parts[-1]
        for p in parts[:-1]:
            cmd_str = p.decode("utf-8", "ignore")
            if cmd_str.strip():
                process_cmd(cmd_str)

    time.sleep_ms(15)
