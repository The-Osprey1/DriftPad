import assert from 'node:assert/strict';
import test from 'node:test';
import { DriftPadDspEngine } from './dspEngine';
import { INITIAL_DEVICE_CONFIG } from '../types/driftpad';

const installStorage = () => {
  const values = new Map<string, string>();
  (globalThis as typeof globalThis & { localStorage: Storage }).localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
  };
};

test('matches protocol responses for core settings', () => {
  installStorage();
  const engine = new DriftPadDspEngine();

  assert.deepEqual(JSON.parse(engine.processCommand('PING')), { type: 'pong' });
  assert.equal(JSON.parse(engine.processCommand('SET_LAYER 2')).status, 'ok');
  assert.equal(engine.getConfig().active_layer, 2);
  assert.equal(JSON.parse(engine.processCommand('SET_ACTUATION 9')).status, 'error');
  // Below the firmware's 0.25 mm minimum: the pad refuses it, so the Digital Twin must too
  assert.equal(JSON.parse(engine.processCommand('SET_ACTUATION 0.10')).status, 'error');
  assert.equal(JSON.parse(engine.processCommand('SET_ACTUATION 0.25')).status, 'ok');
  assert.equal(JSON.parse(engine.processCommand('SET_RT_SENS 0.25')).status, 'ok');
  assert.equal(JSON.parse(engine.processCommand('SET_HID 0')).hid_output, false);
  engine.dispose();
});

test('applies per-key actuation and emits simulated events', () => {
  installStorage();
  const events: string[] = [];
  const engine = new DriftPadDspEngine((line) => events.push(line));
  const config = structuredClone(INITIAL_DEVICE_CONFIG);
  config.layers[0][0].customActuation = 3.5;
  engine.setConfig(config);

  assert.equal(engine.injectTravel(0, 2.5).pressed, false);
  assert.equal(engine.injectTravel(0, 3.5).pressed, true);
  assert.equal(engine.injectTravel(0, 0).pressed, false);
  assert.equal(events.some((line) => line.includes('"pressed":true')), true);
  engine.dispose();
});

test('streaming emits status telemetry and stops cleanly', async () => {
  installStorage();
  const events: string[] = [];
  const engine = new DriftPadDspEngine((line) => events.push(line));

  assert.equal(JSON.parse(engine.processCommand('STREAM 1')).streaming, true);
  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.equal(events.some((line) => line.includes('"type":"status"')), true);
  assert.equal(JSON.parse(engine.processCommand('STREAM 0')).streaming, false);
  engine.dispose();
});

test('a key pressed before Rapid Trigger was switched on needs rt_sens of travel to press again', () => {
  installStorage();
  const engine = new DriftPadDspEngine();
  const config = structuredClone(INITIAL_DEVICE_CONFIG);
  config.rt_enabled = false;
  config.actuation = 1.0;
  config.rt_sens = 0.3;
  engine.setConfig(config);

  assert.equal(engine.injectTravel(0, 2.0).pressed, true); // pressed in fixed-actuation mode
  engine.processCommand('SET_RT_ENABLE 1');
  assert.equal(engine.injectTravel(0, 2.2).pressed, true); // deeper: the Rapid Trigger peak
  assert.equal(engine.injectTravel(0, 1.8).pressed, false); // 0.4 mm back up: released
  // Below the valley + rt_sens: this used to re-press at once
  assert.equal(engine.injectTravel(0, 1.9).pressed, false);
  assert.equal(engine.injectTravel(0, 2.15).pressed, true);
  engine.dispose();
});

test('only a press or release is marked as an edge; the SIM reply repeats the state without it', () => {
  installStorage();
  const events: Array<{ type?: string; pressed?: boolean; edge?: boolean }> = [];
  const engine = new DriftPadDspEngine((line) => events.push(JSON.parse(line)));
  engine.processCommand('SIM 3 3.0');
  engine.processCommand('SIM 3 3.2'); // held deeper: no new press
  const presses = events.filter((e) => e.type === 'sim_event' && e.pressed && e.edge);
  assert.equal(presses.length, 1);
  assert.equal(events.filter((e) => e.type === 'sim_event' && !e.edge).length, 2);
  engine.dispose();
});

test('SET_RT_ENABLE takes 0 or 1, like the firmware', () => {
  installStorage();
  const engine = new DriftPadDspEngine();
  const before = engine.getConfig().rt_enabled;
  assert.equal(JSON.parse(engine.processCommand('SET_RT_ENABLE abc')).status, 'error');
  assert.equal(JSON.parse(engine.processCommand('SET_RT_ENABLE 2')).status, 'error');
  assert.equal(engine.getConfig().rt_enabled, before);
  assert.equal(JSON.parse(engine.processCommand('SET_RT_ENABLE 0')).status, 'ok');
  assert.equal(engine.getConfig().rt_enabled, false);
  engine.dispose();
});
