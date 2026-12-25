/*
 * ESP32-CAM (OV3660 / OV2640) — PRODUCCION: Video MJPEG Fluido (15-25 FPS) + Detector de Pasajeros
 *
 * - Puerto 80: Panel web + /capture + /cal + /check + /status
 * - Puerto 81: /stream (MJPEG continuo con doble buffer PSRAM, baja latencia)
 * - UART (115200): Comunicacion con ESP32-S3 (CAL, CHECK, STATUS)
 * - Deteccion de pasajeros decodificando el propio JPEG en RAM (sin cambiar pixel_format del OV3660)
 */

#include "Arduino.h"
#include <WiFi.h>
#include <ArduinoOTA.h>
#include "FS.h"
#include "SD_MMC.h"
#include "esp_camera.h"
#include "img_converters.h"
#include "esp_http_server.h"

// Pines AI-THINKER ESP32-CAM
#define PWDN_GPIO_NUM     32
#define RESET_GPIO_NUM    -1
#define XCLK_GPIO_NUM      0
#define SIOD_GPIO_NUM     26
#define SIOC_GPIO_NUM     27
#define Y9_GPIO_NUM       35
#define Y8_GPIO_NUM       34
#define Y7_GPIO_NUM       39
#define Y6_GPIO_NUM       36
#define Y5_GPIO_NUM       21
#define Y4_GPIO_NUM       19
#define Y3_GPIO_NUM       18
#define Y2_GPIO_NUM        5
#define VSYNC_GPIO_NUM    25
#define HREF_GPIO_NUM     23
#define PCLK_GPIO_NUM     22

#define GRID_W 16
#define GRID_H 12
#define GRID_SIZE (GRID_W * GRID_H)
#define PASSENGER_THRESHOLD 22

#define PART_BOUNDARY "123456789000000000000987654321"
static const char* STREAM_CONTENT_TYPE = "multipart/x-mixed-replace;boundary=" PART_BOUNDARY;
static const char* STREAM_BOUNDARY = "\r\n--" PART_BOUNDARY "\r\n";
static const char* STREAM_PART = "Content-Type: image/jpeg\r\nContent-Length: %u\r\n\r\n";

uint8_t refGrid[GRID_SIZE];
bool isCalibrated = false;
bool sdReady = false;
bool camReady = false;
esp_err_t lastCamErr = ESP_OK;
uint16_t sensorPid = 0;
uint32_t photoCounter = 0;
int lastScore = 0;
int lastOccupied = 0;

const char* AP_SSID = "LOGAN_CAM_INTERIOR";

httpd_handle_t ui_httpd = NULL;
httpd_handle_t stream_httpd = NULL;

bool initCameraProduction() {
  pinMode(PWDN_GPIO_NUM, OUTPUT);
  digitalWrite(PWDN_GPIO_NUM, HIGH);
  delay(40);
  digitalWrite(PWDN_GPIO_NUM, LOW);
  delay(80);

  // Probamos 16 MHz primero (mas FPS en OV3660), fallback a 10 MHz
  const int freqs[] = {16000000, 10000000, 12000000};
  bool hasPsram = psramFound();

  for (int i = 0; i < 3; i++) {
    camera_config_t config;
    memset(&config, 0, sizeof(config));
    config.ledc_channel = LEDC_CHANNEL_0;
    config.ledc_timer = LEDC_TIMER_0;
    config.pin_d0 = Y2_GPIO_NUM;
    config.pin_d1 = Y3_GPIO_NUM;
    config.pin_d2 = Y4_GPIO_NUM;
    config.pin_d3 = Y5_GPIO_NUM;
    config.pin_d4 = Y6_GPIO_NUM;
    config.pin_d5 = Y7_GPIO_NUM;
    config.pin_d6 = Y8_GPIO_NUM;
    config.pin_d7 = Y9_GPIO_NUM;
    config.pin_xclk = XCLK_GPIO_NUM;
    config.pin_pclk = PCLK_GPIO_NUM;
    config.pin_vsync = VSYNC_GPIO_NUM;
    config.pin_href = HREF_GPIO_NUM;
    config.pin_sccb_sda = SIOD_GPIO_NUM;
    config.pin_sccb_scl = SIOC_GPIO_NUM;
    config.pin_pwdn = PWDN_GPIO_NUM;
    config.pin_reset = RESET_GPIO_NUM;
    config.xclk_freq_hz = freqs[i];
    config.pixel_format = PIXFORMAT_JPEG;
    // HVGA (480x320) en doble buffer PSRAM: excelente nitidez panoramica y ~15-20 FPS reales
    config.frame_size = hasPsram ? FRAMESIZE_HVGA : FRAMESIZE_QVGA;
    config.jpeg_quality = 16;
    config.fb_count = hasPsram ? 2 : 1;
    config.fb_location = hasPsram ? CAMERA_FB_IN_PSRAM : CAMERA_FB_IN_DRAM;
    config.grab_mode = CAMERA_GRAB_LATEST;

    esp_err_t err = esp_camera_init(&config);
    lastCamErr = err;
    if (err == ESP_OK) {
      sensor_t* s = esp_camera_sensor_get();
      if (s) {
        sensorPid = s->id.PID;
        if (s->id.PID == OV3660_PID) {
          s->set_vflip(s, 1);
          s->set_brightness(s, 1);
          s->set_saturation(s, -1);
        }
      }
      return true;
    }
    esp_camera_deinit();
    delay(60);
  }
  return false;
}

// Decodifica un frame JPEG a RGB888 en PSRAM y calcula la grilla 16x12 normalizada de luminancia
// Nunca cambia el PIXFORMAT del OV3660, por lo que es rapido y 100% estable.
bool computeGridFromFrame(camera_fb_t* fb, uint8_t* outGrid) {
  if (!fb || !fb->buf || fb->len == 0) return false;

  size_t w = fb->width;
  size_t h = fb->height;
  if (w == 0 || h == 0) {
    w = 480;
    h = 320;
  }

  uint8_t* rgb = (uint8_t*)ps_malloc(w * h * 3);
  if (!rgb) return false;

  bool ok = fmt2rgb888(fb->buf, fb->len, fb->format, rgb);
  if (!ok) {
    free(rgb);
    return false;
  }

  uint32_t totalSum = 0;
  uint8_t rawBlocks[GRID_SIZE];
  size_t cellW = w / GRID_W;
  size_t cellH = h / GRID_H;

  for (int gy = 0; gy < GRID_H; gy++) {
    for (int gx = 0; gx < GRID_W; gx++) {
      uint32_t sum = 0;
      uint32_t cnt = 0;
      // Submuestreo paso 4 para maxima velocidad (~8 ms total)
      for (size_t y = gy * cellH; y < (gy + 1) * cellH; y += 4) {
        for (size_t x = gx * cellW; x < (gx + 1) * cellW; x += 4) {
          size_t idx = (y * w + x) * 3;
          uint8_t luma = (uint8_t)((rgb[idx] + rgb[idx + 1] + rgb[idx + 2]) / 3);
          sum += luma;
          cnt++;
        }
      }
      uint8_t avg = cnt > 0 ? (uint8_t)(sum / cnt) : 0;
      rawBlocks[gy * GRID_W + gx] = avg;
      totalSum += avg;
    }
  }
  free(rgb);

  int meanVal = (int)(totalSum / GRID_SIZE);
  for (int i = 0; i < GRID_SIZE; i++) {
    int centered = (int)rawBlocks[i] - meanVal + 128;
    if (centered < 0) centered = 0;
    if (centered > 255) centered = 255;
    outGrid[i] = (uint8_t)centered;
  }
  return true;
}

String saveBufferToSd(camera_fb_t* fb) {
  if (!sdReady || !fb) return "NO_SD";
  photoCounter++;
  char fname[32];
  snprintf(fname, sizeof(fname), "/ev_%04lu.jpg", (unsigned long)photoCounter);
  File file = SD_MMC.open(fname, FILE_WRITE);
  if (!file) return "ERR_OPEN";
  file.write(fb->buf, fb->len);
  file.close();
  return String(fname + 1);
}

int computeOccupancyScore(const uint8_t* curGrid) {
  if (!isCalibrated) return 0;
  int changedCells = 0;
  int activeCells = 0;
  for (int gy = 2; gy < GRID_H; gy++) {
    for (int gx = 1; gx < GRID_W - 1; gx++) {
      int idx = gy * GRID_W + gx;
      if (abs((int)curGrid[idx] - (int)refGrid[idx]) > 18) changedCells++;
      activeCells++;
    }
  }
  return activeCells > 0 ? (changedCells * 100) / activeCells : 0;
}

bool doCalibrateNow() {
  if (!camReady) return false;
  camera_fb_t* fb = esp_camera_fb_get();
  if (!fb) return false;
  bool ok = computeGridFromFrame(fb, refGrid);
  esp_camera_fb_return(fb);
  if (ok) {
    isCalibrated = true;
    lastOccupied = 0;
    lastScore = 0;
  }
  return ok;
}

bool doCheckNow(String& outFile) {
  if (!camReady) return false;
  camera_fb_t* fb = esp_camera_fb_get();
  if (!fb) return false;
  uint8_t curGrid[GRID_SIZE];
  bool ok = computeGridFromFrame(fb, curGrid);
  if (ok) {
    lastScore = computeOccupancyScore(curGrid);
    lastOccupied = (lastScore >= PASSENGER_THRESHOLD) ? 1 : 0;
    outFile = saveBufferToSd(fb);
  }
  esp_camera_fb_return(fb);
  return ok;
}

static const char INDEX_HTML[] PROGMEM = R"rawliteral(
<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Cámara Retrovisor — Logan 2025</title>
<style>
  body{margin:0;background:#0b1120;color:#e2e8f0;font-family:system-ui,sans-serif;text-align:center;padding:12px}
  h2{color:#38bdf8;margin:6px 0 10px;font-size:18px}
  .box{max-width:680px;margin:0 auto;background:#162033;border:1px solid #24324a;border-radius:14px;padding:12px}
  img{width:100%;border-radius:10px;background:#000;min-height:220px;object-fit:contain}
  .row{display:flex;gap:8px;margin-top:10px;justify-content:center;flex-wrap:wrap}
  button{padding:10px 14px;border:none;border-radius:10px;font-weight:700;cursor:pointer;font-size:13px}
  .b1{background:#0284c7;color:#fff}
  .b2{background:#10b981;color:#052e16}
  .status{margin-top:10px;padding:9px;border-radius:10px;background:#0b1120;font-family:monospace;font-size:12px}
</style>
</head>
<body>
  <div class="box">
    <h2>Cámara Retrovisor (OV3660) · Stream MJPEG Fluido</h2>
    <img id="stream" alt="Conectando video fluido..."/>
    <div class="status" id="st">Listo · Stream MJPEG activo en puerto 81</div>
    <div class="row">
      <button class="b1" onclick="doCal()">Calibrar Asientos Vacíos</button>
      <button class="b2" onclick="doCheck()">Detectar Pasajero Ahora</button>
    </div>
  </div>
<script>
  document.getElementById('stream').src = 'http://' + window.location.hostname + ':81/stream';
  async function doCal(){
    const r = await fetch('/cal');
    document.getElementById('st').textContent = await r.text();
  }
  async function doCheck(){
    const r = await fetch('/check');
    document.getElementById('st').textContent = await r.text();
  }
</script>
</body>
</html>
)rawliteral";

static esp_err_t index_handler(httpd_req_t* req) {
  httpd_resp_set_type(req, "text/html; charset=utf-8");
  return httpd_resp_send(req, INDEX_HTML, HTTPD_RESP_USE_STRLEN);
}

static esp_err_t capture_handler(httpd_req_t* req) {
  camera_fb_t* fb = esp_camera_fb_get();
  if (!fb) {
    httpd_resp_send_500(req);
    return ESP_FAIL;
  }
  httpd_resp_set_type(req, "image/jpeg");
  httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
  esp_err_t res = httpd_resp_send(req, (const char*)fb->buf, fb->len);
  esp_camera_fb_return(fb);
  return res;
}

static esp_err_t cal_handler(httpd_req_t* req) {
  httpd_resp_set_type(req, "text/plain");
  httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
  if (doCalibrateNow()) {
    return httpd_resp_sendstr(req, "CALIBRADO OK: Asientos vacios guardados");
  }
  return httpd_resp_sendstr(req, "Error al calibrar");
}

static esp_err_t check_handler(httpd_req_t* req) {
  httpd_resp_set_type(req, "text/plain");
  httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
  String fn;
  if (!doCheckNow(fn)) {
    return httpd_resp_sendstr(req, "Error captura");
  }
  char msg[128];
  snprintf(msg, sizeof(msg), "%s | Score: %d%% | Foto: %s",
           lastOccupied ? "PASAJERO DETECTADO" : "ASIENTOS VACIOS", lastScore, fn.c_str());
  return httpd_resp_sendstr(req, msg);
}

static esp_err_t status_handler(httpd_req_t* req) {
  httpd_resp_set_type(req, "text/plain");
  httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
  char buf[160];
  snprintf(buf, sizeof(buf), "%s | Score:%d%% | Cam:%s(PID:0x%X) | Cal:%d | PSRAM:%d | SD:%d",
           lastOccupied ? "OCUPADO" : "VACIO", lastScore,
           camReady ? "OK" : "FAIL", sensorPid, isCalibrated ? 1 : 0,
           psramFound() ? 1 : 0, sdReady ? 1 : 0);
  return httpd_resp_sendstr(req, buf);
}

static esp_err_t stream_handler(httpd_req_t* req) {
  camera_fb_t* fb = NULL;
  esp_err_t res = ESP_OK;
  char part_buf[64];

  res = httpd_resp_set_type(req, STREAM_CONTENT_TYPE);
  if (res != ESP_OK) return res;
  httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");

  while (true) {
    fb = esp_camera_fb_get();
    if (!fb) {
      res = ESP_FAIL;
      break;
    }
    res = httpd_resp_send_chunk(req, STREAM_BOUNDARY, strlen(STREAM_BOUNDARY));
    if (res == ESP_OK) {
      size_t hlen = snprintf(part_buf, sizeof(part_buf), STREAM_PART, (unsigned)fb->len);
      res = httpd_resp_send_chunk(req, part_buf, hlen);
    }
    if (res == ESP_OK) {
      res = httpd_resp_send_chunk(req, (const char*)fb->buf, fb->len);
    }
    esp_camera_fb_return(fb);
    if (res != ESP_OK) break;
  }
  return res;
}

void startCameraServers() {
  httpd_config_t config = HTTPD_DEFAULT_CONFIG();
  config.server_port = 80;
  config.ctrl_port = 32768;

  httpd_uri_t index_uri   = { .uri = "/",        .method = HTTP_GET, .handler = index_handler,   .user_ctx = NULL };
  httpd_uri_t capture_uri = { .uri = "/capture", .method = HTTP_GET, .handler = capture_handler, .user_ctx = NULL };
  httpd_uri_t cal_uri     = { .uri = "/cal",     .method = HTTP_GET, .handler = cal_handler,     .user_ctx = NULL };
  httpd_uri_t check_uri   = { .uri = "/check",   .method = HTTP_GET, .handler = check_handler,   .user_ctx = NULL };
  httpd_uri_t status_uri  = { .uri = "/status",  .method = HTTP_GET, .handler = status_handler,  .user_ctx = NULL };

  if (httpd_start(&ui_httpd, &config) == ESP_OK) {
    httpd_register_uri_handler(ui_httpd, &index_uri);
    httpd_register_uri_handler(ui_httpd, &capture_uri);
    httpd_register_uri_handler(ui_httpd, &cal_uri);
    httpd_register_uri_handler(ui_httpd, &check_uri);
    httpd_register_uri_handler(ui_httpd, &status_uri);
  }

  config.server_port = 81;
  config.ctrl_port = 32769;
  httpd_uri_t stream_uri = { .uri = "/stream", .method = HTTP_GET, .handler = stream_handler, .user_ctx = NULL };
  if (httpd_start(&stream_httpd, &config) == ESP_OK) {
    httpd_register_uri_handler(stream_httpd, &stream_uri);
  }
}

void setup() {
  Serial.begin(115200);
  camReady = initCameraProduction();

  if (SD_MMC.begin("/sdcard", true)) {
    sdReady = true;
  }

  WiFi.mode(WIFI_AP);
  WiFi.setSleep(false); // Maxima velocidad Wi-Fi sin micro-cortes de ahorro de energia
  WiFi.softAP(AP_SSID);

  startCameraServers();

  ArduinoOTA.setHostname("logan-cam-retrovisor");
  ArduinoOTA.begin();

  if (camReady) {
    delay(200);
    doCalibrateNow();
  }

  Serial.printf("CAM:READY,OK=%d,PID=0x%X,CAL=%d,PSRAM=%d\n",
                camReady ? 1 : 0, sensorPid, isCalibrated ? 1 : 0, psramFound() ? 1 : 0);
}

String serialCmd = "";

void processCommand(String cmd) {
  cmd.trim();
  cmd.toUpperCase();
  if (cmd == "CAL") {
    Serial.println(doCalibrateNow() ? "CAM:CAL_OK" : "CAM:CAL_ERR");
  } else if (cmd == "CHECK") {
    String fn;
    if (!doCheckNow(fn)) {
      Serial.println("CAM:ERR_CAP");
      return;
    }
    Serial.printf("CAM:OCCUPIED=%d,SCORE=%d,FILE=%s\n", lastOccupied, lastScore, fn.c_str());
  } else if (cmd == "STATUS") {
    Serial.printf("CAM:STATUS,OK=%d,PID=0x%X,ERR=0x%X,PSRAM=%d,CAL=%d,SD=%d,PHOTOS=%lu\n",
                  camReady ? 1 : 0, sensorPid, (unsigned)lastCamErr, psramFound() ? 1 : 0,
                  isCalibrated ? 1 : 0, sdReady ? 1 : 0, (unsigned long)photoCounter);
  }
}

void loop() {
  ArduinoOTA.handle();
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\n' || c == '\r') {
      if (serialCmd.length() > 0) {
        processCommand(serialCmd);
        serialCmd = "";
      }
    } else {
      serialCmd += c;
    }
  }
  delay(5);
}
