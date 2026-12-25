# AutoSense Salta — Sistema de Control Vehicular, Telemetría y Pasajeros

Sistema integral de hardware + aplicación móvil para telemetría vehicular OBD-II/CAN-Bus, rastreo GPS, descubrimiento universal de sensores (puertas, combustible, luces) y detección automática de viajes con cámara de habitáculo.

---

## Arquitectura del Proyecto

```text
├── main.py                      # Firmware ESP32-S3 (MicroPython): BLE ELM327 + MCP2515 + GPS + Motor de Viajes
├── mcp2515.py                   # Driver MCP2515 (8 MHz · 500 / 250 / 125 kbps)
├── gps_parser.py                # Parser NMEA auxiliar
├── gps_mapa_vivo.py             # Visor web local (Leaflet) para monitorear el GPS NEO-6M en vivo por USB
├── esp32_cam_pasajeros/         # Firmware C++ para ESP32-CAM (OV3660 / OV2640): MJPEG puerto 81 + Detector + SD + OTA
├── s3_usb_programmer/           # Utilidad C++ puente USB-Serial de 32 KB para flashear ESP32-CAM usando el ESP32-S3
└── app/                         # Aplicación móvil/web (React + Vite + Tailwind + Capacitor Android BLE)
```

---

## Hardware y Pinout Definitivo (ESP32-S3-N16R8)

| Módulo | Pines del Módulo | Conexión | Notas |
| :--- | :--- | :--- | :--- |
| **Alimentación (LM2596S)** | `OUT+` (5.0V) / `OUT-` (GND) | `5V` y `GND` de todas las placas | Calibrar a **5.0V** con tester antes de conectar |
| **MCP2515 (8 MHz)** | `CS / SI / SCK / SO` | ESP32-S3 **`10 / 11 / 12 / 13`** | Sacar jumper amarillo **`J1`** al conectar al auto |
| **MCP2515 ↔ OBD-II** | Bornera `H` / `L` | **Pin 6 (`CAN_H`)** / **Pin 14 (`CAN_L`)** | Probado para Renault Logan 1.6 SCe (500 kbps) y universal |
| **GPS NEO-6M** | `TX` / `RX` | ESP32-S3 **`18`** / **`17`** (UART1) | Alimentar en `5V` + `GND` común |
| **ESP32-CAM (`OV3660`)** | `U0T` / `U0R` | ESP32-S3 **`5`** / **`4`** (UART2) | Usar `GND` verdadero (no `GND/R`) |

---

## Lógica de Control de Viajes (Cruce Puerta + Cámara + GPS)

1. Al **cerrarse una puerta** detectada por el MCP2515, el ESP32-S3 inicia una ráfaga de verificación de hasta 60 segundos (**+2 s** primera foto aprovechando la luz de cortesía del techo, luego **1 foto cada 5 s**).
2. La **ESP32-CAM (`OV3660`)** evalúa presencia en la zona de asientos compensando cambios de iluminación día/noche y guarda la foto evidencia en la MicroSD.
3. Cuando **2 fotos seguidas** confirman presencia (`OCCUPIED=1`), se inicia el viaje y se acumulan km por GPS; al detenerse, abrir/cerrar puerta y confirmar asientos vacíos (`OCCUPIED=0`), se cierra y guarda el viaje.

---

## Desarrollo de la App (`app/`)

```bash
cd app
npm install
npm run dev          # Servidor web local en http://localhost:3000
npm run build        # Build de producción
npx cap sync android # Sincronizar con proyecto Android
```

### Secciones clave agregadas:
* **Descubridor Universal de Sensores (`MCP2515`):** Auto-detección de velocidad CAN (`500 / 250 / 125 kbps`), aprendizaje sin programar de sensores **Digitales (ON/OFF)** (puertas, baúl, freno de mano, luces, cinturón) y **Analógicos (%)** (nivel de combustible, GNC, pedal de freno), con sincronización `ATDOORCFG` al ESP32-S3.
* **Control de Viajes & Cámara (`Viajes`):** Cruce en vivo Puerta + ESP32-CAM + GPS, calibración de asientos vacíos, historial de viajes y visor de cámara.
* **Base de vehículos argentinos:** Incluye perfil completo del **Renault Logan Life / Zen / Intens 1.6 16V SCe (2019–2025, H4M)**.
