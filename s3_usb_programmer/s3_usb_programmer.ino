#include <Arduino.h>

static uint8_t bufA[1024];
static uint8_t bufB[1024];

// Puente transparente de alta capacidad (32 KB buffers) RX=5 (U0T CAM), TX=4 (U0R CAM)
void setup() {
  Serial.setRxBufferSize(32768);
  Serial.setTxBufferSize(16384);
  Serial.begin(115200);

  Serial1.setRxBufferSize(16384);
  Serial1.setTxBufferSize(32768);
  Serial1.begin(115200, SERIAL_8N1, 5, 4);
}

void loop() {
  int n = Serial.available();
  if (n > 0) {
    if (n > (int)sizeof(bufA)) n = sizeof(bufA);
    int r = Serial.readBytes(bufA, n);
    if (r > 0) Serial1.write(bufA, r);
  }
  int m = Serial1.available();
  if (m > 0) {
    if (m > (int)sizeof(bufB)) m = sizeof(bufB);
    int r = Serial1.readBytes(bufB, m);
    if (r > 0) Serial.write(bufB, r);
  }
}
