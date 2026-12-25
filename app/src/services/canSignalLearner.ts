/**
 * Motor Universal de Descubrimiento de Sensores CAN-Bus (MCP2515 + ESP32-S3)
 * Compatible con CUALQUIER vehículo (500 / 250 / 125 kbps):
 *  - Sensores DIGITALES (1 bit ON/OFF): puertas, baúl, capot, freno de mano, luces, cinturón, reversa, contacto, A/C.
 *  - Sensores ANALÓGICOS (1 byte 0..255 -> % / valor): combustible, GNC, pedal de freno, ángulo de volante, etc.
 */

export type CanSignalKind = 'digital' | 'analog';

export type CanSignalIconKey =
  | 'door-left'
  | 'door-right'
  | 'trunk'
  | 'lights'
  | 'handbrake'
  | 'seatbelt'
  | 'lock'
  | 'fuel'
  | 'gauge'
  | 'custom';

export interface LearnedCanSignal {
  id: string;
  name: string;
  kind: CanSignalKind; // 'digital' (bit ON/OFF) o 'analog' (byte 0-255 -> %)
  icon: CanSignalIconKey;
  canId: string; // Hex en mayúsculas, ej: "60D", "350", "551"
  byteIndex: number; // 0..7
  // Campos para sensores digitales (bit)
  bitIndex: number; // 0..7
  idleBitValue: 0 | 1;
  activeBitValue: 0 | 1;
  idleLabel: string; // ej: "Cerrada"
  activeLabel: string; // ej: "Abierta"
  // Campos para sensores analógicos (byte continuo, ej: combustible)
  minRawValue?: number; // ej: 0 (tanque vacío)
  maxRawValue?: number; // ej: 255 o 100 (tanque lleno)
  unit?: string; // ej: "%", "L", "°"
  // Integraciones
  triggerCamera: boolean; // Dispara ráfaga ESP32-CAM al activarse/cerrarse
  isDoorForTripCrossCheck?: boolean; // Si true, se sincroniza con ATDOORCFG al ESP32-S3
  vehicleModelHint?: string;
  createdAt: string;
}

export type CanSnapshot = Record<string, number[]>;

export interface BitChangeCandidate {
  canId: string;
  byteIndex: number;
  bitIndex: number;
  idleBitValue: 0 | 1;
  activeBitValue: 0 | 1;
  confidence: 'alta' | 'media';
}

export interface ByteChangeCandidate {
  canId: string;
  byteIndex: number;
  baseValue: number;
  newValue: number;
  delta: number;
  confidence: 'alta' | 'media';
}

const STORAGE_KEY = 'autosense_learned_can_signals_v1';

export const SIGNAL_PRESETS: Array<{
  name: string;
  kind: CanSignalKind;
  icon: CanSignalIconKey;
  idleLabel: string;
  activeLabel: string;
  unit?: string;
  defaultMin?: number;
  defaultMax?: number;
  defaultTriggerCamera: boolean;
  isDoor?: boolean;
}> = [
  // Digitales (Puertas y carrocería)
  { name: 'Puerta Conductor', kind: 'digital', icon: 'door-left', idleLabel: 'Cerrada', activeLabel: 'Abierta', defaultTriggerCamera: true, isDoor: true },
  { name: 'Puerta Acompañante', kind: 'digital', icon: 'door-right', idleLabel: 'Cerrada', activeLabel: 'Abierta', defaultTriggerCamera: true, isDoor: true },
  { name: 'Puerta Trasera Izq.', kind: 'digital', icon: 'door-left', idleLabel: 'Cerrada', activeLabel: 'Abierta', defaultTriggerCamera: true, isDoor: true },
  { name: 'Puerta Trasera Der.', kind: 'digital', icon: 'door-right', idleLabel: 'Cerrada', activeLabel: 'Abierta', defaultTriggerCamera: true, isDoor: true },
  { name: 'Baúl / Portón', kind: 'digital', icon: 'trunk', idleLabel: 'Cerrado', activeLabel: 'Abierto', defaultTriggerCamera: true, isDoor: false },
  { name: 'Freno de Mano', kind: 'digital', icon: 'handbrake', idleLabel: 'Liberado', activeLabel: 'Puesto', defaultTriggerCamera: false },
  { name: 'Luces Altas / Bajas', kind: 'digital', icon: 'lights', idleLabel: 'Apagadas', activeLabel: 'Encendidas', defaultTriggerCamera: false },
  { name: 'Traba / Alarma', kind: 'digital', icon: 'lock', idleLabel: 'Trabado', activeLabel: 'Destrabado', defaultTriggerCamera: true },
  { name: 'Cinturón Seguridad', kind: 'digital', icon: 'seatbelt', idleLabel: 'Abrochado', activeLabel: 'Suelto', defaultTriggerCamera: false },
  { name: 'Contacto / Ignición', kind: 'digital', icon: 'custom', idleLabel: 'Apagado', activeLabel: 'En Contacto', defaultTriggerCamera: false },
  { name: 'Marcha Atrás (Reversa)', kind: 'digital', icon: 'custom', idleLabel: 'No', activeLabel: 'En Reversa', defaultTriggerCamera: false },
  // Analógicos (Combustible y valores continuos que a veces faltan en OBD-II)
  { name: 'Nivel de Combustible', kind: 'analog', icon: 'fuel', idleLabel: 'Bajo', activeLabel: 'Lleno', unit: '%', defaultMin: 0, defaultMax: 100, defaultTriggerCamera: false },
  { name: 'Nivel GNC / Tanque Aux.', kind: 'analog', icon: 'fuel', idleLabel: 'Vacío', activeLabel: 'Lleno', unit: '%', defaultMin: 0, defaultMax: 255, defaultTriggerCamera: false },
  { name: 'Presión Pedal Freno', kind: 'analog', icon: 'gauge', idleLabel: 'Suelto', activeLabel: 'A fondo', unit: '%', defaultMin: 0, defaultMax: 255, defaultTriggerCamera: false },
  { name: 'Sensor Analógico Libre', kind: 'analog', icon: 'gauge', idleLabel: 'Mín', activeLabel: 'Máx', unit: '%', defaultMin: 0, defaultMax: 255, defaultTriggerCamera: false },
];

export function loadLearnedSignals(): LearnedCanSignal[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    // Compatibilidad retroactiva con señales guardadas antes de agregar 'kind'
    return parsed.map((item) => ({
      ...item,
      kind: item.kind === 'analog' ? 'analog' : 'digital',
    }));
  } catch {
    return [];
  }
}

export function saveLearnedSignals(signals: LearnedCanSignal[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(signals));
  } catch {
    // ignore storage errors
  }
}

/**
 * Parsea la respuesta compacta de ATCANSNAP desde el ESP32-S3:
 * Ejemplo: "350:0000100000000000;60D:0400000000000000;551:4B7D00003A000000"
 */
export function parseCanSnapshotResponse(rawResponse: string): CanSnapshot {
  const snapshot: CanSnapshot = {};
  if (!rawResponse) return snapshot;

  const cleaned = rawResponse.replace(/>/g, '').replace(/\r/g, '\n').trim();
  const segments = cleaned.split(/[;\n]+/);

  for (const seg of segments) {
    const trimmed = seg.trim();
    if (!trimmed.includes(':')) continue;
    const [rawId, rawHex] = trimmed.split(':');
    const canId = rawId.trim().toUpperCase().replace(/^0X/, '');
    const hexData = (rawHex || '').trim().replace(/\s+/g, '');

    if (!/^[0-9A-F]{1,8}$/.test(canId)) continue;
    if (!/^[0-9A-F]{2,16}$/.test(hexData) || hexData.length % 2 !== 0) continue;

    const bytes: number[] = [];
    for (let i = 0; i < hexData.length; i += 2) {
      bytes.push(parseInt(hexData.slice(i, i + 2), 16));
    }
    snapshot[canId] = bytes;
  }

  return snapshot;
}

/**
 * Evalúa un sensor aprendido (digital o analógico) sobre el snapshot CAN en vivo.
 */
export function evaluateLearnedSignal(
  signal: LearnedCanSignal,
  snapshot: CanSnapshot
): {
  available: boolean;
  isActive: boolean;
  currentBit: 0 | 1 | null;
  rawByte: number | null;
  scaledPercent: number | null;
} {
  const bytes = snapshot[signal.canId];
  if (!bytes || signal.byteIndex >= bytes.length) {
    return { available: false, isActive: false, currentBit: null, rawByte: null, scaledPercent: null };
  }

  const rawByte = bytes[signal.byteIndex];

  if (signal.kind === 'analog') {
    const minV = signal.minRawValue ?? 0;
    const maxV = signal.maxRawValue ?? 255;
    const span = maxV - minV;
    const pct = span !== 0 ? Math.max(0, Math.min(100, Math.round(((rawByte - minV) / span) * 100))) : 0;
    return {
      available: true,
      isActive: signal.icon === 'fuel' ? pct <= 15 : pct >= 50,
      currentBit: null,
      rawByte,
      scaledPercent: pct,
    };
  }

  const bit = (((rawByte >> signal.bitIndex) & 1) as 0 | 1);
  return {
    available: true,
    isActive: bit === signal.activeBitValue,
    currentBit: bit,
    rawByte,
    scaledPercent: null,
  };
}

/**
 * Analiza múltiples snapshots en reposo para filtrar bits/bytes volátiles (ruido de motor/reloj).
 */
export function buildBaselineFromIdleSnapshots(idleSnapshots: CanSnapshot[]): {
  baseline: CanSnapshot;
  volatileBitKeys: Set<string>;
  volatileByteKeys: Set<string>;
} {
  const baseline: CanSnapshot = {};
  const volatileBitKeys = new Set<string>();
  const volatileByteKeys = new Set<string>();

  if (idleSnapshots.length === 0) {
    return { baseline, volatileBitKeys, volatileByteKeys };
  }

  const allIds = new Set<string>();
  for (const snap of idleSnapshots) {
    Object.keys(snap).forEach((id) => allIds.add(id));
  }

  for (const canId of allIds) {
    const samplesForId = idleSnapshots.map((s) => s[canId]).filter((b): b is number[] => Array.isArray(b));
    if (samplesForId.length === 0) continue;

    const first = samplesForId[0];
    baseline[canId] = [...first];

    for (let sIdx = 1; sIdx < samplesForId.length; sIdx++) {
      const cur = samplesForId[sIdx];
      const len = Math.min(first.length, cur.length);
      for (let byteIdx = 0; byteIdx < len; byteIdx++) {
        const xor = first[byteIdx] ^ cur[byteIdx];
        if (xor !== 0) {
          volatileByteKeys.add(`${canId}:${byteIdx}`);
          for (let bitIdx = 0; bitIdx < 8; bitIdx++) {
            if ((xor >> bitIdx) & 1) {
              volatileBitKeys.add(`${canId}:${byteIdx}:${bitIdx}`);
            }
          }
        }
      }
    }
  }

  return { baseline, volatileBitKeys, volatileByteKeys };
}

/**
 * Detecta bits exactos que cambiaron (para sensores DIGITALES: puertas, luces, freno de mano, etc.)
 */
export function detectChangedBitCandidates(
  baseline: CanSnapshot,
  volatileBitKeys: Set<string>,
  activeSnapshot: CanSnapshot
): BitChangeCandidate[] {
  const candidates: BitChangeCandidate[] = [];

  for (const [canId, activeBytes] of Object.entries(activeSnapshot)) {
    const baseBytes = baseline[canId];
    if (!baseBytes) continue;

    const len = Math.min(baseBytes.length, activeBytes.length);
    for (let byteIdx = 0; byteIdx < len; byteIdx++) {
      const xor = baseBytes[byteIdx] ^ activeBytes[byteIdx];
      if (xor === 0) continue;

      for (let bitIdx = 0; bitIdx < 8; bitIdx++) {
        if (!((xor >> bitIdx) & 1)) continue;
        const key = `${canId}:${byteIdx}:${bitIdx}`;
        if (volatileBitKeys.has(key)) continue;

        const idleBitValue = ((baseBytes[byteIdx] >> bitIdx) & 1) as 0 | 1;
        const activeBitValue = ((activeBytes[byteIdx] >> bitIdx) & 1) as 0 | 1;
        const idNum = parseInt(canId, 16);
        const isLikelyBodyId = idNum >= 0x200 && idNum <= 0x6ff;

        candidates.push({
          canId,
          byteIndex: byteIdx,
          bitIndex: bitIdx,
          idleBitValue,
          activeBitValue,
          confidence: isLikelyBodyId ? 'alta' : 'media',
        });
      }
    }
  }

  candidates.sort((a, b) => (a.confidence === b.confidence ? 0 : a.confidence === 'alta' ? -1 : 1));
  return candidates;
}

/**
 * Detecta bytes completos que variaron (para sensores ANALÓGICOS: combustible, GNC, pedal de freno, etc.)
 */
export function detectChangedByteCandidates(
  baseline: CanSnapshot,
  volatileByteKeys: Set<string>,
  activeSnapshot: CanSnapshot
): ByteChangeCandidate[] {
  const candidates: ByteChangeCandidate[] = [];

  for (const [canId, activeBytes] of Object.entries(activeSnapshot)) {
    const baseBytes = baseline[canId];
    if (!baseBytes) continue;

    const len = Math.min(baseBytes.length, activeBytes.length);
    for (let byteIdx = 0; byteIdx < len; byteIdx++) {
      if (volatileByteKeys.has(`${canId}:${byteIdx}`)) continue;
      const baseVal = baseBytes[byteIdx];
      const newVal = activeBytes[byteIdx];
      const delta = Math.abs(newVal - baseVal);
      if (delta < 2) continue;

      const idNum = parseInt(canId, 16);
      candidates.push({
        canId,
        byteIndex: byteIdx,
        baseValue: baseVal,
        newValue: newVal,
        delta,
        confidence: idNum >= 0x200 && idNum <= 0x6ff ? 'alta' : 'media',
      });
    }
  }

  candidates.sort((a, b) => b.delta - a.delta);
  return candidates;
}

/**
 * Simulador universal (basado en Renault Logan 2025 CAN-V 500 kbps)
 * Incluye puertas digitales + nivel de combustible (%) y pedal de freno (%) para probar todo en mesa.
 */
export interface LoganSimState {
  driverDoor: boolean;
  passengerDoor: boolean;
  rearLeftDoor: boolean;
  rearRightDoor: boolean;
  trunkOpen: boolean;
  handbrake: boolean;
  highBeam: boolean;
  unlocked: boolean;
  fuelPercent: number; // 0..100 (Byte analógico de tanque)
  brakePressure: number; // 0..255
}

export function generateRenaultLoganSimSnapshot(sim: LoganSimState, tick: number): CanSnapshot {
  const rpmRaw = (820 + Math.round(Math.sin(tick * 0.4) * 35)) * 8;
  const rolling = (tick * 3) & 0xff;

  let byte0_60d = 0x00;
  if (sim.driverDoor) byte0_60d |= 1 << 3;
  if (sim.passengerDoor) byte0_60d |= 1 << 4;
  if (sim.rearLeftDoor) byte0_60d |= 1 << 5;
  if (sim.rearRightDoor) byte0_60d |= 1 << 6;
  if (sim.trunkOpen) byte0_60d |= 1 << 7;

  let byte1_60d = 0x02;
  if (sim.highBeam) byte1_60d |= 1 << 2;

  let byte2_350 = 0x10;
  if (sim.handbrake) byte2_350 |= 1 << 1;
  if (sim.unlocked) byte2_350 |= 1 << 4;

  // 0x551: Tablero / Combustible (Byte 0 = Nivel combustible 0..100, Byte 3 = Presión freno 0..255)
  const fuelByte = Math.max(0, Math.min(100, Math.round(sim.fuelPercent)));
  const brakeByte = Math.max(0, Math.min(255, Math.round(sim.brakePressure)));

  return {
    '186': [(rpmRaw >> 8) & 0xff, rpmRaw & 0xff, 0x18, 0x00, 0x42, rolling, 0x00, tick & 0x0f],
    '350': [0x01, 0x00, byte2_350, 0x00, 0x20, 0x00, 0x00, (tick * 7) & 0xff],
    '551': [fuelByte, 0x7d, 0x00, brakeByte, 0x3a, 0x00, 0x00, 0x00],
    '60D': [byte0_60d, byte1_60d, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00],
  };
}
