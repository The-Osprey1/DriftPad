#include "encoder.h"
#include "pins.h"
#include <Arduino.h>

namespace {

int32_t s_position = 0;
int32_t s_lastReportedPosition = 0;

uint8_t s_lastState = 0;

// Diagnostics: last raw pin levels and debounced presses since boot
uint8_t s_rawLevels = 0;
uint32_t s_pressCount = 0;

// Button debounce
bool s_lastBtnState = false;
bool s_clicked = false;
uint32_t s_lastBtnDebounceTime = 0;
constexpr uint32_t DEBOUNCE_DELAY_MS = 25;

// Short press fires on release; holding this long fires a long press instead (once, while held)
constexpr uint32_t LONG_PRESS_MS = 1000;
uint32_t s_pressStartMs = 0;
bool s_longFired = false;
bool s_shortPress = false;
bool s_longPress = false;

// The reworked DriftPad V2 knob delivers A and B in the opposite order to the table below, so a
// clockwise turn would count down. Set to false for a knob that counts up when turned clockwise.
constexpr bool REVERSE_DIRECTION = true;

// Gray code state table for 4-step rotary encoders
// Prev state [1:0] << 2 | Curr state [1:0]
const int8_t QUADRATURE_TABLE[16] = {
     0, -1,  1,  0,
     1,  0,  0, -1,
    -1,  0,  0,  1,
     0,  1, -1,  0
};

} // namespace

void encoderInit() {
    pinMode(ENCODER_A_PIN, INPUT_PULLUP);
    pinMode(ENCODER_B_PIN, INPUT_PULLUP);
    pinMode(ENCODER_SW_PIN, INPUT_PULLUP);

    uint8_t a = digitalRead(ENCODER_A_PIN);
    uint8_t b = digitalRead(ENCODER_B_PIN);
    s_lastState = (a << 1) | b;
    s_position = 0;
    s_lastReportedPosition = 0;
    uint8_t sw = digitalRead(ENCODER_SW_PIN);
    s_lastBtnState = (sw == LOW);
    s_rawLevels = (uint8_t)((a ? 0x01 : 0) | (b ? 0x02 : 0) | (sw ? 0x04 : 0));
    s_pressCount = 0;
    // Held at power-up: that press is not the user's, so it fires nothing
    s_longFired = s_lastBtnState;
    s_shortPress = false;
    s_longPress = false;
}

void encoderUpdate() {
    uint8_t a = digitalRead(ENCODER_A_PIN);
    uint8_t b = digitalRead(ENCODER_B_PIN);
    uint8_t currState = (a << 1) | b;

    uint8_t index = (s_lastState << 2) | currState;
    int8_t step = QUADRATURE_TABLE[index];

    if (step != 0) s_position += REVERSE_DIRECTION ? -step : step;
    // Always follow the pins. After an invalid jump (both pins changed between two samples, which
    // counts as 0) the old state used to stay, and the next real step was decoded backwards.
    s_lastState = currState;

    // Debounce button
    uint8_t sw = digitalRead(ENCODER_SW_PIN);
    s_rawLevels = (uint8_t)((a ? 0x01 : 0) | (b ? 0x02 : 0) | (sw ? 0x04 : 0));
    bool reading = (sw == LOW);
    if (reading != s_lastBtnState) {
        if ((millis() - s_lastBtnDebounceTime) > DEBOUNCE_DELAY_MS) {
            s_lastBtnDebounceTime = millis();
            s_lastBtnState = reading;
            if (s_lastBtnState) {
                s_clicked = true;
                s_pressCount++;
                s_pressStartMs = millis();
                s_longFired = false;
            } else if (!s_longFired) {
                s_shortPress = true;
            }
        }
    }
    if (s_lastBtnState && !s_longFired && (millis() - s_pressStartMs) >= LONG_PRESS_MS) {
        s_longFired = true;
        s_longPress = true;
    }
}

int32_t encoderGetPosition() {
    // Standard detented rotary encoders have 4 quadrature counts per click
    return s_position / 4;
}

int32_t encoderGetDelta() {
    int32_t current = encoderGetPosition();
    int32_t delta = current - s_lastReportedPosition;
    s_lastReportedPosition = current;
    return delta;
}

bool encoderIsPressed() {
    return s_lastBtnState;
}

bool encoderTakeShortPress() {
    bool fired = s_shortPress;
    s_shortPress = false;
    return fired;
}

bool encoderTakeLongPress() {
    bool fired = s_longPress;
    s_longPress = false;
    return fired;
}

uint8_t encoderRawLevels() {
    return s_rawLevels;
}

int32_t encoderStepCount() {
    return s_position;
}

uint32_t encoderPressCount() {
    return s_pressCount;
}

bool encoderWasClicked() {
    if (s_clicked) {
        s_clicked = false;
        return true;
    }
    return false;
}