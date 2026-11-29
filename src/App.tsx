import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  DeviceConfig,
  KeyStatus,
  LogEntry,
  INITIAL_DEVICE_CONFIG,
  SerialCommandReply,
  ProductivityProfile,
  PRODUCTIVITY_PROFILES,
  LayerKey,
  EncoderConfig,
  EncoderAction,
  OledThemeConfig,
  DEFAULT_OLED_THEME,
  ConnectionMode,
} from './types/driftpad';
import { fitToFirmwareLimits, getValidatedBackupProfiles } from './services/profileValidation';
import { DriftPadDspEngine } from './engine/dspEngine';
import { clampActuationMm, clampRtSensMm } from './engine/limits';
import { audioService } from './services/audioService';
import { Header } from './components/Header';
import { KeyMatrix } from './components/KeyMatrix';
import { SelectedKeyInspector } from './components/SelectedKeyInspector';
import { RotaryEncoderDial } from './components/RotaryEncoderDial';
import { RapidTriggerTuning } from './components/RapidTriggerTuning';
import { OledCanvas } from './components/OledCanvas';
import { SerialConsole } from './components/SerialConsole';
import { RemapModal } from './components/RemapModal';
import { HardwareInfoModal } from './components/HardwareInfoModal';
import { OledThemeModal } from './components/OledThemeModal';
import { FlashFirmwareModal } from './components/FlashFirmwareModal';
import {
  Sliders,
  Disc3,
  Terminal,
  Wrench,
  Check,
  RotateCcw,
  DownloadCloud,
  Shield,
  Info,
  Sparkles,
  Save,
  Volume2,
  VolumeX,
} from 'lucide-react';

// Browser storage can be blocked (private windows, strict settings); reading it must not stop the app
const readStorage = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

const writeStorage = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    // storage unavailable
  }
};

/**
 * The stored profiles the Studio can open, without duplicate ids. This is looser than a backup import
 * on purpose: a profile saved by an older Studio (an empty label, say) still loads; only one missing
 * the parts every screen reads (tuning, three layers of 16 keys, the encoder) is left out.
 */
const keepLoadableProfiles = (value: unknown): ProductivityProfile[] => {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.filter((candidate): candidate is ProductivityProfile => {
    const p = candidate as Partial<ProductivityProfile> | null;
    const loadable =
      typeof p === 'object' &&
      p !== null &&
      typeof p.id === 'string' &&
      typeof p.name === 'string' &&
      !seen.has(p.id) &&
      typeof p.tuning === 'object' &&
      p.tuning !== null &&
      Number.isFinite(p.tuning.actuation) &&
      Number.isFinite(p.tuning.rt_sens) &&
      typeof p.encoder === 'object' &&
      p.encoder !== null &&
      Array.isArray(p.layers) &&
      p.layers.length === 3 &&
      p.layers.every(
        (layer) =>
          Array.isArray(layer) &&
          layer.length === 16 &&
          layer.every((key) => typeof key === 'object' && key !== null && typeof key.code === 'number')
      );
    if (loadable) seen.add(p.id as string);
    return loadable;
  });
};

export const App: React.FC = () => {
  // Services. The Studio only drives the Digital Twin; Connect USB opens the device configurator.
  const dspEngineRef = useRef<DriftPadDspEngine | null>(null);

  // Connection & Config State
  const [connectionMode, setConnectionMode] = useState<ConnectionMode>('virtual');
  const [deviceConfig, setDeviceConfig] = useState<DeviceConfig>(INITIAL_DEVICE_CONFIG);
  const [activeLayerIdx, setActiveLayerIdx] = useState<number>(0);
  const [keysStatus, setKeysStatus] = useState<KeyStatus[]>([]);
  const [selectedSimKey, setSelectedSimKey] = useState<number>(0);
  const [currentSimTravel, setCurrentSimTravel] = useState<number>(0.0);
  const [hidEnabled, setHidEnabled] = useState<boolean>(false);
  const [audioFeedbackEnabled, setAudioFeedbackEnabled] = useState<boolean>(true);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [commissioning, setCommissioning] = useState({
    calibrated: false,
    oledChecked: false,
    saved: false,
  });

  // Right Deck Tab: 'tuning' | 'encoder' | 'console' | 'tools'
  const [deckTab, setDeckTab] = useState<'tuning' | 'encoder' | 'console' | 'tools'>('tuning');

  // Productivity Profiles
  const droppedProfilesRef = useRef(0);
  const [profiles, setProfiles] = useState<ProductivityProfile[]>(() => {
    const saved = readStorage('driftpad_profiles');
    if (saved) {
      try {
        const parsed: unknown = JSON.parse(saved);
        // One damaged stored profile used to crash the app on every load. Damaged ones are left out
        // and the original text is kept.
        const valid = keepLoadableProfiles(parsed);
        if (Array.isArray(parsed) && valid.length < parsed.length) {
          droppedProfilesRef.current = parsed.length - valid.length;
          writeStorage('driftpad_profiles_damaged', saved);
        }
        if (valid.length > 0) {
          const stored = valid.map(fitToFirmwareLimits);
          const hasNumpad = stored.some((p) => p.id === 'number-pad');
          if (hasNumpad) return stored;
          return [PRODUCTIVITY_PROFILES[0], ...stored];
        }
      } catch {
        // use default
      }
    }
    return PRODUCTIVITY_PROFILES;
  });

  const [activeProfileId, setActiveProfileId] = useState<string>(() => {
    const saved = readStorage('driftpad_active_profile_id');
    if (saved && saved !== 'developer-git') return saved;
    return 'number-pad';
  });

  // OLED & Screensaver states
  const [isSleeping, setIsSleeping] = useState<boolean>(false);
  const [screensaverActive, setScreensaverActive] = useState<boolean>(false);
  const [forcedAnim, setForcedAnim] = useState<number>(-1);

  // Modals
  const [remapModalOpen, setRemapModalOpen] = useState<boolean>(false);
  const [remapKeyIdx, setRemapKeyIdx] = useState<number>(0);
  const [remapLayerIdx, setRemapLayerIdx] = useState<number>(0);
  const [hardwareInfoOpen, setHardwareInfoOpen] = useState<boolean>(false);
  const [oledThemeModalOpen, setOledThemeModalOpen] = useState<boolean>(false);
  const [flashModalOpen, setFlashModalOpen] = useState<boolean>(false);

  // Heatmap Usage Statistics per Profile
  const [heatmapCounts, setHeatmapCounts] = useState<Record<string, Record<number, number>>>(() => {
    const saved = readStorage('driftpad_heatmap_counts');
    if (saved) {
      try {
        const parsed: unknown = JSON.parse(saved);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          return parsed as Record<string, Record<number, number>>;
        }
      } catch {
        // use defaults
      }
    }
    return {
      'number-pad': {
        14: 210, // 0
        15: 240, // ENT
        1: 145, // 7
        2: 155, // 8
        3: 138, // 9
        5: 162, // 4
        6: 170, // 5
        7: 146, // 6
        9: 165, // 1
        10: 172, // 2
        11: 154, // 3
        13: 118, // +
        12: 95, // -
        8: 88, // *
        4: 82, // /
        0: 70, // ESC
      },
      'developer-git': {
        12: 142, 0: 110, 4: 89, 15: 95, 5: 72, 11: 65, 8: 61, 1: 54, 3: 52, 2: 48, 9: 38, 6: 34, 7: 29, 10: 25, 13: 20, 14: 4,
      },
      'video-editing': {
        7: 180, 1: 125, 2: 92, 4: 85, 5: 83, 12: 78, 13: 74, 6: 41, 0: 60, 8: 35, 10: 38, 9: 30, 11: 28, 14: 22, 15: 16, 3: 18,
      },
      '3d-cad-blender': {
        4: 165, 5: 150, 6: 132, 7: 118, 0: 102, 8: 95, 11: 74, 10: 62, 9: 55, 1: 45, 2: 40, 3: 42, 12: 38, 13: 25, 14: 12, 15: 18,
      },
      'finance-sheets': {
        15: 195, 4: 140, 8: 115, 14: 98, 1: 88, 2: 84, 3: 82, 5: 78, 6: 76, 7: 74, 9: 72, 10: 70, 11: 68, 12: 55, 13: 42, 0: 48,
      },
      'design-multitask': {
        0: 145, 1: 120, 4: 110, 14: 95, 3: 85, 2: 75, 8: 65, 9: 60, 15: 52, 12: 45, 13: 35, 7: 38, 5: 32, 6: 25, 10: 20, 11: 18,
      },
    };
  });

  // Notification Banner
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showToast = (msg: string) => {
    setToastMessage(msg);
    // An older toast's timer must not hide a newer toast early
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToastMessage(null), 3000);
  };

  const recordKeyPress = useCallback(
    (keyIdx: number) => {
      if (audioFeedbackEnabled) {
        audioService.playKeyClick('down');
      }
      setHeatmapCounts((prev) => {
        const currentProfileCounts = prev[activeProfileId] || {};
        const newCount = (currentProfileCounts[keyIdx] || 0) + 1;
        const next = {
          ...prev,
          [activeProfileId]: {
            ...currentProfileCounts,
            [keyIdx]: newCount,
          },
        };
        try {
          localStorage.setItem('driftpad_heatmap_counts', JSON.stringify(next));
        } catch {
          // ignore
        }
        return next;
      });
    },
    [activeProfileId, audioFeedbackEnabled]
  );

  const handleResetHeatmap = useCallback(() => {
    setHeatmapCounts((prev) => {
      const next = { ...prev, [activeProfileId]: {} };
      try {
        localStorage.setItem('driftpad_heatmap_counts', JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
    showToast('Heatmap counters reset for this profile');
  }, [activeProfileId]);

  const addLog = useCallback(
    (direction: 'TX' | 'RX' | 'INFO' | 'ERR', text: string) => {
      const now = new Date();
      const timeStr = now.toTimeString().split(' ')[0];
      setLogs((prev) => [
        ...prev.slice(-150),
        {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          timestamp: timeStr,
          direction,
          text,
        },
      ]);
    },
    []
  );

  const handleIncomingLine = useCallback(
    (line: string) => {
      try {
        const data: SerialCommandReply = JSON.parse(line);

        if (data.type === 'config') {
          setDeviceConfig((prev) => ({
            ...prev,
            actuation: data.actuation ?? prev.actuation,
            rt_sens: data.rt_sens ?? prev.rt_sens,
            rt_enabled: data.rt_enabled ?? prev.rt_enabled,
            active_layer: data.active_layer ?? prev.active_layer,
            layers: data.layers ?? prev.layers,
          }));
          if (data.active_layer !== undefined) {
            setActiveLayerIdx(data.active_layer);
          }
        } else if (data.type === 'status') {
          if (data.keys) {
            setKeysStatus(data.keys);
          }
          if (data.active_layer !== undefined) {
            setDeviceConfig((prev) => ({ ...prev, active_layer: data.active_layer! }));
            setActiveLayerIdx(data.active_layer!);
          }
        } else if (data.type === 'sim_event') {
          if (data.key !== undefined) {
            const numTravel =
              typeof data.travel === 'string' ? parseFloat(data.travel) : data.travel ?? 0;
            setKeysStatus((prev) => {
              const next = [...prev];
              if (next[data.key!]) {
                next[data.key!] = {
                  ...next[data.key!],
                  travel: numTravel,
                  pressed: !!data.pressed,
                };
              }
              return next;
            });
            if (data.key === selectedSimKey) {
              setCurrentSimTravel(numTravel);
            }
            if (data.pressed && data.edge) {
              recordKeyPress(data.key);
            }
          }
        } else if (data.status === 'ok') {
          if (data.screensaver !== undefined) setScreensaverActive(data.screensaver);
          if (data.sleep !== undefined) setIsSleeping(data.sleep);
          if (data.wake !== undefined) setIsSleeping(!data.wake);
          if (data.anim !== undefined) setForcedAnim(data.anim);
          if (data.hid_output !== undefined) setHidEnabled(data.hid_output);
        }
      } catch {
        // Text telemetry
      }
    },
    [selectedSimKey, recordKeyPress]
  );

  // The engine and serial callbacks are created once; they call the latest handler through this ref,
  // so selecting a key or switching profile does not tear them down and reset the layer
  const handleIncomingLineRef = useRef(handleIncomingLine);
  handleIncomingLineRef.current = handleIncomingLine;

  const sendSerialCommand = useCallback(
    (cmd: string) => {
      const trimmed = cmd.trim();
      if (!trimmed) return;

      addLog('TX', trimmed);
      // The engine reports every reply through its output callback, which already logs it and
      // hands it to handleIncomingLine; handling the return value too counted each press twice.
      dspEngineRef.current?.processCommand(trimmed);
    },
    [addLog]
  );

  // The engine wakes the display itself on key input and most commands; mirror its state so the
  // preview never stays on "DISPLAY SLEEPING" while the engine is awake.
  const syncDisplayState = useCallback(() => {
    const engine = dspEngineRef.current;
    if (!engine) return;
    setIsSleeping(engine.isDisplaySleeping());
    setScreensaverActive(engine.isScreensaverActive());
  }, []);

  // Initialize engine and profile
  useEffect(() => {
    const engine = new DriftPadDspEngine((line) => {
      addLog('RX', line);
      handleIncomingLineRef.current(line);
      syncDisplayState();
    });
    dspEngineRef.current = engine;

    const initialProfile = profiles.find((p) => p.id === activeProfileId) || profiles[0];
    const initialConfig: DeviceConfig = {
      actuation: initialProfile.tuning.actuation,
      rt_sens: initialProfile.tuning.rt_sens,
      rt_enabled: initialProfile.tuning.rt_enabled,
      active_layer: 0,
      activeProfileId: initialProfile.id,
      layers: JSON.parse(JSON.stringify(initialProfile.layers)),
      encoder: JSON.parse(JSON.stringify(initialProfile.encoder)),
    };

    engine.setConfig(initialConfig);
    setDeviceConfig(initialConfig);
    setActiveLayerIdx(0);
    setKeysStatus(engine.getKeysStatus());

    addLog('INFO', `DriftPad Studio loaded: [${initialProfile.name}]`);
    if (droppedProfilesRef.current) {
      addLog(
        'ERR',
        `${droppedProfilesRef.current} stored profile(s) were damaged and left out; the original is kept in browser storage as driftpad_profiles_damaged.`
      );
    }

    return () => {
      engine.dispose();
    };
  }, [addLog, syncDisplayState]);

  const saveProfilesToStorage = (updatedProfiles: ProductivityProfile[]) => {
    setProfiles(updatedProfiles);
    try {
      localStorage.setItem('driftpad_profiles', JSON.stringify(updatedProfiles));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      addLog('ERR', `Could not persist profiles: ${message}`);
      showToast('Profiles changed, but browser storage is unavailable');
    }
  };

  const applyProfile = (target: ProductivityProfile) => {
    const profileId = target.id;
    if (!target) return;

    setActiveProfileId(profileId);
    try {
      localStorage.setItem('driftpad_active_profile_id', profileId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      addLog('ERR', `Could not persist active profile: ${message}`);
      showToast('Active profile changed, but browser storage is unavailable');
    }

    const nextConfig: DeviceConfig = {
      actuation: target.tuning.actuation,
      rt_sens: target.tuning.rt_sens,
      rt_enabled: target.tuning.rt_enabled,
      active_layer: 0,
      activeProfileId: target.id,
      layers: JSON.parse(JSON.stringify(target.layers)),
      encoder: JSON.parse(JSON.stringify(target.encoder)),
    };

    setDeviceConfig(nextConfig);
    setActiveLayerIdx(0);
    if (dspEngineRef.current) {
      dspEngineRef.current.setConfig(nextConfig);
      setKeysStatus(dspEngineRef.current.getKeysStatus());
    }

    sendSerialCommand(`SET_ACTUATION ${target.tuning.actuation.toFixed(2)}`);
    sendSerialCommand(`SET_RT_SENS ${target.tuning.rt_sens.toFixed(2)}`);
    sendSerialCommand(`SET_RT_ENABLE ${target.tuning.rt_enabled ? 1 : 0}`);
    sendSerialCommand('SET_LAYER 0');

    addLog('INFO', `Switched to profile: ${target.name}`);
    showToast(`Loaded profile: ${target.name}`);
  };

  const handleSelectLayer = (lIdx: number) => {
    setActiveLayerIdx(lIdx);
    setDeviceConfig((prev) => ({ ...prev, active_layer: lIdx }));
    sendSerialCommand(`SET_LAYER ${lIdx}`);
    showToast(`Active Layer: L${lIdx}`);
  };

  const handleSelectProfile = (profileId: string, sourceProfiles = profiles) => {
    const target = sourceProfiles.find((p) => p.id === profileId);
    if (target) applyProfile(target);
  };

  const handleExportProfiles = () => {
    const backupData = {
      driftpad_version: '2.0',
      exported_at: new Date().toISOString(),
      active_profile_id: activeProfileId,
      profiles,
    };
    const jsonStr = JSON.stringify(backupData, null, 2);
    const blob = new Blob([jsonStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `driftpad-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    addLog('INFO', 'Profiles exported successfully.');
    showToast('Backup exported to JSON');
  };

  const handleImportProfiles = (file: File) => {
    // Limit import size to 500KB to prevent DoS via large JSON payloads
    if (file.size > 500 * 1024) {
      alert('File size exceeds maximum allowed limit of 500KB.');
      return;
    }

    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const text = e.target?.result as string;
        const parsed = JSON.parse(text);
        const importedProfiles = getValidatedBackupProfiles(parsed);
        if (importedProfiles) {
          saveProfilesToStorage(importedProfiles);
          const requestedId =
            typeof parsed.active_profile_id === 'string' ? parsed.active_profile_id : '';
          const selectedId = importedProfiles.some((p) => p.id === requestedId)
            ? requestedId
            : importedProfiles[0].id;
          applyProfile(importedProfiles.find((p) => p.id === selectedId)!);
          addLog('INFO', `Imported ${importedProfiles.length} validated profiles.`);
          showToast(`Imported ${importedProfiles.length} profiles`);
        } else {
          addLog('ERR', 'Rejected invalid profile backup file.');
          showToast('Invalid profile backup: no changes were applied');
        }
      } catch (err) {
        addLog('ERR', `Failed to parse profile backup: ${String(err)}`);
        showToast('Could not parse profile backup JSON');
      }
    };
    reader.readAsText(file);
  };

  const handleDuplicateProfile = (profileId: string) => {
    const target = profiles.find((p) => p.id === profileId);
    if (!target) return;

    const duplicated: ProductivityProfile = {
      ...JSON.parse(JSON.stringify(target)),
      id: `custom-${Date.now()}`,
      name: `${target.name} (Copy)`,
      isCustom: true,
    };

    const next = [...profiles, duplicated];
    saveProfilesToStorage(next);
    handleSelectProfile(duplicated.id, next);
    showToast(`Duplicated: ${duplicated.name}`);
  };

  const handleCreateCustomProfile = () => {
    const newProfile: ProductivityProfile = {
      id: `custom-${Date.now()}`,
      name: 'Custom Workflow',
      category: 'custom',
      description: 'Personalized macropad layers and dial actions.',
      tuning: { actuation: 1.20, rt_sens: 0.20, rt_enabled: true },
      encoder: {
        name: 'Custom Encoder Dial',
        cw: { label: 'Action CW', actionType: 'key', code: 215, description: 'Right Arrow' },
        ccw: { label: 'Action CCW', actionType: 'key', code: 216, description: 'Left Arrow' },
        click: { label: 'Action Click', actionType: 'key', code: 176, description: 'Enter' },
      },
      layers: Array.from({ length: 3 }, () =>
        Array.from({ length: 16 }, (_, idx) => ({
          idx,
          code: 97 + (idx % 26),
          label: `K${idx}`,
          description: `Key #${idx}`,
        }))
      ),
      isCustom: true,
    };

    const next = [...profiles, newProfile];
    saveProfilesToStorage(next);
    handleSelectProfile(newProfile.id, next);
    showToast('Created new Custom Profile');
  };

  const handleUpdateEncoderConfig = (newEncoder: EncoderConfig) => {
    setDeviceConfig((prev) => ({ ...prev, encoder: newEncoder }));

    const updated = profiles.map((p) => {
      if (p.id === activeProfileId) {
        return { ...p, encoder: newEncoder };
      }
      return p;
    });
    saveProfilesToStorage(updated);
    addLog('INFO', `Rotary encoder updated: [${newEncoder.name}]`);
    showToast(`Rotary Dial: ${newEncoder.name}`);
  };

  const handleSaveOledTheme = (newTheme: OledThemeConfig) => {
    const updated = profiles.map((p) => {
      if (p.id === activeProfileId) {
        return { ...p, oledTheme: newTheme };
      }
      return p;
    });
    saveProfilesToStorage(updated);
    setOledThemeModalOpen(false);
    addLog('INFO', `Customized OLED display theme for [${activeProfile.name}]`);
    showToast(`OLED theme saved to "${activeProfile.name}"`);
  };

  const handleTriggerEncoderAction = (action: EncoderAction, direction: 'cw' | 'ccw' | 'click') => {
    if (audioFeedbackEnabled) {
      audioService.playKeyClick('down');
    }
    addLog('TX', `ENCODER [${direction.toUpperCase()}]: ${action.label}`);
    showToast(`Encoder: ${action.label}`);

    if (action.code) {
      sendSerialCommand(`SIM 0 1.50`);
      setTimeout(() => sendSerialCommand(`SIM 0 0.00`), 60);
    }
  };

  const handleSaveRemapKey = (keyIdx: number, updatedKey: LayerKey, targetLayerIdx?: number) => {
    const layerToSave = targetLayerIdx !== undefined ? targetLayerIdx : activeLayerIdx;

    setDeviceConfig((prev) => {
      const nextLayers = prev.layers.map((lArr, lIdx) => {
        if (lIdx !== layerToSave) return lArr;
        const newKeys = [...lArr];
        newKeys[keyIdx] = updatedKey;
        return newKeys;
      });
      return { ...prev, layers: nextLayers };
    });

    if (dspEngineRef.current) {
      dspEngineRef.current.updateKey(layerToSave, keyIdx, updatedKey);
      setKeysStatus(dspEngineRef.current.getKeysStatus());
    }

    const updatedProfiles = profiles.map((p) => {
      if (p.id === activeProfileId) {
        const newLayers = p.layers.map((lArr, lIdx) => {
          if (lIdx !== layerToSave) return lArr;
          const newKeys = [...lArr];
          newKeys[keyIdx] = updatedKey;
          return newKeys;
        });
        return { ...p, layers: newLayers };
      }
      return p;
    });
    saveProfilesToStorage(updatedProfiles);

    sendSerialCommand(`SET_KEY ${layerToSave} ${keyIdx} ${updatedKey.code} ${updatedKey.label}`);
    addLog('INFO', `Remapped Key #${keyIdx} on L${layerToSave} -> [${updatedKey.label}]`);
    showToast(`Remapped Key #${keyIdx} (L${layerToSave}): ${updatedKey.label}`);
  };

  const handleLayerChange = (layer: number) => {
    if (layer < 0 || layer > 2) return;
    setActiveLayerIdx(layer);
    setDeviceConfig((prev) => ({ ...prev, active_layer: layer }));
    sendSerialCommand(`SET_LAYER ${layer}`);
    showToast(`Editing layer ${layer}`);
  };

  const handleConnectToggle = () => {
    window.location.assign(new URL('configurator/index.html', window.location.href).href);
  };

  const handleToggleVirtualMode = () => {
    const next = connectionMode === 'virtual' ? 'disconnected' : 'virtual';
    setConnectionMode(next);
    addLog('INFO', `Switched mode to ${next}`);
    showToast(`Mode: ${next}`);
  };

  const handleActuationChange = (val: number) => {
    const clamped = clampActuationMm(val);
    setDeviceConfig((prev) => ({ ...prev, actuation: clamped }));
    sendSerialCommand(`SET_ACTUATION ${clamped.toFixed(2)}`);

    const updated = profiles.map((p) => {
      if (p.id === activeProfileId) {
        return { ...p, tuning: { ...p.tuning, actuation: clamped } };
      }
      return p;
    });
    saveProfilesToStorage(updated);
  };

  const handleRtSensChange = (val: number) => {
    const clamped = clampRtSensMm(val);
    setDeviceConfig((prev) => ({ ...prev, rt_sens: clamped }));
    sendSerialCommand(`SET_RT_SENS ${clamped.toFixed(2)}`);

    const updated = profiles.map((p) => {
      if (p.id === activeProfileId) {
        return { ...p, tuning: { ...p.tuning, rt_sens: clamped } };
      }
      return p;
    });
    saveProfilesToStorage(updated);
  };

  const handleRtToggle = (enabled: boolean) => {
    setDeviceConfig((prev) => ({ ...prev, rt_enabled: enabled }));
    sendSerialCommand(`SET_RT_ENABLE ${enabled ? 1 : 0}`);

    const updated = profiles.map((p) => {
      if (p.id === activeProfileId) {
        return { ...p, tuning: { ...p.tuning, rt_enabled: enabled } };
      }
      return p;
    });
    saveProfilesToStorage(updated);
  };

  const handleSimTravelChange = (keyIdx: number, travelMm: number) => {
    const clamped = Math.max(0, Math.min(4.0, travelMm));
    setCurrentSimTravel(clamped);

    if (dspEngineRef.current) {
      // A press is counted once, from the engine's press edge (handleIncomingLine)
      dspEngineRef.current.injectTravel(keyIdx, clamped);
      setKeysStatus(dspEngineRef.current.getKeysStatus());
      syncDisplayState();
    }
  };

  const handleSimTravelChangeRef = useRef(handleSimTravelChange);
  handleSimTravelChangeRef.current = handleSimTravelChange;
  const heldSimKeysRef = useRef<Set<number>>(new Set());
  const modalOpenRef = useRef(false);
  modalOpenRef.current = remapModalOpen || hardwareInfoOpen || oledThemeModalOpen || flashModalOpen;

  const handleToggleHid = () => {
    const next = !hidEnabled;
    setHidEnabled(next);
    sendSerialCommand(`SET_HID ${next ? 1 : 0}`);
    showToast(next ? 'Simulated keyboard output enabled' : 'Simulated keyboard output disabled');
  };

  const handleToggleAudioFeedback = () => {
    const next = !audioFeedbackEnabled;
    setAudioFeedbackEnabled(next);
    audioService.setEnabled(next);
    showToast(next ? 'Audio click feedback enabled' : 'Audio click feedback muted');
  };

  const handleSaveFlash = () => {
    sendSerialCommand('SAVE');
    setCommissioning((prev) => ({ ...prev, saved: true }));
    showToast('Simulated save. Use Connect USB to save settings on your pad.');
  };

  const handleFactoryReset = () => {
    if (window.confirm('Reset all profiles, actuation points, and keymaps to factory defaults?')) {
      sendSerialCommand('RESET');
      setProfiles(PRODUCTIVITY_PROFILES);
      saveProfilesToStorage(PRODUCTIVITY_PROFILES);
      handleSelectProfile(PRODUCTIVITY_PROFILES[0].id, PRODUCTIVITY_PROFILES);
      showToast('Factory reset complete');
    }
  };

  const handleCalibrate = () => {
    sendSerialCommand('CALIBRATE');
    setCommissioning((prev) => ({ ...prev, calibrated: true }));
    showToast('Simulated calibration. Use Connect USB to calibrate your pad.');
  };

  const handleOledScan = () => {
    sendSerialCommand('OLED_SCAN');
    setCommissioning((prev) => ({ ...prev, oledChecked: true }));
    showToast('OLED scan requested');
  };

  const handleScreensaver = () => {
    setScreensaverActive(true);
    sendSerialCommand('SCREENSAVER');
  };

  const handleBootsel = () => {
    setFlashModalOpen(true);
  };

  // Keyboard shortcut listener for testing
  useEffect(() => {
    const keyMapToIdx: Record<string, number> = {
      Escape: 0,
      Digit1: 1,
      Digit2: 2,
      Digit3: 3,
      Tab: 4,
      KeyQ: 5,
      KeyW: 6,
      KeyE: 7,
      ShiftLeft: 8,
      KeyA: 9,
      KeyS: 10,
      KeyD: 11,
      ControlLeft: 12,
      KeyR: 13,
      Space: 14,
      KeyF: 15,
      Numpad7: 1,
      Numpad8: 2,
      Numpad9: 3,
      Numpad4: 5,
      Numpad5: 6,
      Numpad6: 7,
      Numpad1: 9,
      Numpad2: 10,
      Numpad3: 11,
      Numpad0: 14,
      NumpadEnter: 15,
    };

    // Keys belong to the page, not the simulator, while a dialog is open or a control has focus:
    // Tab, Space and Escape on a Remap dialog button used to select another sim key and reset the form.
    const ownedByPage = (e: KeyboardEvent) => {
      if (modalOpenRef.current) return true;
      const t = e.target;
      if (!(t instanceof Element)) return false;
      return !!t.closest(
        'input, textarea, select, button, a[href], [contenteditable=""], [contenteditable="true"], [role="dialog"]'
      );
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || ownedByPage(e)) return; // auto-repeat is one held press, not many
      const idx = keyMapToIdx[e.code];
      if (idx !== undefined) {
        heldSimKeysRef.current.add(idx);
        setSelectedSimKey(idx);
        handleSimTravelChangeRef.current(idx, 2.5);
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      const idx = keyMapToIdx[e.code];
      // A key pressed here is always released, even if focus moved to a control meanwhile
      if (idx !== undefined && heldSimKeysRef.current.delete(idx)) {
        handleSimTravelChangeRef.current(idx, 0.0);
      }
    };

    // Alt-Tab or a click elsewhere never delivers keyup; release what is held instead of leaving it down
    const handleBlur = () => {
      for (const idx of heldSimKeysRef.current) handleSimTravelChangeRef.current(idx, 0.0);
      heldSimKeysRef.current.clear();
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', handleBlur);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', handleBlur);
    };
  }, []);

  const activeKeyObj = keysStatus[selectedSimKey] || {
    idx: selectedSimKey,
    pressed: false,
    travel: 0,
    label: '',
  };

  const currentWorkspaceKeys = deviceConfig.layers[activeLayerIdx] || deviceConfig.layers[0] || [];
  const currentLayerKeyDef = currentWorkspaceKeys[selectedSimKey] || {
    idx: selectedSimKey,
    code: 0,
    label: 'KEY',
  };
  const activeProfile = profiles.find((p) => p.id === activeProfileId) || profiles[0];

  return (
    <div className="min-h-screen bg-[#f7f4ee] text-[#1b2930] flex flex-col p-3 sm:p-5 gap-3.5 max-w-7xl mx-auto selection:bg-[#c86443]/20 selection:text-[#c86443]">
      {/* Toast Notification */}
      {toastMessage && (
        <div className="fixed top-4 right-4 z-50 bg-[#ffffff] border border-[#ded7ca] text-[#1b2930] px-4 py-2.5 rounded-xl shadow-lg text-xs font-mono flex items-center gap-2 animate-in fade-in slide-in-from-top-2">
          <span className="w-2 h-2 rounded-full bg-[#c86443]" />
          <span className="font-medium">{toastMessage}</span>
        </div>
      )}

      {/* Unified Streamlined Header (Clean 3-Column Studio Bar) */}
      <Header
        connectionMode={connectionMode}
        profiles={profiles}
        activeProfileId={activeProfileId}
        onSelectProfile={handleSelectProfile}
        onExportProfiles={handleExportProfiles}
        onImportProfiles={handleImportProfiles}
        onCreateCustomProfile={handleCreateCustomProfile}
        onDuplicateProfile={handleDuplicateProfile}
        onConnectToggle={handleConnectToggle}
        onToggleVirtualMode={handleToggleVirtualMode}
        onOpenFlashFirmware={() => setFlashModalOpen(true)}
      />

      {/* Main Studio Grid: 2D Hardware Chassis & Controller Deck */}
      <p className="text-xs text-[#5a6a72] px-2">
        Studio previews and profiles stay on this computer. Use <strong>Connect USB</strong> to configure, calibrate, and save settings on your pad.
      </p>
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* Left Column (7 cols): The 2D Hardware Macropad Chassis */}
        <div className="lg:col-span-7 flex flex-col gap-3">
          {/* Physical Pad Hardware Enclosure */}
          <div className="bg-[#ebe5d9] border-2 border-[#d3c9b8] rounded-3xl p-3.5 sm:p-5 shadow-sm flex flex-col gap-3.5 relative">
            {/* Chassis Header Bar */}
            <div className="flex items-center justify-between text-[11px] font-mono text-[#5a6a72] border-b border-[#ded7ca] pb-2">
              <div className="flex items-center gap-2">
                <span className="w-2 h-2 rounded-full bg-[#5b8e85]" />
                <span className="font-bold tracking-wider text-[#1b2930]">DRIFTPAD · RP2040</span>
              </div>
              <span className="text-[#71828a] font-semibold text-[10px]">16-KEY HALL EFFECT CHASSIS</span>
            </div>

            {/* Top Deck: OLED Screen on Left, Rotary Dial on Right */}
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-stretch">
              <div className="sm:col-span-7">
                <OledCanvas
                  actuation={deviceConfig.actuation}
                  rtSens={deviceConfig.rt_sens}
                  rtEnabled={deviceConfig.rt_enabled}
                  keys={keysStatus}
                  lastActiveKey={selectedSimKey}
                  profileName={activeProfile.name}
                  knobName={deviceConfig.encoder?.name || 'Dial'}
                  theme={activeProfile.oledTheme || DEFAULT_OLED_THEME}
                  isSleeping={isSleeping}
                  screensaverActive={screensaverActive}
                  forcedAnim={forcedAnim}
                  onSendSerialCommand={sendSerialCommand}
                  onOpenThemeModal={() => setOledThemeModalOpen(true)}
                />
              </div>

              {deviceConfig.encoder && (
                <div className="sm:col-span-5">
                  <RotaryEncoderDial
                    variant="dialOnly"
                    config={deviceConfig.encoder}
                    onUpdateConfig={handleUpdateEncoderConfig}
                    onTriggerAction={handleTriggerEncoderAction}
                  />
                </div>
              )}
            </div>

            {/* Subtle Hardware Hairline Divider */}
            <div className="border-t border-[#d5ccc0]" />

            {/* Bottom Deck: 4x4 Tactile Key Matrix with Multi-Layer Navigation */}
            <div className="bg-[#ffffff] border border-[#d5ccc0] rounded-2xl p-3.5 sm:p-4 shadow-xs">
              <div className="flex items-center justify-between gap-3 mb-3">
                <div>
                  <p className="text-xs font-bold uppercase tracking-wider text-[#57676e]">Active key layer</p>
                  <p className="text-[11px] text-[#84949b]">Remaps and simulations target the selected layer.</p>
                </div>
                <div className="flex gap-1 rounded-xl bg-[#f6f3ec] p-1 border border-[#ded7ca]">
                  {[0, 1, 2].map((layer) => (
                    <button
                      key={layer}
                      type="button"
                      onClick={() => handleLayerChange(layer)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                        deviceConfig.active_layer === layer
                          ? 'bg-[#153641] text-white shadow-xs'
                          : 'text-[#57676e] hover:text-[#1b2930]'
                      }`}
                    >
                      L{layer}
                    </button>
                  ))}
                </div>
              </div>
              <KeyMatrix
                keys={currentWorkspaceKeys}
                allLayers={deviceConfig.layers}
                activeLayerIdx={activeLayerIdx}
                onSelectLayerIdx={handleSelectLayer}
                keysStatus={keysStatus}
                selectedSimKey={selectedSimKey}
                workspaceName={activeProfile.name}
                pressCounts={heatmapCounts[activeProfileId] || {}}
                onOpenRemap={(idx, lIdx) => {
                  setRemapKeyIdx(idx);
                  setRemapLayerIdx(lIdx !== undefined ? lIdx : activeLayerIdx);
                  setRemapModalOpen(true);
                }}
                onSelectSimKey={(idx) => {
                  setSelectedSimKey(idx);
                  setCurrentSimTravel(keysStatus[idx]?.travel || 0.0);
                }}
                onResetHeatmap={handleResetHeatmap}
              />
            </div>
          </div>
        </div>

        {/* Right Column (5 cols): Inspection Drawer & DSP Tuning Deck */}
        <div className="lg:col-span-5 flex flex-col gap-3.5">
          {/* Selected Key Quick Inspector Drawer */}
          <SelectedKeyInspector
            keyIdx={selectedSimKey}
            layerKey={currentLayerKeyDef}
            status={activeKeyObj}
            workspaceName={activeProfile.name}
            onOpenRemap={(idx: number) => {
              setRemapKeyIdx(idx);
              setRemapLayerIdx(activeLayerIdx);
              setRemapModalOpen(true);
            }}
            onSimulatePress={(idx: number) => {
              handleSimTravelChange(idx, 2.5);
              setTimeout(() => handleSimTravelChange(idx, 0.0), 120);
            }}
          />

          {/* Controller Deck with Clean Tabs */}
          <div className="bg-[#ffffff] border border-[#ded7ca] rounded-2xl p-4 sm:p-5 flex flex-col gap-3 shadow-sm">
            {/* Deck Navigation Tabs */}
            <div className="flex bg-[#f6f3ec] p-1 rounded-xl gap-1 border border-[#ded7ca]">
              <button
                onClick={() => setDeckTab('tuning')}
                className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-semibold transition-colors flex items-center justify-center gap-1.5 ${
                  deckTab === 'tuning'
                    ? 'bg-[#ffffff] text-[#153641] shadow-xs border border-[#ded7ca]'
                    : 'text-[#5a6a72] hover:text-[#1b2930]'
                }`}
              >
                <Sliders className="w-3.5 h-3.5 text-[#c86443]" />
                <span className="hidden sm:inline">Trigger &amp; DSP</span>
                <span className="sm:hidden">DSP</span>
              </button>
              <button
                onClick={() => setDeckTab('encoder')}
                className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-semibold transition-colors flex items-center justify-center gap-1.5 ${
                  deckTab === 'encoder'
                    ? 'bg-[#ffffff] text-[#153641] shadow-xs border border-[#ded7ca]'
                    : 'text-[#5a6a72] hover:text-[#1b2930]'
                }`}
              >
                <Disc3 className="w-3.5 h-3.5 text-[#5b8e85]" />
                <span className="hidden sm:inline">Dial Actions</span>
                <span className="sm:hidden">Dial</span>
              </button>
              <button
                onClick={() => setDeckTab('tools')}
                className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-semibold transition-colors flex items-center justify-center gap-1.5 ${
                  deckTab === 'tools'
                    ? 'bg-[#ffffff] text-[#153641] shadow-xs border border-[#ded7ca]'
                    : 'text-[#5a6a72] hover:text-[#1b2930]'
                }`}
              >
                <Wrench className="w-3.5 h-3.5 text-[#c86443]" />
                <span>Tools</span>
              </button>
              <button
                onClick={() => setDeckTab('console')}
                className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-semibold transition-colors flex items-center justify-center gap-1.5 ${
                  deckTab === 'console'
                    ? 'bg-[#ffffff] text-[#153641] shadow-xs border border-[#ded7ca]'
                    : 'text-[#5a6a72] hover:text-[#1b2930]'
                }`}
              >
                <Terminal className="w-3.5 h-3.5 text-[#153641]" />
                <span>Console</span>
              </button>
            </div>

            {/* Deck Tab Content */}
            {deckTab === 'tuning' && (
              <RapidTriggerTuning
                actuation={deviceConfig.actuation}
                rtSens={deviceConfig.rt_sens}
                rtEnabled={deviceConfig.rt_enabled}
                selectedSimKey={selectedSimKey}
                currentSimTravel={currentSimTravel}
                isSimPressed={activeKeyObj.pressed}
                customKeyActuation={currentLayerKeyDef?.customActuation}
                onActuationChange={handleActuationChange}
                onRtSensChange={handleRtSensChange}
                onRtToggle={handleRtToggle}
                onSimTravelChange={handleSimTravelChange}
                onSelectSimKey={(idx) => {
                  setSelectedSimKey(idx);
                  setCurrentSimTravel(keysStatus[idx]?.travel || 0.0);
                }}
              />
            )}

            {deckTab === 'encoder' && deviceConfig.encoder && (
              <RotaryEncoderDial
                variant="actionsOnly"
                config={deviceConfig.encoder}
                onUpdateConfig={handleUpdateEncoderConfig}
                onTriggerAction={handleTriggerEncoderAction}
              />
            )}

            {deckTab === 'tools' && (
              <div className="flex flex-col gap-3 text-xs">
                <div className="p-3 bg-[#eef6f3] rounded-xl border border-[#b8d8cf]">
                  <div className="flex items-center justify-between gap-2 mb-2">
                    <div>
                      <span className="font-bold text-[#153641]">Simulator checks</span>
                      <p className="text-[10px] text-[#5a6a72] mt-0.5">
                        These checks only exercise the Digital Twin. Use Connect USB for your pad.
                      </p>
                    </div>
                    <span className="font-mono text-[10px] text-[#5b8e85]">
                      {Object.values(commissioning).filter(Boolean).length}/{Object.keys(commissioning).length}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5 text-[10px]">
                    {[
                      ['calibrated', 'Calibrate sensors'],
                      ['oledChecked', 'Scan OLED'],
                      ['saved', 'Save to flash'],
                    ].map(([key, label]) => (
                      <div
                        key={key}
                        className={`rounded-lg px-2 py-1.5 border ${
                          commissioning[key as keyof typeof commissioning]
                            ? 'bg-white border-[#8fc2b5] text-[#15803d]'
                            : 'bg-[#ffffff]/60 border-[#cfe4de] text-[#5a6a72]'
                        }`}
                      >
                        {commissioning[key as keyof typeof commissioning] ? '✓' : '○'} {label}
                      </div>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={handleOledScan}
                    className="mt-2 w-full rounded-lg border border-[#b8d8cf] bg-white px-2 py-1.5 text-[10px] font-semibold text-[#153641] hover:bg-[#f5fbf9]"
                  >
                    Run OLED scan
                  </button>
                </div>
                <div className="p-3 bg-[#f6f3ec] rounded-xl border border-[#ded7ca] flex items-center justify-between">
                  <div className="flex flex-col">
                    <span className="font-bold text-[#1b2930] flex items-center gap-1.5">
                      <Shield className="w-3.5 h-3.5 text-[#153641]" /> Simulated Keyboard Output
                    </span>
                    <span className="text-[11px] text-[#5a6a72]">
                      Preview output state in the Digital Twin
                    </span>
                  </div>
                  <button
                    onClick={handleToggleHid}
                    className={`px-3 py-1 rounded-lg text-xs font-bold font-mono transition-colors border ${
                      hidEnabled
                        ? 'bg-[#15803d]/15 text-[#15803d] border-[#15803d]/30'
                        : 'bg-[#ffffff] text-[#5a6a72] border-[#ded7ca]'
                    }`}
                  >
                    {hidEnabled ? 'ENABLED' : 'DISABLED'}
                  </button>
                </div>

                <div className="p-3 bg-[#f6f3ec] rounded-xl border border-[#ded7ca] flex items-center justify-between">
                  <div className="flex flex-col">
                    <span className="font-bold text-[#1b2930] flex items-center gap-1.5">
                      {audioFeedbackEnabled ? <Volume2 className="w-3.5 h-3.5 text-[#c86443]" /> : <VolumeX className="w-3.5 h-3.5 text-[#5a6a72]" />} Key Click Audio Feedback
                    </span>
                    <span className="text-[11px] text-[#5a6a72]">
                      Synthesize mechanical switch clicks in simulator
                    </span>
                  </div>
                  <button
                    onClick={handleToggleAudioFeedback}
                    className={`px-3 py-1 rounded-lg text-xs font-bold font-mono transition-colors border ${
                      audioFeedbackEnabled
                        ? 'bg-[#c86443]/15 text-[#c86443] border-[#c86443]/30'
                        : 'bg-[#ffffff] text-[#5a6a72] border-[#ded7ca]'
                    }`}
                  >
                    {audioFeedbackEnabled ? 'ACTIVE' : 'MUTED'}
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <button
                    onClick={handleCalibrate}
                    className="p-3 bg-[#faf7f2] hover:bg-[#ede7da] rounded-xl border border-[#ded7ca] text-left transition-colors flex flex-col gap-1 shadow-xs"
                  >
                    <div className="flex items-center gap-1.5 font-bold text-[#1b2930]">
                      <Check className="w-3.5 h-3.5 text-[#15803d]" /> Simulate Calibration
                    </div>
                    <span className="text-[10px] text-[#5a6a72] leading-tight">
                      Re-zero Hall rest baselines
                    </span>
                  </button>

                  <button
                    onClick={handleScreensaver}
                    className="p-3 bg-[#faf7f2] hover:bg-[#ede7da] rounded-xl border border-[#ded7ca] text-left transition-colors flex flex-col gap-1 shadow-xs"
                  >
                    <div className="flex items-center gap-1.5 font-bold text-[#1b2930]">
                      <Sparkles className="w-3.5 h-3.5 text-[#c86443]" /> Screensaver Test
                    </div>
                    <span className="text-[10px] text-[#5a6a72] leading-tight">
                      Trigger OLED animations
                    </span>
                  </button>

                  <button
                    onClick={handleBootsel}
                    className="p-3 bg-[#faf7f2] hover:bg-[#ede7da] rounded-xl border border-[#ded7ca] text-left transition-colors flex flex-col gap-1 shadow-xs"
                  >
                    <div className="flex items-center gap-1.5 font-bold text-[#1b2930]">
                      <DownloadCloud className="w-3.5 h-3.5 text-[#5a6a72]" /> Firmware Setup
                    </div>
                    <span className="text-[10px] text-[#5a6a72] leading-tight">
                      Install the bundled Pico firmware
                    </span>
                  </button>

                  <button
                    onClick={() => setHardwareInfoOpen(true)}
                    className="p-3 bg-[#faf7f2] hover:bg-[#ede7da] rounded-xl border border-[#ded7ca] text-left transition-colors flex flex-col gap-1 shadow-xs"
                  >
                    <div className="flex items-center gap-1.5 font-bold text-[#1b2930]">
                      <Info className="w-3.5 h-3.5 text-[#153641]" /> Hardware Specs
                    </div>
                    <span className="text-[10px] text-[#5a6a72] leading-tight">
                      Pinout &amp; MCU details
                    </span>
                  </button>

                  <button
                    onClick={handleSaveFlash}
                    className="p-3 bg-[#faf7f2] hover:bg-[#ede7da] rounded-xl border border-[#ded7ca] text-left transition-colors flex flex-col gap-1 shadow-xs"
                    title="Simulate saving settings; use Connect USB for your physical pad"
                  >
                    <div className="flex items-center gap-1.5 font-bold text-[#1b2930]">
                      <Save className="w-3.5 h-3.5 text-[#5b8e85]" /> Simulate Save
                    </div>
                    <span className="text-[10px] text-[#5a6a72] leading-tight">
                      Preview a save in the Digital Twin
                    </span>
                  </button>
                </div>

                <div className="pt-1 border-t border-[#f0ebdF]">
                  <button
                    onClick={handleFactoryReset}
                    className="w-full p-2.5 bg-red-50 hover:bg-red-100/80 text-red-700 rounded-xl border border-red-200 text-xs font-semibold flex items-center justify-center gap-2 transition-colors"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Factory Reset All Profiles &amp; Baselines</span>
                  </button>
                </div>
              </div>
            )}

            {deckTab === 'console' && (
              <SerialConsole
                logs={logs}
                onSendCommand={sendSerialCommand}
                onClearLogs={() => setLogs([])}
              />
            )}
          </div>
        </div>
      </div>

      {/* Key Remap Modal */}
      {currentLayerKeyDef && (
        <RemapModal
          isOpen={remapModalOpen}
          keyIdx={remapKeyIdx}
          currentKey={currentLayerKeyDef}
          workspaceName={activeProfile.name}
          onClose={() => setRemapModalOpen(false)}
          onSave={(idx, updated) => handleSaveRemapKey(idx, updated, remapLayerIdx)}
        />
      )}

      {/* Hardware Specs Modal */}
      <HardwareInfoModal
        isOpen={hardwareInfoOpen}
        onClose={() => setHardwareInfoOpen(false)}
      />

      {/* OLED Visual Theme Customizer Modal */}
      <OledThemeModal
        isOpen={oledThemeModalOpen}
        profileName={activeProfile.name}
        currentTheme={activeProfile.oledTheme || DEFAULT_OLED_THEME}
        onClose={() => setOledThemeModalOpen(false)}
        onSaveTheme={handleSaveOledTheme}
      />

      {/* Firmware setup and real bundled UF2 download */}
      <FlashFirmwareModal
        isOpen={flashModalOpen}
        onClose={() => setFlashModalOpen(false)}
      />
    </div>
  );
};
export default App;
