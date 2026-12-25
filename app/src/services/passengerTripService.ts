/**
 * Servicio de Control de Viajes y Pasajeros
 * Cruza: Apertura de Puertas (MCP2515) + Detección de Presencia (ESP32-CAM en retrovisor) + GPS (NEO-6M).
 */

export type TripState = 'LIBRE' | 'VERIFICANDO' | 'EN_VIAJE';

export interface PassengerTripRecord {
  id: number;
  startedAt: string;
  endedAt: string;
  durationSec: number;
  distanceKm: number;
  doorUsed: string;
  camScoreIn: number;
  camScoreOut: number;
  photoIn: string;
  photoOut: string;
  startLat?: number;
  startLon?: number;
  endLat?: number;
  endLon?: number;
  verifiedByCrossCheck: boolean; // True = confirmado por Puerta CAN + Cámara Retrovisor
}

export interface LiveTripSnapshot {
  state: TripState;
  totalTripsCount: number;
  currentKm: number;
  currentDurationSec: number;
  camOccupied: boolean;
  camScore: number;
  doorOpen: boolean;
  lastPhoto: string;
}

const TRIPS_STORAGE_KEY = 'autosense_passenger_trips_v1';

export function loadSavedTrips(): PassengerTripRecord[] {
  try {
    const raw = localStorage.getItem(TRIPS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveTrips(trips: PassengerTripRecord[]): void {
  try {
    localStorage.setItem(TRIPS_STORAGE_KEY, JSON.stringify(trips));
  } catch {
    // ignore storage errors
  }
}

/**
 * Parsea la respuesta BLE de ATTRIP enviada por el ESP32-S3:
 * Formato: "TRIP:EN_VIAJE,3,2.45,310,1,48,0,ev_0005.jpg"
 */
export function parseAtTripResponse(raw: string): LiveTripSnapshot | null {
  if (!raw) return null;
  const cleaned = raw.replace(/>/g, '').trim();
  const idx = cleaned.indexOf('TRIP:');
  if (idx === -1) return null;

  const line = cleaned.slice(idx + 5).split(/[\r\n]+/)[0].trim();
  const parts = line.split(',');
  if (parts.length < 7) return null;

  const rawState = parts[0].toUpperCase();
  const state: TripState =
    rawState === 'EN_VIAJE'
      ? 'EN_VIAJE'
      : rawState === 'VERIFICANDO'
      ? 'VERIFICANDO'
      : 'LIBRE';

  return {
    state,
    totalTripsCount: parseInt(parts[1], 10) || 0,
    currentKm: parseFloat(parts[2]) || 0,
    currentDurationSec: parseInt(parts[3], 10) || 0,
    camOccupied: parts[4] === '1',
    camScore: parseInt(parts[5], 10) || 0,
    doorOpen: parts[6] === '1',
    lastPhoto: parts[7] || '',
  };
}

export function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}
