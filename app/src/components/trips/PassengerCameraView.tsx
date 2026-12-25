import React, { useState, useEffect, useRef } from 'react';
import {
  Camera,
  Users,
  DoorOpen,
  DoorClosed,
  Navigation,
  CheckCircle2,
  Clock,
  Route,
  RefreshCw,
  Play,
  Radio,
  Trash2,
  ShieldCheck,
  Sparkles,
  Crosshair,
  ExternalLink
} from 'lucide-react';
import { OBDTelemetry, VehicleProfile } from '../../types/vehicle';
import { elm327Service } from '../../services/elm327Bluetooth';
import {
  LiveTripSnapshot,
  PassengerTripRecord,
  TripState,
  loadSavedTrips,
  saveTrips,
  parseAtTripResponse,
  formatDuration
} from '../../services/passengerTripService';

interface PassengerCameraViewProps {
  telemetry: OBDTelemetry;
  vehicle: VehicleProfile;
  onGoToConnection: () => void;
}

export const PassengerCameraView: React.FC<PassengerCameraViewProps> = ({
  telemetry,
  vehicle,
  onGoToConnection
}) => {
  const isBleConnected = telemetry.connectionState === 'connected' && !elm327Service.isSimulationMode();

  const [mode, setMode] = useState<'real' | 'sim'>(isBleConnected ? 'real' : 'sim');
  const [trips, setTrips] = useState<PassengerTripRecord[]>(() => loadSavedTrips());
  const [camUrl, setCamUrl] = useState<string>('http://192.168.4.1/capture');
  const [camRefreshTick, setCamRefreshTick] = useState<number>(0);
  const [camLiveEnabled, setCamLiveEnabled] = useState<boolean>(false);
  const [actionToast, setActionToast] = useState<string>('');

  // Estado en vivo (desde ESP32-S3 BLE o desde el simulador de cruce)
  const [live, setLive] = useState<LiveTripSnapshot>({
    state: 'LIBRE',
    totalTripsCount: trips.length,
    currentKm: 0,
    currentDurationSec: 0,
    camOccupied: false,
    camScore: 4,
    doorOpen: false,
    lastPhoto: '',
  });

  // Variables internas del simulador de cruce (Puerta + Cámara Retrovisor + GPS)
  const [simSpeedKmh, setSimSpeedKmh] = useState<number>(0);
  const [simPassengerSeated, setSimPassengerSeated] = useState<boolean>(false);
  const [simDoorName, setSimDoorName] = useState<string>('Puerta Trasera Der.');
  const simTripStartRef = useRef<{ startedAt: string; scoreIn: number; photoIn: string } | null>(null);
  const prevBleStateRef = useRef<TripState>('LIBRE');

  useEffect(() => {
    if (isBleConnected) setMode('real');
  }, [isBleConnected]);

  // Polling real al ESP32-S3 por Bluetooth BLE (comando ATTRIP)
  useEffect(() => {
    if (mode !== 'real' || !isBleConnected) return;
    let active = true;
    let busy = false;

    const timer = setInterval(async () => {
      if (!active || busy) return;
      busy = true;
      try {
        const resp = await elm327Service.sendATCommand('ATTRIP', 1000);
        const parsed = parseAtTripResponse(resp);
        if (active && parsed) {
          // Si acaba de pasar de EN_VIAJE a LIBRE en el hardware real, sincronizar viaje finalizado
          if (prevBleStateRef.current === 'EN_VIAJE' && parsed.state === 'LIBRE') {
            const newRec: PassengerTripRecord = {
              id: parsed.totalTripsCount || trips.length + 1,
              startedAt: new Date(Date.now() - Math.max(10, live.currentDurationSec) * 1000).toLocaleTimeString('es-AR'),
              endedAt: new Date().toLocaleTimeString('es-AR'),
              durationSec: live.currentDurationSec,
              distanceKm: live.currentKm,
              doorUsed: 'Puerta CAN (UCH)',
              camScoreIn: live.camScore,
              camScoreOut: parsed.camScore,
              photoIn: live.lastPhoto || 'ev_in.jpg',
              photoOut: parsed.lastPhoto || 'ev_out.jpg',
              verifiedByCrossCheck: true,
            };
            setTrips((prev) => {
              const updated = [newRec, ...prev];
              saveTrips(updated);
              return updated;
            });
          }
          prevBleStateRef.current = parsed.state;
          setLive(parsed);
        }
      } catch {
        // Ignorar timeouts transitorios
      } finally {
        busy = false;
      }
    }, 900);

    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [mode, isBleConnected, live.currentDurationSec, live.currentKm, live.camScore, live.lastPhoto, trips.length]);

  // Acumulador de tiempo y km en modo Simulador cuando está EN_VIAJE
  useEffect(() => {
    if (mode !== 'sim' || live.state !== 'EN_VIAJE') return;

    const timer = setInterval(() => {
      setLive((prev) => {
        if (prev.state !== 'EN_VIAJE') return prev;
        const speed = simSpeedKmh > 0 ? simSpeedKmh : 38;
        const deltaKm = speed / 3600; // km por segundo
        return {
          ...prev,
          currentDurationSec: prev.currentDurationSec + 1,
          currentKm: Number((prev.currentKm + deltaKm).toFixed(2)),
        };
      });
    }, 1000);

    return () => clearInterval(timer);
  }, [mode, live.state, simSpeedKmh]);

  // Refresco de imagen HTTP de la ESP32-CAM si está activado el visor en vivo
  useEffect(() => {
    if (!camLiveEnabled) return;
    const t = setInterval(() => setCamRefreshTick((n) => n + 1), 1500);
    return () => clearInterval(t);
  }, [camLiveEnabled]);

  const showToast = (msg: string) => {
    setActionToast(msg);
    setTimeout(() => setActionToast(''), 3500);
  };

  // Enviar calibración de asientos vacíos al ESP32-S3 -> ESP32-CAM
  const handleCalibrateEmpty = async () => {
    if (mode === 'real' && isBleConnected) {
      await elm327Service.sendATCommand('ATCAMCAL', 1500);
      showToast('Orden CAL enviada a la ESP32-CAM: asientos vacíos calibrados.');
    } else {
      setSimPassengerSeated(false);
      setLive((prev) => ({ ...prev, camOccupied: false, camScore: 3 }));
      showToast('Simulador calibrado: referencia de asientos vacíos guardada (Score base 3%).');
    }
  };

  const handleManualCheck = async () => {
    if (mode === 'real' && isBleConnected) {
      await elm327Service.sendATCommand('ATCAMCHK', 1500);
      showToast('Chequeo manual enviado a la ESP32-CAM del retrovisor.');
    } else {
      runSimCrossCheck(simPassengerSeated, simDoorName);
    }
  };

  // Lógica demostrativa exacta del cruce Puerta CAN + Cámara Retrovisor + GPS
  const runSimCrossCheck = (passengerPresent: boolean, doorLabel: string) => {
    setLive((prev) => ({
      ...prev,
      doorOpen: true,
      state: prev.state === 'LIBRE' ? 'VERIFICANDO' : prev.state,
    }));
    showToast(`Puerta abierta (${doorLabel}) → Esperando cierre para foto de ESP32-CAM...`);

    setTimeout(() => {
      const score = passengerPresent ? 46 + Math.floor(Math.random() * 18) : 4 + Math.floor(Math.random() * 6);
      const photoFile = `ev_${String(Date.now()).slice(-4)}.jpg`;

      setLive((prev) => {
        // Caso 1: Estaba LIBRE y la cámara confirma pasajero sentado -> INICIAR VIAJE
        if (passengerPresent && (prev.state === 'LIBRE' || prev.state === 'VERIFICANDO')) {
          simTripStartRef.current = {
            startedAt: new Date().toLocaleTimeString('es-AR'),
            scoreIn: score,
            photoIn: photoFile,
          };
          setSimSpeedKmh(42);
          showToast(`✅ CRUCE CONFIRMADO: Puerta + Cámara (${score}%) → VIAJE INICIADO`);
          return {
            ...prev,
            doorOpen: false,
            camOccupied: true,
            camScore: score,
            lastPhoto: photoFile,
            state: 'EN_VIAJE',
            currentKm: 0,
            currentDurationSec: 0,
          };
        }

        // Caso 2: Estaba EN_VIAJE y la cámara confirma asientos vacíos -> CERRAR VIAJE
        if (!passengerPresent && prev.state === 'EN_VIAJE') {
          const started = simTripStartRef.current;
          const record: PassengerTripRecord = {
            id: trips.length + 1,
            startedAt: started?.startedAt || new Date().toLocaleTimeString('es-AR'),
            endedAt: new Date().toLocaleTimeString('es-AR'),
            durationSec: Math.max(1, prev.currentDurationSec),
            distanceKm: Math.max(0.1, prev.currentKm),
            doorUsed: doorLabel,
            camScoreIn: started?.scoreIn || 52,
            camScoreOut: score,
            photoIn: started?.photoIn || 'ev_in.jpg',
            photoOut: photoFile,
            startLat: -34.6037,
            startLon: -58.3816,
            endLat: -34.6112,
            endLon: -58.3741,
            verifiedByCrossCheck: true,
          };
          setTrips((old) => {
            const updated = [record, ...old];
            saveTrips(updated);
            return updated;
          });
          setSimSpeedKmh(0);
          simTripStartRef.current = null;
          showToast(`🏁 PASAJERO BAJÓ (Cámara ${score}%) → Viaje #${record.id} contabilizado (${record.distanceKm} km)`);
          return {
            ...prev,
            doorOpen: false,
            camOccupied: false,
            camScore: score,
            lastPhoto: photoFile,
            state: 'LIBRE',
            totalTripsCount: trips.length + 1,
            currentKm: 0,
            currentDurationSec: 0,
          };
        }

        // Caso 3: Abrieron puerta pero NO subió nadie -> Falsa alarma descartada
        showToast(`ℹ️ Puerta cerrada pero cámara detectó asientos vacíos (${score}%) → No cuenta viaje`);
        return {
          ...prev,
          doorOpen: false,
          camOccupied: passengerPresent,
          camScore: score,
          lastPhoto: photoFile,
          state: passengerPresent ? 'EN_VIAJE' : 'LIBRE',
        };
      });
    }, 1100);
  };

  const totalKmToday = trips.reduce((acc, t) => acc + t.distanceKm, 0);

  return (
    <div className="space-y-5">
      {/* Encabezado y Estado Principal del Viaje */}
      <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-4 sm:p-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Camera className="w-5 h-5 text-sky-400" />
              <h2 className="text-lg sm:text-xl font-bold text-white">
                Control de Pasajeros & Cámara Retrovisor
              </h2>
            </div>
            <p className="text-xs sm:text-sm text-slate-400 mt-1">
              Cruce automático <strong className="text-slate-200">Puerta CAN (MCP2515)</strong> +{' '}
              <strong className="text-slate-200">ESP32-CAM (OV3660)</strong> +{' '}
              <strong className="text-slate-200">GPS NEO-6M</strong> para {vehicle.brand} {vehicle.model}.
            </p>
          </div>

          <div className="flex items-center gap-2 bg-slate-950 p-1 rounded-xl border border-slate-800 self-start">
            <button
              onClick={() => setMode('real')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition flex items-center gap-1.5 ${
                mode === 'real'
                  ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Radio className="w-3.5 h-3.5" />
              Hardware Real (ESP32-S3)
            </button>
            <button
              onClick={() => setMode('sim')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition flex items-center gap-1.5 ${
                mode === 'sim'
                  ? 'bg-sky-500/20 text-sky-300 border border-sky-500/40'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Play className="w-3.5 h-3.5" />
              Simulador de Viaje
            </button>
          </div>
        </div>

        {actionToast && (
          <div className="mt-3 px-3.5 py-2 rounded-xl bg-sky-500/15 border border-sky-400/40 text-xs font-semibold text-sky-200">
            {actionToast}
          </div>
        )}

        {mode === 'real' && !isBleConnected && (
          <div className="mt-3 p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-between gap-2 text-xs text-amber-200">
            <span>
              Conectate por Bluetooth a <code className="bg-slate-950 px-1.5 py-0.5 rounded">OBDII-ESP32</code> para recibir viajes reales del ESP32-S3 + ESP32-CAM.
            </span>
            <button
              onClick={onGoToConnection}
              className="px-3 py-1.5 rounded-lg bg-amber-500 text-slate-950 font-bold shrink-0"
            >
              Conectar BLE
            </button>
          </div>
        )}
      </div>

      {/* Tarjeta de Estado de Viaje en Vivo + Métricas del Día */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* Estado actual del habitáculo */}
        <div
          className={`lg:col-span-2 rounded-2xl p-5 border-2 transition ${
            live.state === 'EN_VIAJE'
              ? 'bg-emerald-950/30 border-emerald-500/60 shadow-lg shadow-emerald-950/40'
              : live.state === 'VERIFICANDO'
              ? 'bg-amber-950/30 border-amber-400/60'
              : 'bg-slate-900/90 border-slate-800'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
            <span className="text-xs font-bold uppercase tracking-wider text-slate-400">
              Estado del Vehículo en Vivo
            </span>
            <span
              className={`px-3 py-1 rounded-full text-xs font-extrabold uppercase tracking-wider ${
                live.state === 'EN_VIAJE'
                  ? 'bg-emerald-400 text-slate-950'
                  : live.state === 'VERIFICANDO'
                  ? 'bg-amber-400 text-slate-950 animate-pulse'
                  : 'bg-slate-800 text-slate-300'
              }`}
            >
              {live.state === 'EN_VIAJE'
                ? '● EN VIAJE (PASAJERO A BORDO)'
                : live.state === 'VERIFICANDO'
                ? '● VERIFICANDO CÁMARA...'
                : '○ LIBRE (ASIENTOS VACÍOS)'}
            </span>
          </div>

          <div className="grid grid-cols-3 gap-3 mb-4">
            <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-3 text-center">
              <div className="text-[11px] text-slate-400 flex items-center justify-center gap-1">
                <Clock className="w-3.5 h-3.5 text-sky-400" /> Duración
              </div>
              <div className="text-2xl font-mono font-extrabold text-white mt-1">
                {formatDuration(live.currentDurationSec)}
              </div>
            </div>
            <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-3 text-center">
              <div className="text-[11px] text-slate-400 flex items-center justify-center gap-1">
                <Route className="w-3.5 h-3.5 text-emerald-400" /> Distancia
              </div>
              <div className="text-2xl font-mono font-extrabold text-emerald-300 mt-1">
                {live.currentKm.toFixed(2)} <span className="text-xs">km</span>
              </div>
            </div>
            <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-3 text-center">
              <div className="text-[11px] text-slate-400 flex items-center justify-center gap-1">
                <Users className="w-3.5 h-3.5 text-amber-400" /> Viajes Hoy
              </div>
              <div className="text-2xl font-mono font-extrabold text-amber-300 mt-1">
                {trips.length}
              </div>
            </div>
          </div>

          {/* 3 Sensores Cruzados en Vivo */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
            <div
              className={`p-3 rounded-xl border flex items-center gap-2.5 ${
                live.doorOpen
                  ? 'bg-amber-500/15 border-amber-400 text-amber-200'
                  : 'bg-slate-950 border-slate-800 text-slate-300'
              }`}
            >
              {live.doorOpen ? (
                <DoorOpen className="w-5 h-5 text-amber-300 shrink-0" />
              ) : (
                <DoorClosed className="w-5 h-5 text-emerald-400 shrink-0" />
              )}
              <div>
                <div className="font-bold">1. Puerta (MCP2515)</div>
                <div className="text-[11px] opacity-80">
                  {live.doorOpen ? 'Abierta ahora' : 'Todas cerradas'}
                </div>
              </div>
            </div>

            <div
              className={`p-3 rounded-xl border flex items-center gap-2.5 ${
                live.camOccupied
                  ? 'bg-emerald-500/15 border-emerald-400 text-emerald-200'
                  : 'bg-slate-950 border-slate-800 text-slate-300'
              }`}
            >
              <Camera
                className={`w-5 h-5 shrink-0 ${
                  live.camOccupied ? 'text-emerald-300' : 'text-slate-400'
                }`}
              />
              <div>
                <div className="font-bold">2. ESP32-CAM (OV3660)</div>
                <div className="text-[11px] opacity-80">
                  {live.camOccupied
                    ? `Pasajero (${live.camScore}%)`
                    : `Vacío (${live.camScore}%)`}
                </div>
              </div>
            </div>

            <div className="p-3 rounded-xl border bg-slate-950 border-slate-800 text-slate-300 flex items-center gap-2.5">
              <Navigation className="w-5 h-5 text-sky-400 shrink-0" />
              <div>
                <div className="font-bold">3. GPS NEO-6M</div>
                <div className="text-[11px] opacity-80">
                  {mode === 'sim'
                    ? `${simSpeedKmh} km/h · Total ${totalKmToday.toFixed(1)} km`
                    : `${telemetry.speedKmh} km/h · Total ${totalKmToday.toFixed(1)} km`}
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Visor / Control de la ESP32-CAM del Retrovisor */}
        <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-4 flex flex-col justify-between gap-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider text-sky-300">
              Cámara Retrovisor (OV3660)
            </span>
            <button
              onClick={() => setCamLiveEnabled(!camLiveEnabled)}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border ${
                camLiveEnabled
                  ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                  : 'bg-slate-950 border-slate-700 text-slate-400'
              }`}
            >
              {camLiveEnabled ? 'Wi-Fi Vivo ON' : 'Ver Wi-Fi CAM'}
            </button>
          </div>

          {/* Pantalla visual de la cámara o esquema de habitáculo */}
          <div className="relative rounded-xl overflow-hidden bg-slate-950 border border-slate-800 aspect-video flex items-center justify-center">
            {camLiveEnabled ? (
              <img
                src={`${camUrl}?t=${camRefreshTick}`}
                alt="ESP32-CAM Habitáculo"
                className="w-full h-full object-cover"
                onError={(e) => {
                  (e.currentTarget as HTMLImageElement).style.display = 'none';
                }}
              />
            ) : (
              <div className="text-center p-3 space-y-2">
                <div className="flex items-center justify-center gap-3">
                  <div
                    className={`w-10 h-10 rounded-lg border flex items-center justify-center text-xs font-bold ${
                      live.camOccupied
                        ? 'bg-emerald-500/20 border-emerald-400 text-emerald-300'
                        : 'bg-slate-900 border-slate-700 text-slate-500'
                    }`}
                  >
                    T-I
                  </div>
                  <div
                    className={`w-10 h-10 rounded-lg border flex items-center justify-center text-xs font-bold ${
                      live.camOccupied
                        ? 'bg-emerald-500/20 border-emerald-400 text-emerald-300'
                        : 'bg-slate-900 border-slate-700 text-slate-500'
                    }`}
                  >
                    T-C
                  </div>
                  <div
                    className={`w-10 h-10 rounded-lg border flex items-center justify-center text-xs font-bold ${
                      live.camOccupied
                        ? 'bg-emerald-500/20 border-emerald-400 text-emerald-300'
                        : 'bg-slate-900 border-slate-700 text-slate-500'
                    }`}
                  >
                    T-D
                  </div>
                </div>
                <p className="text-[11px] text-slate-400">
                  {live.camOccupied
                    ? `Presencia detectada en asientos (${live.camScore}%) · ${live.lastPhoto || 'SD OK'}`
                    : 'Zona de asientos traseros libre · Esperando apertura de puerta'}
                </p>
              </div>
            )}
            <div className="absolute top-2 left-2 px-2 py-0.5 rounded bg-slate-950/80 text-[10px] font-mono text-sky-300 border border-sky-500/30">
              UART2: S3↔CAM
            </div>
          </div>

          {camLiveEnabled && (
            <input
              value={camUrl}
              onChange={(e) => setCamUrl(e.target.value)}
              className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1 text-[11px] font-mono text-slate-300"
              placeholder="http://192.168.4.1/capture"
            />
          )}

          <div className="grid grid-cols-2 gap-2">
            <button
              onClick={handleCalibrateEmpty}
              className="px-3 py-2 rounded-xl text-xs font-bold bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center justify-center gap-1.5"
            >
              <Crosshair className="w-3.5 h-3.5 text-sky-400" />
              Calibrar Vacío
            </button>
            <button
              onClick={handleManualCheck}
              className="px-3 py-2 rounded-xl text-xs font-bold bg-sky-500 hover:bg-sky-400 text-slate-950 flex items-center justify-center gap-1.5"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Chequear CAM
            </button>
          </div>
        </div>
      </div>

      {/* PANEL INTERACTIVO DEL SIMULADOR DE VIAJE (PARA PROBAR EL CRUCE HOY MISMO) */}
      {mode === 'sim' && (
        <div className="bg-slate-900/70 border border-sky-500/30 rounded-2xl p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-bold uppercase tracking-wider text-sky-300 flex items-center gap-1.5">
              <Sparkles className="w-4 h-4" />
              Probá el cruce completo Puerta CAN + ESP32-CAM + GPS
            </span>
            <select
              value={simDoorName}
              onChange={(e) => setSimDoorName(e.target.value)}
              className="bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1 text-xs text-slate-200"
            >
              <option>Puerta Trasera Der.</option>
              <option>Puerta Trasera Izq.</option>
              <option>Puerta Acompañante</option>
            </select>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <button
              onClick={() => {
                setSimPassengerSeated(true);
                runSimCrossCheck(true, simDoorName);
              }}
              className="px-4 py-3 rounded-xl font-bold text-xs bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/50 text-emerald-200 text-left"
            >
              <div>1. Simular SUBIDA de pasajero</div>
              <div className="text-[11px] font-normal opacity-80 mt-0.5">
                Abre puerta + Cámara detecta persona → Inicia viaje
              </div>
            </button>

            <button
              onClick={() => {
                setSimPassengerSeated(false);
                runSimCrossCheck(false, simDoorName);
              }}
              className="px-4 py-3 rounded-xl font-bold text-xs bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/50 text-amber-200 text-left"
            >
              <div>2. Simular BAJADA de pasajero</div>
              <div className="text-[11px] font-normal opacity-80 mt-0.5">
                Abre puerta + Cámara ve vacío → Cierra y cuenta viaje
              </div>
            </button>

            <button
              onClick={() => {
                runSimCrossCheck(false, 'Puerta Conductor (falsa alarma)');
              }}
              className="px-4 py-3 rounded-xl font-bold text-xs bg-slate-800/80 hover:bg-slate-800 border border-slate-700 text-slate-200 text-left"
            >
              <div>3. Probar FALSA ALARMA</div>
              <div className="text-[11px] font-normal opacity-80 mt-0.5">
                Abre puerta pero nadie sube → NO cuenta viaje
              </div>
            </button>
          </div>
        </div>
      )}

      {/* HISTORIAL DE VIAJES CONTABILIZADOS */}
      <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-4 sm:p-5">
        <div className="flex items-center justify-between mb-3">
          <div>
            <h3 className="text-sm font-bold text-white uppercase tracking-wider">
              Viajes Contabilizados ({trips.length}) · {totalKmToday.toFixed(2)} km totales
            </h3>
            <p className="text-[11px] text-slate-400">
              Cada viaje se registra solo cuando coincide apertura de puerta + confirmación de ESP32-CAM.
            </p>
          </div>
          {trips.length > 0 && (
            <button
              onClick={() => {
                setTrips([]);
                saveTrips([]);
              }}
              className="text-xs text-slate-500 hover:text-rose-400 flex items-center gap-1"
            >
              <Trash2 className="w-3.5 h-3.5" /> Limpiar
            </button>
          )}
        </div>

        {trips.length === 0 ? (
          <div className="text-center py-7 bg-slate-950/60 border border-dashed border-slate-800 rounded-xl text-xs text-slate-400">
            Todavía no hay viajes finalizados. Usá los botones de arriba en el simulador (1. Subida → 2. Bajada) para ver cómo se registra un viaje completo.
          </div>
        ) : (
          <div className="space-y-2.5">
            {trips.map((t) => (
              <div
                key={`${t.id}-${t.endedAt}`}
                className="bg-slate-950 border border-slate-800 rounded-xl p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 font-mono font-bold text-xs">
                      VIAJE #{t.id}
                    </span>
                    <span className="text-xs font-semibold text-white">
                      {t.startedAt} → {t.endedAt}
                    </span>
                    {t.verifiedByCrossCheck && (
                      <span className="inline-flex items-center gap-1 text-[10px] font-bold text-sky-300 bg-sky-500/15 px-2 py-0.5 rounded-full">
                        <ShieldCheck className="w-3 h-3" /> Puerta + CAM OK
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-slate-400 font-mono">
                    {t.doorUsed} · Subida CAM {t.camScoreIn}% ({t.photoIn}) · Bajada CAM {t.camScoreOut}% ({t.photoOut})
                  </div>
                </div>

                <div className="flex items-center gap-4">
                  <div className="text-right">
                    <div className="text-base font-mono font-extrabold text-emerald-300">
                      {t.distanceKm.toFixed(2)} km
                    </div>
                    <div className="text-[11px] text-slate-400">
                      Duración {formatDuration(t.durationSec)}
                    </div>
                  </div>
                  {t.startLat && t.startLon && (
                    <a
                      href={`https://maps.google.com/?q=${t.startLat},${t.startLon}`}
                      target="_blank"
                      rel="noreferrer"
                      className="p-2 rounded-lg bg-slate-900 border border-slate-800 text-sky-400 hover:bg-slate-800"
                      title="Ver punto de subida en Google Maps"
                    >
                      <ExternalLink className="w-4 h-4" />
                    </a>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Recordatorio rápido de cableado físico ESP32-CAM <-> ESP32-S3 */}
      <div className="bg-slate-950/70 border border-slate-800 rounded-xl p-3.5 text-xs text-slate-400 flex items-start gap-2.5">
        <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
        <div>
          <strong className="text-slate-200">Cableado ESP32-CAM (Retrovisor) ↔ ESP32-S3:</strong>{' '}
          <code className="text-sky-300">5V</code> y <code className="text-sky-300">GND</code> desde tu LM2596S (5.0V),{' '}
          <code className="text-sky-300">U0T → GPIO 5</code> y <code className="text-sky-300">U0R ← GPIO 4</code>.
          Firmware listo en <code className="text-amber-300">esp32_cam_pasajeros/esp32_cam_pasajeros.ino</code>.
        </div>
      </div>
    </div>
  );
};
