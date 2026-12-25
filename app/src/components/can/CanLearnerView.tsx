import React, { useState, useEffect, useRef } from 'react';
import {
  Cpu,
  Plus,
  DoorOpen,
  DoorClosed,
  Lightbulb,
  Lock,
  Unlock,
  AlertOctagon,
  ShieldCheck,
  Camera,
  Trash2,
  Radio,
  CheckCircle2,
  Sparkles,
  RefreshCw,
  Play,
  Activity,
  ChevronDown,
  ChevronUp,
  Info,
  Fuel,
  Gauge,
  Search,
  Send
} from 'lucide-react';
import { OBDTelemetry, VehicleProfile } from '../../types/vehicle';
import { elm327Service } from '../../services/elm327Bluetooth';
import {
  CanSignalIconKey,
  CanSignalKind,
  CanSnapshot,
  LearnedCanSignal,
  BitChangeCandidate,
  ByteChangeCandidate,
  LoganSimState,
  SIGNAL_PRESETS,
  loadLearnedSignals,
  saveLearnedSignals,
  parseCanSnapshotResponse,
  evaluateLearnedSignal,
  buildBaselineFromIdleSnapshots,
  detectChangedBitCandidates,
  detectChangedByteCandidates,
  generateRenaultLoganSimSnapshot
} from '../../services/canSignalLearner';

interface CanLearnerViewProps {
  telemetry: OBDTelemetry;
  vehicle: VehicleProfile;
  onGoToConnection: () => void;
}

type WizardStep = 'idle' | 'choose' | 'capturing-base' | 'wait-action' | 'confirm';

export const CanLearnerView: React.FC<CanLearnerViewProps> = ({
  telemetry,
  vehicle,
  onGoToConnection
}) => {
  const isBleConnected = telemetry.connectionState === 'connected' && !elm327Service.isSimulationMode();

  const [sourceMode, setSourceMode] = useState<'mcp2515' | 'sim-logan'>(
    isBleConnected ? 'mcp2515' : 'sim-logan'
  );
  const [canRateKbps, setCanRateKbps] = useState<500 | 250 | 125>(500);
  const [rateMessage, setRateMessage] = useState<string>('');
  const [isAutoScanning, setIsAutoScanning] = useState<boolean>(false);

  const [snapshot, setSnapshot] = useState<CanSnapshot>({});
  const [prevSnapshot, setPrevSnapshot] = useState<CanSnapshot>({});
  const [showRawMonitor, setShowRawMonitor] = useState<boolean>(false);

  const [learnedSignals, setLearnedSignals] = useState<LearnedCanSignal[]>(() => loadLearnedSignals());
  const [syncNotice, setSyncNotice] = useState<string>('');

  // Simulador universal (Puertas + Combustible + Freno)
  const [simState, setSimState] = useState<LoganSimState>({
    driverDoor: false,
    passengerDoor: false,
    rearLeftDoor: false,
    rearRightDoor: false,
    trunkOpen: false,
    handbrake: false,
    highBeam: false,
    unlocked: false,
    fuelPercent: 62,
    brakePressure: 0,
  });
  const simStateRef = useRef<LoganSimState>(simState);
  simStateRef.current = simState;
  const tickRef = useRef<number>(0);

  // Estado del asistente paso a paso (Digital ON/OFF o Analógico %)
  const [wizardStep, setWizardStep] = useState<WizardStep>('idle');
  const [draftKind, setDraftKind] = useState<CanSignalKind>('digital');
  const [draftName, setDraftName] = useState<string>('Puerta Conductor');
  const [draftIcon, setDraftIcon] = useState<CanSignalIconKey>('door-left');
  const [draftIdleLabel, setDraftIdleLabel] = useState<string>('Cerrada');
  const [draftActiveLabel, setDraftActiveLabel] = useState<string>('Abierta');
  const [draftUnit, setDraftUnit] = useState<string>('%');
  const [draftMinRaw, setDraftMinRaw] = useState<number>(0);
  const [draftMaxRaw, setDraftMaxRaw] = useState<number>(100);
  const [draftTriggerCamera, setDraftTriggerCamera] = useState<boolean>(true);
  const [draftIsDoor, setDraftIsDoor] = useState<boolean>(true);

  const [baseProgress, setBaseProgress] = useState<number>(0);
  const [baselineData, setBaselineData] = useState<{
    baseline: CanSnapshot;
    volatileBitKeys: Set<string>;
    volatileByteKeys: Set<string>;
  } | null>(null);

  const [bitCandidates, setBitCandidates] = useState<BitChangeCandidate[]>([]);
  const [byteCandidates, setByteCandidates] = useState<ByteChangeCandidate[]>([]);
  const [selectedCandidateIndex, setSelectedCandidateIndex] = useState<number>(0);

  const idleSamplesRef = useRef<CanSnapshot[]>([]);
  const snapshotRef = useRef<CanSnapshot>({});
  snapshotRef.current = snapshot;

  useEffect(() => {
    if (isBleConnected) setSourceMode('mcp2515');
  }, [isBleConnected]);

  // Polling continuo de tramas CAN
  useEffect(() => {
    let active = true;
    let inFlight = false;

    const interval = setInterval(async () => {
      if (!active || inFlight || isAutoScanning) return;
      inFlight = true;
      try {
        let nextSnap: CanSnapshot = {};
        if (sourceMode === 'sim-logan') {
          tickRef.current += 1;
          nextSnap = generateRenaultLoganSimSnapshot(simStateRef.current, tickRef.current);
        } else if (isBleConnected) {
          const resp = await elm327Service.sendATCommand('ATCANSNAP', 900);
          nextSnap = parseCanSnapshotResponse(resp);
        }

        if (active && Object.keys(nextSnap).length > 0) {
          setPrevSnapshot(snapshotRef.current);
          setSnapshot(nextSnap);
        }
      } catch {
        // Ignorar timeouts transitorios
      } finally {
        inFlight = false;
      }
    }, 450);

    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [sourceMode, isBleConnected, isAutoScanning]);

  // Captura de base en reposo (Paso 2)
  useEffect(() => {
    if (wizardStep !== 'capturing-base') return;

    idleSamplesRef.current = [];
    setBaseProgress(0);

    let count = 0;
    const totalSamples = 6;
    const timer = setInterval(() => {
      if (Object.keys(snapshotRef.current).length > 0) {
        idleSamplesRef.current.push(snapshotRef.current);
      }
      count += 1;
      setBaseProgress(Math.min(100, Math.round((count / totalSamples) * 100)));

      if (count >= totalSamples) {
        clearInterval(timer);
        const built = buildBaselineFromIdleSnapshots(idleSamplesRef.current);
        setBaselineData(built);
        setBitCandidates([]);
        setByteCandidates([]);
        setSelectedCandidateIndex(0);
        setWizardStep('wait-action');
      }
    }, 450);

    return () => clearInterval(timer);
  }, [wizardStep]);

  // Detectar en vivo apenas cambia un bit (digital) o byte (analógico)
  useEffect(() => {
    if (wizardStep !== 'wait-action' || !baselineData) return;

    if (draftKind === 'analog') {
      const foundBytes = detectChangedByteCandidates(
        baselineData.baseline,
        baselineData.volatileByteKeys,
        snapshot
      );
      if (foundBytes.length > 0) {
        setByteCandidates(foundBytes);
        setSelectedCandidateIndex(0);
        setWizardStep('confirm');
      }
    } else {
      const foundBits = detectChangedBitCandidates(
        baselineData.baseline,
        baselineData.volatileBitKeys,
        snapshot
      );
      if (foundBits.length > 0) {
        setBitCandidates(foundBits);
        setSelectedCandidateIndex(0);
        setWizardStep('confirm');
      }
    }
  }, [snapshot, wizardStep, baselineData, draftKind]);

  const handleChangeCanRate = async (newRate: 500 | 250 | 125) => {
    setCanRateKbps(newRate);
    if (sourceMode === 'mcp2515' && isBleConnected) {
      setRateMessage(`Configurando MCP2515 a ${newRate} kbps...`);
      try {
        const resp = await elm327Service.sendATCommand(`ATCANRATE ${newRate}`, 1500);
        setRateMessage(resp.includes('OK') ? `MCP2515 listo a ${newRate} kbps` : `Respuesta: ${resp}`);
      } catch {
        setRateMessage('No se pudo confirmar el cambio en el ESP32.');
      }
    } else {
      setRateMessage(`Velocidad seleccionada: ${newRate} kbps`);
    }
  };

  // Auto-Escáner Universal de Bus CAN (prueba 500 -> 250 -> 125 kbps para cualquier vehículo)
  const handleAutoScanBusRate = async () => {
    if (sourceMode === 'sim-logan') {
      setCanRateKbps(500);
      setRateMessage('Auto-Scan Simulador: Bus CAN detectado a 500 kbps (4 IDs activos: 0x186, 0x350, 0x551, 0x60D)');
      return;
    }
    if (!isBleConnected) {
      setRateMessage('Conectate primero por Bluetooth a OBDII-ESP32 para auto-escanear el vehículo.');
      return;
    }

    setIsAutoScanning(true);
    const rates: Array<500 | 250 | 125> = [500, 250, 125];
    try {
      for (const r of rates) {
        setRateMessage(`Probando velocidad ${r} kbps en este vehículo...`);
        await elm327Service.sendATCommand(`ATCANRATE ${r}`, 1200);
        await new Promise((res) => setTimeout(res, 900));
        const snapResp = await elm327Service.sendATCommand('ATCANSNAP', 1000);
        const parsed = parseCanSnapshotResponse(snapResp);
        const count = Object.keys(parsed).length;
        if (count > 0) {
          setCanRateKbps(r);
          setSnapshot(parsed);
          setRateMessage(`✅ ¡Bus CAN encontrado automáticamente a ${r} kbps! (${count} IDs de este vehículo activos)`);
          setIsAutoScanning(false);
          return;
        }
      }
      setRateMessage('No se recibieron tramas en 500/250/125 kbps. Revisá pines 6 y 14 del OBD-II, contacto ON y jumper J1 sacado.');
    } catch {
      setRateMessage('Error durante el auto-escaneo CAN.');
    } finally {
      setIsAutoScanning(false);
    }
  };

  const handleSelectPreset = (preset: (typeof SIGNAL_PRESETS)[number]) => {
    setDraftKind(preset.kind);
    setDraftName(preset.name);
    setDraftIcon(preset.icon);
    setDraftIdleLabel(preset.idleLabel);
    setDraftActiveLabel(preset.activeLabel);
    setDraftUnit(preset.unit || '%');
    setDraftMinRaw(preset.defaultMin ?? 0);
    setDraftMaxRaw(preset.defaultMax ?? 100);
    setDraftTriggerCamera(preset.defaultTriggerCamera);
    setDraftIsDoor(Boolean(preset.isDoor));
  };

  const syncDoorRuleToEsp32 = async (sig: LearnedCanSignal) => {
    if (!isBleConnected) return;
    try {
      const cmd = `ATDOORCFG ${sig.canId},${sig.byteIndex},${sig.bitIndex},${sig.activeBitValue}`;
      const resp = await elm327Service.sendATCommand(cmd, 1500);
      if (resp.includes('OK')) {
        setSyncNotice(`✅ "${sig.name}" sincronizada al ESP32-S3 para disparar la cámara al cerrar la puerta.`);
        setTimeout(() => setSyncNotice(''), 4000);
      }
    } catch {
      // ignore
    }
  };

  const handleSaveLearnedSignal = async () => {
    let newSignal: LearnedCanSignal | null = null;

    if (draftKind === 'analog') {
      const picked = byteCandidates[selectedCandidateIndex];
      if (!picked) return;
      newSignal = {
        id: `can-${Date.now()}`,
        name: draftName.trim() || 'Sensor Analógico',
        kind: 'analog',
        icon: draftIcon,
        canId: picked.canId,
        byteIndex: picked.byteIndex,
        bitIndex: 0,
        idleBitValue: 0,
        activeBitValue: 1,
        idleLabel: draftIdleLabel,
        activeLabel: draftActiveLabel,
        minRawValue: draftMinRaw,
        maxRawValue: draftMaxRaw,
        unit: draftUnit.trim() || '%',
        triggerCamera: false,
        vehicleModelHint: `${vehicle.brand} ${vehicle.model} ${vehicle.year}`,
        createdAt: new Date().toISOString(),
      };
    } else {
      const picked = bitCandidates[selectedCandidateIndex];
      if (!picked) return;
      newSignal = {
        id: `can-${Date.now()}`,
        name: draftName.trim() || 'Sensor CAN',
        kind: 'digital',
        icon: draftIcon,
        canId: picked.canId,
        byteIndex: picked.byteIndex,
        bitIndex: picked.bitIndex,
        idleBitValue: picked.idleBitValue,
        activeBitValue: picked.activeBitValue,
        idleLabel: draftIdleLabel.trim() || 'Inactivo',
        activeLabel: draftActiveLabel.trim() || 'Activo',
        triggerCamera: draftTriggerCamera,
        isDoorForTripCrossCheck: draftIsDoor,
        vehicleModelHint: `${vehicle.brand} ${vehicle.model} ${vehicle.year}`,
        createdAt: new Date().toISOString(),
      };
    }

    const updated = [newSignal, ...learnedSignals];
    setLearnedSignals(updated);
    saveLearnedSignals(updated);

    // Si es puerta digital y estamos conectados por BLE, enviarla directo al ESP32-S3
    if (newSignal.kind === 'digital' && (newSignal.isDoorForTripCrossCheck || newSignal.triggerCamera)) {
      await syncDoorRuleToEsp32(newSignal);
    }

    setWizardStep('idle');
    setBaselineData(null);
    setBitCandidates([]);
    setByteCandidates([]);
  };

  const handleDeleteSignal = (id: string) => {
    const updated = learnedSignals.filter((s) => s.id !== id);
    setLearnedSignals(updated);
    saveLearnedSignals(updated);
  };

  const handleToggleCameraTrigger = (id: string) => {
    const updated = learnedSignals.map((s) =>
      s.id === id ? { ...s, triggerCamera: !s.triggerCamera } : s
    );
    setLearnedSignals(updated);
    saveLearnedSignals(updated);
  };

  const renderSignalIcon = (icon: CanSignalIconKey, isActive: boolean) => {
    const cls = `w-6 h-6 ${isActive ? 'text-amber-300' : 'text-slate-400'}`;
    switch (icon) {
      case 'door-left':
      case 'door-right':
      case 'trunk':
        return isActive ? <DoorOpen className={cls} /> : <DoorClosed className={cls} />;
      case 'lights':
        return <Lightbulb className={cls} />;
      case 'lock':
        return isActive ? <Unlock className={cls} /> : <Lock className={cls} />;
      case 'handbrake':
        return <AlertOctagon className={cls} />;
      case 'seatbelt':
        return <ShieldCheck className={cls} />;
      case 'fuel':
        return <Fuel className={`w-6 h-6 ${isActive ? 'text-rose-400' : 'text-emerald-400'}`} />;
      case 'gauge':
        return <Gauge className="w-6 h-6 text-sky-400" />;
      default:
        return <Activity className={cls} />;
    }
  };

  const activeBitCand = bitCandidates[selectedCandidateIndex];
  const activeByteCand = byteCandidates[selectedCandidateIndex];

  const previewEval =
    draftKind === 'analog' && activeByteCand
      ? evaluateLearnedSignal(
          {
            id: 'preview',
            name: draftName,
            kind: 'analog',
            icon: draftIcon,
            canId: activeByteCand.canId,
            byteIndex: activeByteCand.byteIndex,
            bitIndex: 0,
            idleBitValue: 0,
            activeBitValue: 1,
            idleLabel: draftIdleLabel,
            activeLabel: draftActiveLabel,
            minRawValue: draftMinRaw,
            maxRawValue: draftMaxRaw,
            unit: draftUnit,
            triggerCamera: false,
            createdAt: '',
          },
          snapshot
        )
      : draftKind === 'digital' && activeBitCand
      ? evaluateLearnedSignal(
          {
            id: 'preview',
            name: draftName,
            kind: 'digital',
            icon: draftIcon,
            canId: activeBitCand.canId,
            byteIndex: activeBitCand.byteIndex,
            bitIndex: activeBitCand.bitIndex,
            idleBitValue: activeBitCand.idleBitValue,
            activeBitValue: activeBitCand.activeBitValue,
            idleLabel: draftIdleLabel,
            activeLabel: draftActiveLabel,
            triggerCamera: draftTriggerCamera,
            createdAt: '',
          },
          snapshot
        )
      : null;

  return (
    <div className="space-y-5">
      {/* Encabezado Principal Universal */}
      <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-4 sm:p-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Cpu className="w-5 h-5 text-sky-400" />
              <h2 className="text-lg sm:text-xl font-bold text-white">
                Descubridor Universal de Sensores (Cualquier Vehículo)
              </h2>
            </div>
            <p className="text-xs sm:text-sm text-slate-400 mt-1">
              Conectá el MCP2515 a <strong>cualquier auto</strong> y descubrí sin programar los sensores que no trae el OBD-II universal:{' '}
              <span className="text-sky-300 font-semibold">puertas, combustible (%), baúl, luces, freno de mano, GNC y más</span>.
            </p>
          </div>

          <button
            onClick={() => setWizardStep(wizardStep === 'idle' ? 'choose' : 'idle')}
            className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl font-bold text-sm bg-sky-500 hover:bg-sky-400 text-slate-950 transition shadow-lg shadow-sky-500/20"
          >
            <Plus className="w-4 h-4" />
            {wizardStep === 'idle' ? 'Detectar nuevo sensor' : 'Cerrar asistente'}
          </button>
        </div>

        {/* Selector de Fuente + Auto-Escáner de Velocidad CAN */}
        <div className="mt-4 pt-4 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 bg-slate-950 p-1 rounded-xl border border-slate-800">
            <button
              onClick={() => setSourceMode('mcp2515')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition flex items-center gap-1.5 ${
                sourceMode === 'mcp2515'
                  ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Radio className="w-3.5 h-3.5" />
              MCP2515 Real (BLE)
            </button>
            <button
              onClick={() => setSourceMode('sim-logan')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition flex items-center gap-1.5 ${
                sourceMode === 'sim-logan'
                  ? 'bg-sky-500/20 text-sky-300 border border-sky-500/40'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Play className="w-3.5 h-3.5" />
              Simulador Universal (Prueba en mesa)
            </button>
          </div>

          {/* Selector de velocidad + botón Auto-Scan para cualquier vehículo */}
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              onClick={handleAutoScanBusRate}
              disabled={isAutoScanning}
              className="px-3 py-1.5 rounded-lg text-xs font-bold bg-indigo-500/20 hover:bg-indigo-500/30 border border-indigo-400/50 text-indigo-200 flex items-center gap-1.5"
            >
              <Search className={`w-3.5 h-3.5 ${isAutoScanning ? 'animate-spin' : ''}`} />
              {isAutoScanning ? 'Escaneando...' : 'Auto-Detectar Bus'}
            </button>
            {([500, 250, 125] as const).map((r) => (
              <button
                key={r}
                onClick={() => handleChangeCanRate(r)}
                className={`px-2.5 py-1.5 rounded-lg text-xs font-mono font-bold border ${
                  canRateKbps === r
                    ? 'bg-sky-500/20 text-sky-300 border-sky-500/50'
                    : 'bg-slate-950 text-slate-400 border-slate-800'
                }`}
              >
                {r}k
              </button>
            ))}
          </div>
        </div>

        {rateMessage && <p className="mt-2 text-xs text-sky-300 font-mono">{rateMessage}</p>}
        {syncNotice && <p className="mt-2 text-xs text-emerald-300 font-semibold">{syncNotice}</p>}

        {sourceMode === 'mcp2515' && !isBleConnected && (
          <div className="mt-3 p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-amber-200">
            <div className="flex items-start gap-2">
              <Info className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
              <span>
                Conectate por Bluetooth a{' '}
                <code className="bg-slate-950 px-1.5 py-0.5 rounded text-sky-300">OBDII-ESP32</code>,
                tocá <strong>Auto-Detectar Bus</strong> y empezá a detectar puertas, combustible y luces de cualquier vehículo (sin jumper <strong>J1</strong>).
              </span>
            </div>
            <button
              onClick={onGoToConnection}
              className="px-3 py-1.5 rounded-lg bg-amber-500 text-slate-950 font-bold shrink-0"
            >
              Ir a Conectar BLE
            </button>
          </div>
        )}
      </div>

      {/* Panel Simulador Universal (Puertas + Combustible + Freno) */}
      {sourceMode === 'sim-logan' && (
        <div className="bg-slate-900/70 border border-sky-500/30 rounded-2xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider text-sky-300 flex items-center gap-1.5">
              <Sparkles className="w-4 h-4" />
              Simulador de Vehículo en Mesa (Puertas Digitales + Combustible/Freno Analógicos)
            </span>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {(
              [
                ['driverDoor', 'Puerta Conductor'],
                ['passengerDoor', 'Puerta Acompañante'],
                ['rearLeftDoor', 'Trasera Izq.'],
                ['rearRightDoor', 'Trasera Der.'],
                ['trunkOpen', 'Baúl'],
                ['handbrake', 'Freno de Mano'],
                ['highBeam', 'Luces Altas'],
                ['unlocked', 'Destrabado'],
              ] as Array<[keyof LoganSimState, string]>
            ).map(([key, label]) => {
              const active = Boolean(simState[key]);
              return (
                <button
                  key={key}
                  onClick={() => setSimState((prev) => ({ ...prev, [key]: !prev[key] }))}
                  className={`px-3 py-2 rounded-xl text-xs font-bold border transition text-left flex items-center justify-between ${
                    active
                      ? 'bg-amber-500/20 border-amber-400 text-amber-200'
                      : 'bg-slate-950 border-slate-800 text-slate-300 hover:border-slate-700'
                  }`}
                >
                  <span>{label}</span>
                  <span
                    className={`w-2.5 h-2.5 rounded-full ${
                      active ? 'bg-amber-400 shadow-[0_0_8px_#fbbf24]' : 'bg-slate-700'
                    }`}
                  />
                </button>
              );
            })}
          </div>

          {/* Sliders analógicos de combustible y freno para probar detección de bytes */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-slate-800/80">
            <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-2.5">
              <div className="flex justify-between text-xs mb-1">
                <span className="text-emerald-300 font-bold flex items-center gap-1">
                  <Fuel className="w-3.5 h-3.5" /> Tanque Combustible (Simulado 0x551 B0)
                </span>
                <span className="font-mono font-bold text-white">{simState.fuelPercent}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={100}
                value={simState.fuelPercent}
                onChange={(e) => setSimState((p) => ({ ...p, fuelPercent: Number(e.target.value) }))}
                className="w-full accent-emerald-400"
              />
            </div>

            <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-2.5">
              <div className="flex justify-between text-xs mb-1">
                <span className="text-sky-300 font-bold flex items-center gap-1">
                  <Gauge className="w-3.5 h-3.5" /> Pedal de Freno (Simulado 0x551 B3)
                </span>
                <span className="font-mono font-bold text-white">
                  {Math.round((simState.brakePressure / 255) * 100)}%
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={255}
                value={simState.brakePressure}
                onChange={(e) => setSimState((p) => ({ ...p, brakePressure: Number(e.target.value) }))}
                className="w-full accent-sky-400"
              />
            </div>
          </div>
        </div>
      )}

      {/* ASISTENTE DE APRENDIZAJE EN 3 PASOS */}
      {wizardStep !== 'idle' && (
        <div className="bg-slate-900 border-2 border-sky-500/50 rounded-2xl p-4 sm:p-5 shadow-xl shadow-sky-950/40 space-y-4">
          {wizardStep === 'choose' && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-bold text-white text-base">
                  Paso 1 de 3 · Elegí qué sensor de este vehículo querés detectar
                </h3>
                <div className="flex gap-1.5 bg-slate-950 p-1 rounded-lg border border-slate-800 text-xs">
                  <button
                    onClick={() => setDraftKind('digital')}
                    className={`px-2.5 py-1 rounded font-bold ${
                      draftKind === 'digital' ? 'bg-sky-500 text-slate-950' : 'text-slate-400'
                    }`}
                  >
                    ON / OFF (Puerta, Luz)
                  </button>
                  <button
                    onClick={() => setDraftKind('analog')}
                    className={`px-2.5 py-1 rounded font-bold ${
                      draftKind === 'analog' ? 'bg-emerald-500 text-slate-950' : 'text-slate-400'
                    }`}
                  >
                    Nivel / % (Combustible, Pedal)
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap gap-2">
                {SIGNAL_PRESETS.map((preset) => (
                  <button
                    key={preset.name}
                    onClick={() => handleSelectPreset(preset)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition ${
                      draftName === preset.name
                        ? preset.kind === 'analog'
                          ? 'bg-emerald-500/20 border-emerald-400 text-emerald-200'
                          : 'bg-sky-500/20 border-sky-400 text-sky-200'
                        : 'bg-slate-950 border-slate-800 text-slate-300 hover:border-slate-700'
                    }`}
                  >
                    {preset.kind === 'analog' ? '📊 ' : '🔘 '}
                    {preset.name}
                  </button>
                ))}
              </div>

              {draftKind === 'digital' ? (
                <>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">Nombre del sensor</label>
                      <input
                        value={draftName}
                        onChange={(e) => setDraftName(e.target.value)}
                        className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-sm text-white"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">Estado normal</label>
                      <input
                        value={draftIdleLabel}
                        onChange={(e) => setDraftIdleLabel(e.target.value)}
                        className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-sm text-white"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">Estado activado</label>
                      <input
                        value={draftActiveLabel}
                        onChange={(e) => setDraftActiveLabel(e.target.value)}
                        className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-sm text-white"
                      />
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-4">
                    <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={draftTriggerCamera}
                        onChange={(e) => setDraftTriggerCamera(e.target.checked)}
                        className="rounded"
                      />
                      <Camera className="w-4 h-4 text-sky-400" />
                      Disparar ráfaga ESP32-CAM al cerrarse esta puerta
                    </label>
                    <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={draftIsDoor}
                        onChange={(e) => setDraftIsDoor(e.target.checked)}
                        className="rounded"
                      />
                      Sincronizar como Puerta de Viajes en el ESP32-S3
                    </label>
                  </div>
                </>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                  <div className="sm:col-span-2">
                    <label className="block text-[11px] text-slate-400 mb-1">Nombre (ej: Combustible, GNC, Freno)</label>
                    <input
                      value={draftName}
                      onChange={(e) => setDraftName(e.target.value)}
                      className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-sm text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">Valor crudo 0% (Mín)</label>
                    <input
                      type="number"
                      value={draftMinRaw}
                      onChange={(e) => setDraftMinRaw(Number(e.target.value))}
                      className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-sm text-white font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">Valor crudo 100% (Máx)</label>
                    <input
                      type="number"
                      value={draftMaxRaw}
                      onChange={(e) => setDraftMaxRaw(Number(e.target.value))}
                      className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-sm text-white font-mono"
                    />
                  </div>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  onClick={() => setWizardStep('idle')}
                  className="px-4 py-2 rounded-xl text-xs font-bold text-slate-400 hover:text-white"
                >
                  Cancelar
                </button>
                <button
                  onClick={() => setWizardStep('capturing-base')}
                  className="px-5 py-2.5 rounded-xl text-xs font-bold bg-sky-500 hover:bg-sky-400 text-slate-950"
                >
                  {draftKind === 'analog'
                    ? `Capturar nivel inicial de "${draftName}" →`
                    : `Dejar "${draftName}" en "${draftIdleLabel}" y Capturar Base →`}
                </button>
              </div>
            </>
          )}

          {wizardStep === 'capturing-base' && (
            <div className="text-center py-4 space-y-3">
              <RefreshCw className="w-8 h-8 text-sky-400 animate-spin mx-auto" />
              <h3 className="font-bold text-white">
                Paso 2 de 3 · Escuchando estado en reposo (filtrando ruido del motor)...
              </h3>
              <p className="text-xs text-slate-400">
                No toques nada por 2 segundos. Descartamos automáticamente RPM y contadores internos.
              </p>
              <div className="max-w-md mx-auto h-2.5 bg-slate-950 rounded-full overflow-hidden border border-slate-800">
                <div
                  className="h-full bg-sky-400 transition-all duration-300"
                  style={{ width: `${baseProgress}%` }}
                />
              </div>
            </div>
          )}

          {wizardStep === 'wait-action' && (
            <div className="text-center py-4 space-y-3">
              <div className="inline-flex items-center gap-2 px-4 py-1.5 rounded-full bg-amber-500/20 border border-amber-500/40 text-amber-300 text-xs font-bold">
                <Radio className="w-4 h-4 animate-pulse" />
                ESCUCHANDO CAMBIOS EN EL BUS CAN
              </div>
              <h3 className="text-lg font-bold text-white">
                {draftKind === 'analog'
                  ? `¡Ahora variá "${draftName}"!`
                  : `¡Ahora accioná "${draftName}" (${draftActiveLabel})!`}
              </h3>
              <p className="text-xs text-slate-400 max-w-md mx-auto">
                {draftKind === 'analog'
                  ? sourceMode === 'sim-logan'
                    ? 'Mové el slider de Combustible o Pedal de Freno arriba para que la app detecte el byte exacto.'
                    : 'Variá el valor en el auto (ej: pisá el freno, girá el volante o cargá combustible/mové flotante).'
                  : sourceMode === 'sim-logan'
                  ? 'Tocá el botón correspondiente arriba en el simulador para ver cómo detecta el bit.'
                  : 'Abrí la puerta, prendé la luz o accioná el interruptor en el vehículo.'}
              </p>
              <div className="text-[11px] font-mono text-slate-500">
                IDs en memoria: {Object.keys(baselineData?.baseline || {}).length} · Ruido filtrado:{' '}
                {baselineData?.volatileBitKeys.size || 0} bits
              </div>
              <button
                onClick={() => setWizardStep('capturing-base')}
                className="px-3 py-1.5 rounded-lg text-xs bg-slate-800 text-slate-300 hover:bg-slate-700"
              >
                Re-capturar base
              </button>
            </div>
          )}

          {wizardStep === 'confirm' && (activeBitCand || activeByteCand) && (
            <div className="space-y-4">
              <div className="flex items-center gap-2 text-emerald-400">
                <CheckCircle2 className="w-5 h-5" />
                <h3 className="font-bold text-base">
                  ¡Sensor "{draftName}" encontrado automáticamente!
                </h3>
              </div>

              <div className="bg-slate-950 border border-emerald-500/40 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <div className="text-xs text-slate-400">Dirección CAN detectada en este vehículo:</div>
                  {draftKind === 'analog' && activeByteCand ? (
                    <div className="font-mono text-sm sm:text-base text-emerald-300 font-bold mt-1">
                      ID 0x{activeByteCand.canId} · Byte {activeByteCand.byteIndex} (cambió de{' '}
                      {activeByteCand.baseValue} → {activeByteCand.newValue})
                    </div>
                  ) : activeBitCand ? (
                    <div className="font-mono text-sm sm:text-base text-sky-300 font-bold mt-1">
                      ID 0x{activeBitCand.canId} · Byte {activeBitCand.byteIndex} · Bit{' '}
                      {activeBitCand.bitIndex} ({activeBitCand.idleBitValue} → {activeBitCand.activeBitValue})
                    </div>
                  ) : null}
                  <p className="text-xs text-slate-400 mt-1">
                    Probá moverlo ahora para confirmar que la lectura en vivo responde exacto:
                  </p>
                </div>

                <div className="px-4 py-3 rounded-xl border bg-slate-900 border-emerald-500/40 text-center min-w-[140px]">
                  <div className="flex justify-center mb-1">
                    {renderSignalIcon(draftIcon, Boolean(previewEval?.isActive))}
                  </div>
                  {draftKind === 'analog' ? (
                    <div className="text-xl font-mono font-extrabold text-emerald-300">
                      {previewEval?.scaledPercent ?? 0}
                      {draftUnit}
                    </div>
                  ) : (
                    <div className="text-sm font-extrabold uppercase text-white">
                      {previewEval?.isActive ? draftActiveLabel : draftIdleLabel}
                    </div>
                  )}
                </div>
              </div>

              <div className="flex items-center justify-end gap-2">
                <button
                  onClick={() => setWizardStep('capturing-base')}
                  className="px-4 py-2 rounded-xl text-xs font-bold bg-slate-800 text-slate-300 hover:bg-slate-700"
                >
                  Reintentar
                </button>
                <button
                  onClick={handleSaveLearnedSignal}
                  className="px-5 py-2.5 rounded-xl text-xs font-bold bg-emerald-500 hover:bg-emerald-400 text-slate-950"
                >
                  Guardar Sensor para este Vehículo
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* TABLERO EN VIVO DE SENSORES DESCUBIERTOS */}
      <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-4 sm:p-5">
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-sm font-bold text-white uppercase tracking-wider">
            Sensores Descubiertos en Vivo ({learnedSignals.length})
          </h3>
          <span className="text-[11px] text-slate-400">
            Bus {canRateKbps} kbps · Actualización en vivo
          </span>
        </div>

        {learnedSignals.length === 0 ? (
          <div className="text-center py-8 px-4 bg-slate-950/60 border border-dashed border-slate-800 rounded-xl">
            <Fuel className="w-9 h-9 text-slate-600 mx-auto mb-2" />
            <p className="text-sm font-semibold text-slate-300">
              Todavía no guardaste sensores personalizados para este vehículo
            </p>
            <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
              Tocá <strong>“Detectar nuevo sensor”</strong> para enseñarle puertas, nivel de combustible (%), baúl, freno de mano o luces de cualquier auto sin programar nada.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {learnedSignals.map((sig) => {
              const ev = evaluateLearnedSignal(sig, snapshot);
              return (
                <div
                  key={sig.id}
                  className={`rounded-xl p-3.5 border transition ${
                    sig.kind === 'digital' && ev.isActive
                      ? 'bg-amber-500/15 border-amber-400/70 shadow-lg shadow-amber-500/10'
                      : 'bg-slate-950/80 border-slate-800'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2.5">
                      <div
                        className={`p-2 rounded-lg ${
                          ev.isActive ? 'bg-amber-500/20' : 'bg-slate-900'
                        }`}
                      >
                        {renderSignalIcon(sig.icon, ev.isActive)}
                      </div>
                      <div>
                        <div className="text-sm font-bold text-white">{sig.name}</div>
                        <div className="text-[11px] font-mono text-slate-500">
                          0x{sig.canId} · B{sig.byteIndex}
                          {sig.kind === 'digital' ? ` · bit ${sig.bitIndex}` : ' · Byte %'}
                        </div>
                      </div>
                    </div>

                    <button
                      onClick={() => handleDeleteSignal(sig.id)}
                      title="Eliminar sensor"
                      className="text-slate-600 hover:text-rose-400 p-1"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>

                  {sig.kind === 'analog' ? (
                    <div className="mt-3 space-y-1.5">
                      <div className="flex items-baseline justify-between">
                        <span className="text-xl font-mono font-extrabold text-emerald-300">
                          {ev.available ? `${ev.scaledPercent}${sig.unit || '%'}` : '--'}
                        </span>
                        <span className="text-[11px] font-mono text-slate-500">
                          Raw: {ev.rawByte ?? '--'}
                        </span>
                      </div>
                      <div className="h-2 bg-slate-900 rounded-full overflow-hidden border border-slate-800">
                        <div
                          className={`h-full transition-all duration-300 ${
                            (ev.scaledPercent ?? 0) <= 15 && sig.icon === 'fuel'
                              ? 'bg-rose-500'
                              : 'bg-emerald-400'
                          }`}
                          style={{ width: `${ev.scaledPercent ?? 0}%` }}
                        />
                      </div>
                    </div>
                  ) : (
                    <div className="mt-3 flex items-center justify-between gap-1.5">
                      <span
                        className={`px-2.5 py-1 rounded-full text-xs font-extrabold uppercase ${
                          !ev.available
                            ? 'bg-slate-800 text-slate-400'
                            : ev.isActive
                            ? 'bg-amber-400 text-slate-950'
                            : 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                        }`}
                      >
                        {!ev.available
                          ? 'Sin trama CAN'
                          : ev.isActive
                          ? sig.activeLabel
                          : sig.idleLabel}
                      </span>

                      <div className="flex items-center gap-1">
                        {isBleConnected && (
                          <button
                            onClick={() => syncDoorRuleToEsp32(sig)}
                            className="p-1.5 rounded-lg bg-slate-900 border border-slate-800 text-sky-400 hover:bg-slate-800"
                            title="Enviar esta puerta al ESP32-S3"
                          >
                            <Send className="w-3.5 h-3.5" />
                          </button>
                        )}
                        <button
                          onClick={() => handleToggleCameraTrigger(sig.id)}
                          className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-semibold border transition ${
                            sig.triggerCamera
                              ? 'bg-sky-500/15 border-sky-500/40 text-sky-300'
                              : 'bg-slate-900 border-slate-800 text-slate-500'
                          }`}
                        >
                          <Camera className="w-3.5 h-3.5" />
                          {sig.triggerCamera ? 'CAM' : 'Off'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* MONITOR CAN CRUDO DESPLEGABLE */}
      <div className="bg-slate-900/80 border border-slate-800 rounded-2xl overflow-hidden">
        <button
          onClick={() => setShowRawMonitor(!showRawMonitor)}
          className="w-full px-4 py-3 flex items-center justify-between text-xs font-bold text-slate-300 hover:bg-slate-800/40"
        >
          <span className="flex items-center gap-2">
            <Activity className="w-4 h-4 text-sky-400" />
            Monitor de Tramas CAN en vivo ({Object.keys(snapshot).length} IDs detectados a {canRateKbps} kbps)
          </span>
          {showRawMonitor ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
        </button>

        {showRawMonitor && (
          <div className="px-4 pb-4 space-y-1.5 font-mono text-xs">
            {Object.keys(snapshot).length === 0 ? (
              <div className="text-slate-500 py-2">Esperando paquetes CAN del MCP2515...</div>
            ) : (
              Object.entries(snapshot)
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([id, bytes]) => {
                  const prev = prevSnapshot[id] || [];
                  return (
                    <div
                      key={id}
                      className="flex items-center gap-3 bg-slate-950 px-3 py-1.5 rounded-lg border border-slate-800/80 overflow-x-auto"
                    >
                      <span className="text-sky-400 font-bold w-14 shrink-0">0x{id}</span>
                      <div className="flex gap-1.5">
                        {bytes.map((b, i) => {
                          const changed = prev[i] !== undefined && prev[i] !== b;
                          return (
                            <span
                              key={i}
                              className={`px-1.5 py-0.5 rounded ${
                                changed
                                  ? 'bg-amber-500/30 text-amber-200 font-bold'
                                  : 'text-slate-300'
                              }`}
                            >
                              {b.toString(16).toUpperCase().padStart(2, '0')}
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  );
                })
            )}
          </div>
        )}
      </div>
    </div>
  );
};
