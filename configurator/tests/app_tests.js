/*
 * app_tests.js - the configurator page itself (index.html + app.js) in simulated-device mode.
 *
 * tests/test_configurator_js.py injects this file (after harness.js) into a copy of index.html
 * opened with ?simulate=1, so the page, its DOM and app.js are exactly what ships. The fake device
 * is reached through window.DriftPadApp.simulation once the page has connected.
 */
(function (g) {
    "use strict";
    const $ = id => document.getElementById(id);
    const app = () => g.DriftPadApp;
    const sim = () => app().simulation;
    const verbs = () => sim().device.verbs();
    const countVerb = v => verbs().filter(x => x === v).length;
    const text = id => $(id).textContent;

    async function connected() {
        if (!app().session.isConnected) {
            if (sim()) sim().port.replug();
            $("connectBtn").click();
            assert(await waitUntil(() => app().session.isConnected && app().session.confirmed), `connect: ${app().session.statusText}`);
        }
        await sleep(30);
    }

    async function disconnected() {
        if (app().session.transport) await app().session.disconnect();
        await sleep(30);
    }

    function key(el, k, opts = {}) {
        el.dispatchEvent(new KeyboardEvent("keydown", Object.assign({ key: k, bubbles: true, cancelable: true }, opts)));
    }

    function setSlider(id, value) {
        const s = $(id);
        s.value = String(value);
        s.dispatchEvent(new Event("input", { bubbles: true }));
    }

    // ------------------------------------------------------------------ identity and status
    test("app: the status says 'connected' only after the device identified itself", async () => {
        assertEq(text("statusText"), "No device");
        assert($("dirtyBadge").hidden, "no device badge while disconnected");
        const states = [];
        app().session.on("conn", c => states.push([c.state, text("statusText")]));
        await connected();
        assertEq(states.map(s => s[0]).slice(0, 3), ["connecting", "identifying", "connected"]);
        assert(text("statusText").startsWith("Connected: DriftPad fw "), text("statusText"));
        assert(!$("simBanner").hidden, "simulated mode is labelled as such");
    });

    // ------------------------------------------------------------------ reviewed defect
    test("app: viewing a layer never sends SET_LAYER (defect index_layer_view_writes)", async () => {
        await connected();
        const before = countVerb("SET_LAYER");
        document.querySelector('#layerTabs [data-layer="1"]').click();
        await sleep(50);
        document.querySelector('#layerTabs [data-layer="2"]').click();
        await sleep(50);
        assertEq(countVerb("SET_LAYER"), before, "viewing is local");
        assertEq(sim().device.state.activeLayer, 0);
        $("makeActiveBtn").click();                         // the explicit action does send it
        assert(await waitUntil(() => sim().device.state.activeLayer === 2), "make active");
        assertEq(countVerb("SET_LAYER"), before + 1);
        document.querySelector('#layerTabs [data-layer="0"]').click();
        $("makeActiveBtn").click();
        await waitUntil(() => sim().device.state.activeLayer === 0);
    });

    // ------------------------------------------------------------------ keymap sync display
    test("app: a key edit is 'not written' until the device confirms it, then 'matches the pad'", async () => {
        await connected();
        app().setLayer(0);
        app().selectKey(5, false);
        app().assign(241);                                   // F14
        await sleep(10);
        assert(/not written/.test(text("syncSummary")), text("syncSummary"));
        assert(/not written to the pad/.test(document.querySelectorAll("#pad .cap")[5].getAttribute("aria-label")));
        assertEq(sim().device.state.layers[0][5].code, 52, "nothing sent yet");
        $("writeBtn").click();
        assert(await waitUntil(() => /Matches the pad/.test(text("syncSummary"))), text("syncSummary"));
        assertEq(sim().device.state.layers[0][5].code, 241);
        assert(await waitUntil(() => /Wrote 1 key/.test(text("liveStatus"))), text("liveStatus"));
    });

    test("app: the Ctrl/Shift/Alt/Win boxes make a combination that is named and written", async () => {
        await connected();
        app().setLayer(0);
        app().selectKey(6, false);
        const K = g.DriftPad.keycodes;
        const original = sim().device.state.layers[0][6];
        app().assign(99);                                    // c
        const box = mod => document.querySelector(`#modsField input[data-mod="${mod}"]`);
        box(1).click();                                      // Ctrl
        await sleep(10);
        assertEq(text("sendsName"), "Ctrl + " + K.keyName(99));
        assert(document.querySelectorAll("#pad .cap")[6].getAttribute("aria-label").includes("Ctrl + "), "the key cap names the combination");
        $("writeBtn").click();
        assert(await waitUntil(() => /Matches the pad/.test(text("syncSummary"))), text("syncSummary"));
        assertEq([sim().device.state.layers[0][6].code, sim().device.state.layers[0][6].mods], [99, 1]);
        box(1).click();                                      // untick: a plain key again
        await sleep(10);
        assertEq(text("sendsName"), K.keyName(99));
        assert(/not written/.test(text("syncSummary")), text("syncSummary"));
        app().assign(original.code);                         // leave the key as it was, for later tests
        $("writeBtn").click();
        assert(await waitUntil(() => /Matches the pad/.test(text("syncSummary"))), text("syncSummary"));
        assertEq([sim().device.state.layers[0][6].code, sim().device.state.layers[0][6].mods], [original.code, 0]);
    });

    test("app: the simulator keeps its draft in memory and never touches the stored draft", async () => {
        let stored = "unavailable";
        try { stored = g.localStorage.getItem(g.DriftPad.draft.STORAGE_KEY); } catch (e) { /* storage blocked */ }
        assertEq(stored, stored === "unavailable" ? "unavailable" : null, "no draft stored by the simulator");
        assertEq(app().draft.storage, null);
    });

    // ------------------------------------------------------------------ settings
    test("app: a rejected setting shows the pad's value with the reason, and is announced", async () => {
        await connected();
        app().setView("sensitivity", false);
        sim().device.faults.forceError.SET_ACTUATION = "busy";
        setSlider("actSlider", 2.0);
        assert(await waitUntil(() => /Not applied/.test(text("actDevice")), 2000), text("actDevice"));
        assert(/On the pad: 1\.20 mm/.test(text("actDevice")), text("actDevice"));
        assert(await waitUntil(() => /busy/.test(text("liveError"))), text("liveError"));
        delete sim().device.faults.forceError.SET_ACTUATION;
        setSlider("actSlider", 1.25);
        assert(await waitUntil(() => /On the pad: 1\.25 mm \(applied/.test(text("actDevice")), 2000), text("actDevice"));
        app().setView("keys", false);
    });

    test("app: saving says which local edits are not part of the save", async () => {
        await connected();
        app().setLayer(1);
        app().selectKey(3, false);
        app().assign(98);                                    // not written
        app().setView("device", false);
        $("saveBtn").click();
        assert(await waitUntil(() => /Saved to the pad's flash/.test(text("saveState"))), text("saveState"));
        assert(/slot [AB], save #\d+/.test(text("saveState")), text("saveState"));
        assert(/Not included: 1 key change not written/.test(text("saveState")), text("saveState"));
        app().setView("keys", false);
        app().draft.resetKey(1, 3);
    });

    test("app: standalone mode on an uncalibrated pad warns that output stays off at power-up", async () => {
        await connected();
        app().setView("device", false);
        const toggle = $("bootOutputToggle");
        if (toggle.checked) { toggle.click(); await sleep(50); }
        assert($("bootOutputNote").hidden, "no warning while standalone mode is off");
        toggle.click();
        assert(await waitUntil(() => !$("bootOutputNote").hidden), "warning shown");
        assert(/not calibrated/.test(text("bootOutputNote")), text("bootOutputNote"));
        toggle.click();
        await waitUntil(() => $("bootOutputNote").hidden);
        app().setView("keys", false);
    });

    test("app: saving then editing replaces the saved message; a failed save stays explicit", async () => {
        await connected();
        app().setView("device", false);
        await app().session.save();
        assert(await waitUntil(() => /Saved to the pad's flash/.test(text("saveState"))), text("saveState"));
        const nextLayer = (app().session.confirmed.active_layer + 1) % 3;
        await app().session.setSetting("active_layer", nextLayer);
        assert(await waitUntil(() => /Unsaved changes/.test(text("saveState"))), text("saveState"));
        assert(!$("saveState").classList.contains("ok"), "unsaved is not green");
        sim().device.faults.saveError = "flash_verify_failed";
        try {
            try { await app().session.save(); } catch (e) { /* expected rejection */ }
            assert(await waitUntil(() => /Not saved:/.test(text("saveState"))), text("saveState"));
            await app().session.refreshStatus();
            assert(await waitUntil(() => /Not saved:/.test(text("saveState"))), "failure survives status refresh");
        } finally { delete sim().device.faults.saveError; }
        await app().session.save();
        assert(await waitUntil(() => /Saved to the pad's flash/.test(text("saveState"))), text("saveState"));
        app().setView("keys", false);
    });

    test("app: blocked output and incomplete calibration explain the next action", async () => {
        await connected();
        app().setView("device", false);
        const s = app().session;
        const previousOutput = s.deviceStatus.output;
        const previousCal = s.cal;
        try {
            s.deviceStatus.output = { enabled: false, reason: "calibration_missing" };
            s.cal = { phase: "travel", active: true, done: [0], failed: [], missing: [1, 2] };
            s.emit("change");
            assert(await waitUntil(() => /Start calibration/.test(text("outputState"))), text("outputState"));
            assert(/Keys 1, 2: press fully and release/.test(text("calProgress")), text("calProgress"));
            const cells = $("calGrid").querySelectorAll("span");
            assert(/press fully and release/.test(cells[1].getAttribute("aria-label")), "missing key has a recovery action");
            s.deviceStatus.output = { enabled: false, reason: "user_disabled" };
            s.emit("change");
            assert(await waitUntil(() => /Turn keyboard output on/.test(text("outputState"))), text("outputState"));
        } finally {
            s.deviceStatus.output = previousOutput;
            s.cal = previousCal;
            s.emit("change");
        }
        app().setView("keys", false);
    });

    // ------------------------------------------------------------------ keyboard use
    test("app: the key grid moves with arrows, Home and End, with one tab stop", async () => {
        app().setView("keys", false);
        app().selectKey(5, true);
        const caps = [...document.querySelectorAll("#pad .cap")];
        const focused = () => caps.indexOf(document.activeElement);
        key(document.activeElement, "ArrowRight");
        await sleep(5);
        assertEq(focused(), 6);
        key(document.activeElement, "ArrowDown");
        await sleep(5);
        assertEq(focused(), 10);
        key(document.activeElement, "Home");
        await sleep(5);
        assertEq(focused(), 8);
        key(document.activeElement, "End");
        await sleep(5);
        assertEq(focused(), 11);
        key(document.activeElement, "ArrowRight");        // no wrap into the next row
        await sleep(5);
        assertEq(focused(), 11);
        key(document.activeElement, "End", { ctrlKey: true });
        await sleep(5);
        assertEq(focused(), 15);
        assertEq(caps.filter(c => c.tabIndex === 0).length, 1, "roving tabindex");
    });

    test("app: layer and category pickers are radio groups driven by the arrow keys", async () => {
        app().setView("keys", false);
        const layers = [...document.querySelectorAll("#layerTabs .layer-tab")];
        app().setLayer(0);
        await sleep(5);
        layers[0].focus();
        key(layers[0], "ArrowRight");
        await sleep(5);
        assertEq([app().ui.layer, document.activeElement], [1, layers[1]]);
        key(layers[1], "ArrowLeft");
        key(layers[0], "ArrowLeft");                      // wraps
        await sleep(5);
        assertEq(app().ui.layer, 2);
        assertEq(layers.filter(b => b.tabIndex === 0), [layers[2]]);
        const cats = [...document.querySelectorAll("#catTabs .cat-tab")];
        cats[0].focus();
        key(cats[0], "End");
        await sleep(5);
        assertEq(app().ui.category, cats[cats.length - 1].dataset.cat);
        key(document.activeElement, "Home");
        await sleep(5);
        assertEq(app().ui.category, "All");
        app().setLayer(0);
    });

    test("app: key capture assigns the next key pressed", async () => {
        app().setView("keys", false);
        app().setLayer(0);
        app().selectKey(2, false);
        $("captureBtn").click();
        assertEq($("captureBtn").getAttribute("aria-pressed"), "true");
        g.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyQ", key: "q", bubbles: true, cancelable: true }));
        await sleep(5);
        assertEq($("captureBtn").getAttribute("aria-pressed"), "false");
        assertEq(app().draft.get(0, 2).code, 113);
        assertEq(document.activeElement, $("captureBtn"), "focus returns to the capture button");
        app().draft.resetKey(0, 2);
    });

    test("app: the confirm dialog starts on Cancel; Escape cancels, sends nothing and restores focus", async () => {
        await connected();
        app().setView("device", false);
        const opener = $("resetBtn");
        opener.focus();
        const resets = countVerb("RESET");
        opener.click();
        const dlg = $("confirmDialog");
        assert(await waitUntil(() => dlg.open), "dialog opened");
        assertEq(document.activeElement, $("confirmCancel"), "safe default");
        // What the browser does on Escape for a modal <dialog>:
        dlg.dispatchEvent(new Event("cancel", { cancelable: true }));
        await sleep(20);
        assertEq(dlg.open, false);
        assertEq(document.activeElement, opener, "focus back on the opener");
        assertEq(countVerb("RESET"), resets, "nothing sent");
        app().setView("keys", false);
    });

    // ------------------------------------------------------------------ live state
    test("app: a pressed key is highlighted from telemetry and named in its label", async () => {
        await connected();
        app().setView("keys", false);
        assert(await waitUntil(() => app().session.telemetry.active), "telemetry subscribed on the Keys view");
        app().selectKey(3);
        sim().device.pressKey(3, 3.0);
        const cap = document.querySelectorAll("#pad .cap")[3];
        assert(await waitUntil(() => cap.classList.contains("pressed")), "highlighted");
        assert(/, pressed$/.test(cap.getAttribute("aria-label")), cap.getAttribute("aria-label"));
        assert(await waitUntil(() => /Simulated travel: 3.00 mm · Pressed/.test(text("keyTravelState"))), text("keyTravelState"));
        assert(/do not verify a physical sensor/.test(text("keyTravelHint")), text("keyTravelHint"));
        sim().device.releaseKey(3);
        assert(await waitUntil(() => !cap.classList.contains("pressed")), "released");
        assert(await waitUntil(() => /0.00 mm · Released/.test(text("keyTravelState"))), text("keyTravelState"));
        app().setView("device", false);
        assert(await waitUntil(() => !app().session.telemetry.active), "unsubscribed away from the Keys view");
        app().setView("keys", false);
    });

    test("app: sensor movement is visible below actuation with output disabled and cleared on disconnect", async () => {
        await connected();
        app().setView("keys", false);
        app().selectKey(5);
        await app().session.setOutput(false);
        sim().device.pressKey(5, 0.35);
        assert(await waitUntil(() => /0.35 mm · Released · Not sending to computer/.test(text("keyTravelState"))), text("keyTravelState"));
        sim().device.pressKey(5, 3.0);
        assert(await waitUntil(() => /3.00 mm · Pressed · Not sending to computer/.test(text("keyTravelState"))), text("keyTravelState"));
        sim().device.releaseKey(5);
        await disconnected();
        assertEq(text("keyTravelState"), "Connect the pad to see sensor movement.");
        assertEq(app().session.telemetry.hasFrame, false, "previous readings are invalid after disconnect");
    });

    test("app: a lost connection is announced once and cleared on reconnect", async () => {
        await connected();
        const alerts = [];
        const obs = new MutationObserver(() => { if (text("liveError")) alerts.push(text("liveError")); });
        obs.observe($("liveError"), { childList: true, characterData: true, subtree: true });
        sim().port.unplug();
        assert(await waitUntil(() => text("statusText") === "Connection lost"), text("statusText"));
        await sleep(100);
        assertEq(alerts.filter(a => /Connection to the DriftPad lost/.test(a)).length, 1, alerts.join(" | "));
        assert($("dirtyBadge").hidden, "no device badge after the loss");
        assert($("writeBtn").disabled && $("saveBtn").disabled, "device actions disabled");
        obs.disconnect();
        await connected();
        assertEq(text("liveError"), "", "stale alert cleared");
    });

    test("app: a simulation ends with its connection and does not resume on the next one", async () => {
        await connected();
        setSlider("simTravel", 2);
        assert(await waitUntil(() => app().ui.simActive), "simulation running");
        sim().port.unplug();
        assert(await waitUntil(() => text("statusText") === "Connection lost"), text("statusText"));
        assertEq(app().ui.simActive, false, "simulation state cleared on loss");
        await connected();
        const before = countVerb("SIM");
        await sleep(1700);                                   // longer than the 1.5 s keep-alive
        assertEq(countVerb("SIM"), before, "no SIM sent without the user");
        $("simTravel").value = "0";                          // reset without starting a new simulation
    });

    test("app: a pad that was lost reconnects by itself when it is plugged back in", async () => {
        await connected();
        const chooserBefore = sim().serial.requests;
        sim().port.unplug();
        assert(await waitUntil(() => text("statusText") === "Connection lost"), text("statusText"));
        sim().serial.plugBackIn();
        assert(await waitUntil(() => app().session.isConnected && app().session.confirmed), app().session.statusText);
        assertEq(sim().serial.requests, chooserBefore, "without asking for the port again");
    });

    test("app: a chosen Disconnect is not undone when the port comes back", async () => {
        await connected();
        await disconnected();
        sim().serial.plugBackIn();
        await sleep(700);
        assertEq(app().session.isConnected, false, "stays disconnected");
    });

    test("app: disconnect releases the port", async () => {
        await connected();
        $("connectBtn").click();                               // "Disconnect"
        assert(await waitUntil(() => text("statusText") === "Disconnected"), text("statusText"));
        assertEq(sim().port.isOpen, false);
        assertEq(sim().device.streaming, false);
    });

    // ------------------------------------------------------------------ manual display controls
    test("app: selecting an animation is local; manual Play, Stop and Off report device state", async () => {
        await connected();
        app().setView("device", false);
        const options = [...$("animSelect").options].map(o => o.textContent);
        assertEq(options, ["Shuffle all", "Starfield", "Plasma", "Tesseract", "Drift grid", "Magnetic pulse", "Lava lamp", "Sakura", "Orbit"]);
        const before = countVerb("ANIM");
        $("animSelect").value = "2";
        $("animSelect").dispatchEvent(new Event("change", { bubbles: true }));
        await sleep(20);
        assertEq(countVerb("ANIM"), before, "choosing never starts playback");
        $("screensaverBtn").click();
        assert(await waitUntil(() => /screensaver — Tesseract/.test(text("displayState"))), text("displayState"));
        assert(await waitUntil(() => /Request applied/.test(text("displayRequestState"))), text("displayRequestState"));
        $("screensaverStopBtn").click();
        assert(await waitUntil(() => /selected screen active/.test(text("displayState"))), text("displayState"));
        $("displayOffBtn").click();
        assert(await waitUntil(() => /display off/.test(text("displayState"))), text("displayState"));
        $("displayRefreshBtn").click();
        assert(await waitUntil(() => /report refreshed/.test(text("displayRequestState"))), text("displayRequestState"));
        assertEq(sim().device.display.mode, "sleep", "refresh leaves the display off");
        $("animSelect").value = "-1";
        $("screensaverBtn").click();
        assert(await waitUntil(() => /\(Shuffle all\)/.test(text("displayState"))), text("displayState"));
        $("screensaverStopBtn").click();
        assert(await waitUntil(() => app().session.opState("display") === "succeeded"), "stopped");
    });

    test("app: pending display controls prevent duplicate requests and show progress", async () => {
        await connected();
        const before = countVerb("ANIM");
        sim().device.faults.delayMs.ANIM = 100;
        $("screensaverBtn").click();
        $("screensaverBtn").click();
        assert(await waitUntil(() => /Requesting screensaver/.test(text("displayRequestState"))), text("displayRequestState"));
        for (const id of ["animSelect", "screensaverBtn", "screensaverStopBtn", "displayOffBtn", "displayRefreshBtn"]) assert($(id).disabled, `#${id} pending`);
        assertEq(countVerb("ANIM"), before + 1);
        assert(await waitUntil(() => app().session.opState("display") === "succeeded"), "completed");
        delete sim().device.faults.delayMs.ANIM;
        assert(await waitUntil(() => !$("screensaverStopBtn").disabled), "controls restored");
        $("screensaverStopBtn").click();
        assert(await waitUntil(() => app().session.opState("display") === "succeeded"), "stopped");
    });

    test("app: rejected display requests stay explicit and a retry can recover", async () => {
        await connected();
        sim().device.faults.forceError.ANIM = "not_allowed";
        $("screensaverBtn").click();
        assert(await waitUntil(() => /Display request not confirmed:.*injected failure/.test(text("displayRequestState"))), text("displayRequestState"));
        assert($("displayRequestState").classList.contains("error"), "inline error");
        assert(await waitUntil(() => /Display:.*injected failure/.test(text("liveError"))), text("liveError"));
        delete sim().device.faults.forceError.ANIM;
        $("screensaverBtn").click();
        assert(await waitUntil(() => /Request applied/.test(text("displayRequestState"))), text("displayRequestState"));
        assert(!$("displayRequestState").classList.contains("error"), "retry clears error");
    });

    test("app: an accepted request with unreadable status never claims confirmed playback", async () => {
        await connected();
        const oldTimeout = app().session.timeouts.displayStatus;
        app().session.timeouts.displayStatus = 30;
        sim().device.faults.drop.INFO = 1;
        $("screensaverBtn").click();
        assert(await waitUntil(() => /display state could not be read/.test(text("displayRequestState"))), text("displayRequestState"));
        assertEq(text("displayState"), "Display state has not been read.");
        $("displayRefreshBtn").click();
        assert(await waitUntil(() => /report refreshed/.test(text("displayRequestState"))), text("displayRequestState"));
        assert(/screensaver/.test(text("displayState")), text("displayState"));
        app().session.timeouts.displayStatus = oldTimeout;
    });

    test("app: disconnect clears display feedback; reconnect reads the current mode", async () => {
        await connected();
        await disconnected();
        assertEq(text("displayState"), "Connect the pad to control its display.");
        assertEq(text("displayRequestState"), "");
        for (const id of ["animSelect", "screensaverBtn", "screensaverStopBtn", "displayOffBtn", "displayRefreshBtn"]) assert($(id).disabled, `#${id} disconnected`);
        await connected();
        assert(/screensaver/.test(text("displayState")), text("displayState"));
        assertEq(text("displayRequestState"), "", "no previous request confirmation after reconnect");
        $("screensaverStopBtn").click();
        assert(await waitUntil(() => app().session.opState("display") === "succeeded"), "stopped");
        app().setView("keys", false);
    });

    // ------------------------------------------------------------------ accessibility invariants
    function accessibleName(el) {
        if (el.getAttribute("aria-label")) return el.getAttribute("aria-label").trim();
        const by = el.getAttribute("aria-labelledby");
        if (by) return by.split(/\s+/).map(id => ($(id) ? $(id).textContent : "")).join(" ").trim();
        if (el.labels && el.labels.length) return [...el.labels].map(l => l.textContent).join(" ").trim();
        if (el.tagName === "BUTTON") return el.textContent.trim();
        return (el.getAttribute("title") || "").trim();
    }

    test("app: the Screen tab sets when the screensaver starts and what it plays", async () => {
        await connected();
        app().setView("screen", false);
        assert(await waitUntil(() => !$("saverIdle").disabled), "choices unlock once the pad's settings are read");
        assertEq([$("saverIdle").value, $("saverAnim").value], ["2", "-1"]);
        assertEq(text("saverBadge"), "After 2 minutes");
        assert(/After 2 minutes idle, the pad plays all animations in turn\./.test(text("saverState")), text("saverState"));
        const idle = $("saverIdle");
        idle.value = "10";
        idle.dispatchEvent(new Event("change", { bubbles: true }));
        assert(await waitUntil(() => sim().device.state.saverIdle === 10), "sent to the pad");
        const anim = $("saverAnim");
        anim.value = "5";
        anim.dispatchEvent(new Event("change", { bubbles: true }));
        assert(await waitUntil(() => /plays Lava lamp\. Not saved yet\./.test(text("saverState"))), text("saverState"));
        assertEq(text("saverBadge"), "After 10 minutes");
        assert(!$("saverSaveBtn").disabled, "unsaved changes can be saved from here");
        $("saverSaveBtn").click();
        assert(await waitUntil(() => app().session.dirty === false), "saved");
        assert(!/Not saved yet/.test(text("saverState")));
        idle.value = "0";
        idle.dispatchEvent(new Event("change", { bubbles: true }));
        assert(await waitUntil(() => text("saverBadge") === "Off"), text("saverBadge"));
        assert(/plays only when you start it/.test(text("saverState")), text("saverState"));
        $("saverPlayBtn").click();
        assert(await waitUntil(() => countVerb("ANIM") > 0), "Play now starts it");
        // The theme: Cherry blossom also selects its Sakura screensaver
        assertEq($("themeSelect").value, "0");
        const theme = $("themeSelect");
        theme.value = "1";
        theme.dispatchEvent(new Event("change", { bubbles: true }));
        assert(await waitUntil(() => sim().device.state.theme === 1), "theme sent");
        assert(await waitUntil(() => $("saverAnim").value === "6"), `screensaver follows: ${$("saverAnim").value}`);
        // Space brings Orbit
        theme.value = "2";
        theme.dispatchEvent(new Event("change", { bubbles: true }));
        assert(await waitUntil(() => sim().device.state.theme === 2), "Space sent");
        assert(await waitUntil(() => $("saverAnim").value === "7"), `screensaver follows: ${$("saverAnim").value}`);
        theme.value = "0";
        theme.dispatchEvent(new Event("change", { bubbles: true }));
        assert(await waitUntil(() => sim().device.state.theme === 0));
        app().setView("keys", false);
    });

    test("app: a firmware update restarts the pad into update mode and reconnects when it comes back", async () => {
        // The pad runs an older build than the one the site offers
        await disconnected();
        const site = { fw: "2.2.0", build: "aaaaaaaaaaaa", date: "2026-10-24T00:00:00+00:00" };
        Object.assign(sim().device, { build: "bbbbbbbbbbbb", buildDate: "2026-10-01T00:00:00+00:00" });
        await connected();
        app().update.site = site;
        app().setView("device", false);
        assert(await waitUntil(() => text("updateBadge") === "Update available"), text("updateBadge"));
        assert(/Your pad: firmware .*build bbbbbbbbbbbb\. This site offers firmware 2\.2\.0, build aaaaaaaaaaaa\./.test(text("updateVersions")), text("updateVersions"));
        assert(!$("updateFileLink").hidden, "the firmware file is offered on its own too");
        const link = $("updateFileLink"), realClick = link.click;
        let downloads = 0;
        link.click = () => { downloads++; };
        const chooserBefore = sim().serial.requests;
        try {
            $("updateBtn").click();
            assert(await waitUntil(() => $("confirmDialog").open), "asks first");
            assert(/RPI-RP2/.test(text("confirmBody")) && /settings and calibration are kept/.test(text("confirmBody")), text("confirmBody"));
            $("confirmOk").click();
            assert(await waitUntil(() => app().update.phase === "waiting"), app().update.phase);
            assertEq(downloads, 1, "the file downloads as the pad restarts");
            assertEq(countVerb("BOOTSEL"), 1);
            assert(await waitUntil(() => !app().session.isConnected), "the pad left for its bootloader");
            assert(/in update mode\. Copy DriftPad\.uf2/.test(text("updateState")), text("updateState"));
            // The file was copied: the pad restarts on the site's build and its port comes back
            Object.assign(sim().device, { build: site.build, buildDate: site.date });
            sim().serial.plugBackIn();
            assert(await waitUntil(() => app().update.phase === "done"), app().update.phase);
            assert(app().session.isConnected, "reconnected by itself");
            assertEq(sim().serial.requests, chooserBefore, "without asking for the port again");
            assert(/Updated: the pad now runs firmware .*build aaaaaaaaaaaa/.test(text("updateState")), text("updateState"));
            assertEq(text("updateBadge"), "Up to date");
        } finally {
            link.click = realClick;
            app().update.site = null;
            app().update.phase = "idle";
            app().setView("keys", false);
        }
    });

    test("app: the Keys tab sets what the knob does on the layer being viewed", async () => {
        await connected();
        app().setView("keys", false);
        app().setLayer(1);
        await sleep(10);
        const sel = $("knobSelect");
        assert(!sel.disabled, "enabled with a pad that has knob modes");
        assertEq(sel.value, "0", "factory: volume");
        assertEq([...sel.options].map(o => o.textContent.split(":")[0]), ["Volume", "Media", "Scroll", "Zoom", "Arrows", "Undo"]);
        sel.value = "2";
        sel.dispatchEvent(new Event("change", { bubbles: true }));
        assert(await waitUntil(() => sim().device.state.knob[1] === 2), "SET_KNOB sent for the viewed layer");
        assertEq(sim().device.state.knob, [0, 2, 0], "only that layer changed");
        assert(await waitUntil(() => app().session.dirty === true), "applied, not saved yet");
        app().setLayer(0);
        await sleep(10);
        assertEq(sel.value, "0", "another layer shows its own mode");
        app().setLayer(1);
        await sleep(10);
        assertEq(sel.value, "2");
        sel.value = "0";
        sel.dispatchEvent(new Event("change", { bubbles: true }));
        assert(await waitUntil(() => sim().device.state.knob[1] === 0));
        app().setLayer(0);
    });

    test("app: a port that comes back without an update under way is left alone", async () => {
        await disconnected();
        const before = sim().serial.requests;
        sim().serial.plugBackIn();
        await sleep(600);
        assert(!app().session.isConnected, "connecting is the user's choice");
        assertEq(sim().serial.requests, before);
    });

    test("app: accessibility invariants hold in every state visited", async () => {
        await connected();
        for (const view of ["keys", "sensitivity", "device", "screen"]) {
            app().setView(view, false);
            await sleep(10);
            const ids = [...document.querySelectorAll("[id]")].map(e => e.id);
            assertEq(ids.filter((id, i) => ids.indexOf(id) !== i), [], "duplicate ids");
            for (const el of document.querySelectorAll("button, input, select, textarea")) {
                if (el.type === "file" && el.hidden) continue;
                assert(accessibleName(el), `${el.tagName.toLowerCase()}#${el.id || "?"}.${el.className} has no accessible name`);
            }
            for (const el of document.querySelectorAll("[tabindex]")) {
                assert(Number(el.getAttribute("tabindex")) <= 0, `positive tabindex on #${el.id}`);
            }
            for (const ref of document.querySelectorAll("[aria-describedby], [aria-labelledby], [aria-controls]")) {
                for (const attr of ["aria-describedby", "aria-labelledby", "aria-controls"]) {
                    const v = ref.getAttribute(attr);
                    if (!v) continue;
                    for (const id of v.split(/\s+/)) assert($(id), `${attr}="${id}" on #${ref.id || ref.className} points nowhere`);
                }
            }
            const tabs = [...document.querySelectorAll('[role="tab"]')];
            assertEq(tabs.filter(t => t.getAttribute("aria-selected") === "true").map(t => t.dataset.view), [view]);
            assertEq(tabs.filter(t => t.tabIndex === 0).length, 1, "one tab stop in the tab list");
            for (const radio of document.querySelectorAll('[role="radio"]')) {
                assert(["true", "false"].includes(radio.getAttribute("aria-checked")), `radio ${radio.textContent} without aria-checked`);
            }
        }
        assertEq($("liveStatus").getAttribute("aria-live"), "polite");
        assertEq($("liveError").getAttribute("role"), "alert");
        assertEq(document.documentElement.lang, "en");
        app().setView("keys", false);
    });

    test("app: controls that need a device are disabled without one", async () => {
        await disconnected();
        for (const id of ["writeBtn", "saveBtn", "revertBtn", "resetBtn", "actSlider", "rtSlider", "rtToggle", "backupBtn", "restoreBtn", "timingBtn", "rawBtn", "bootselBtn", "animSelect", "screensaverBtn", "screensaverStopBtn", "displayOffBtn", "displayRefreshBtn", "saverIdle", "saverAnim", "saverPlayBtn", "saverSaveBtn", "themeSelect", "updateBtn", "knobSelect"]) {
            assert($(id).disabled, `#${id} must be disabled while disconnected`);
        }
        assert(!$("captureBtn").disabled, "the draft stays editable offline");
    });

    g.addEventListener("load", () => setTimeout(() => runTests(), 0));
})(window);
