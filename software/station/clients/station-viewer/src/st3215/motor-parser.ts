import { st3215 } from '../api/proto';

const ADDR_MIDPOINT = 0x1F;
const ADDR_MODE = 0x21;
const MODE_PWM = 2;
export const ADDR_TORQUE_ENABLE = 0x28;
export const ADDR_GOAL_POSITION = 0x2A;
const ADDR_REAL_POSITION = 0x38;
const ADDR_PRESENT_VELOCITY = 0x3A;
const ADDR_PRESENT_VOLTAGE = 0x3E;
const ADDR_PRESENT_TEMPERATURE = 0x3F;
const ADDR_STATUS = 0x40;
const ADDR_PRESENT_CURRENT = 0x45;

const SIGN_BIT_MASK = 0x8000;
export const MAX_ANGLE_STEP = 4095;
const BUFFER_SIZE = 0x47;

export function getEffectiveMotorRange(
  motor: st3215.InferenceState.IMotorState,
  options?: { forceFullRange?: boolean },
): {
  min: number;
  max: number;
  isFallback: boolean;
} {
  if (options?.forceFullRange) {
    return { min: 0, max: MAX_ANGLE_STEP, isFallback: true };
  }

  const rawMin = motor.rangeMin ?? 0;
  const rawMax = motor.rangeMax ?? 0;

  // Fresh/reset uncalibrated motors can report rangeMin/rangeMax equal to
  // the current position, and that value may change after jogging. Treat any
  // collapsed range as uncalibrated and use the full servo range in the UI.
  if (rawMin === rawMax) {
    return { min: 0, max: MAX_ANGLE_STEP, isFallback: true };
  }

  return { min: rawMin, max: rawMax, isFallback: false };
}

// Ordinary signed 16-bit little-endian (two's complement) - a different
// sign convention than PresentPosition's own sign-bit-plus-magnitude
// scheme handled in getMotorPosition below.
function getMotorOffsetSigned(data: Uint8Array): number {
  if (data.length < ADDR_MIDPOINT + 2) {
    return 0;
  }
  const raw = data[ADDR_MIDPOINT] | (data[ADDR_MIDPOINT + 1] << 8);
  return raw >= 0x8000 ? raw - 0x10000 : raw;
}

export function getMotorPosition(data: Uint8Array): number {
  if (data.length < ADDR_REAL_POSITION + 2) {
    return 0;
  }

  const position = data[ADDR_REAL_POSITION] | (data[ADDR_REAL_POSITION + 1] << 8);
  const raw = (position & SIGN_BIT_MASK) !== 0
    ? (MAX_ANGLE_STEP + 1 - (position & MAX_ANGLE_STEP)) & MAX_ANGLE_STEP
    : position & MAX_ANGLE_STEP;

  const mode = data.length > ADDR_MODE ? data[ADDR_MODE] : 0;
  if (mode !== MODE_PWM) {
    return raw;
  }

  // While a motor is in open-loop PWM mode, PresentPosition is the raw,
  // uncorrected encoder reading - the calibration offset normally folded
  // in by position mode isn't applied. Confirmed empirically on real
  // hardware (not documented by Feetech); see the matching fix and its
  // hardware-capture writeup in motors-mirroring's
  // inference::model::correct_pwm_mode_position (Rust side - this is the
  // same formula, applied here so every UI consumer of getMotorPosition
  // sees the true calibrated position too, not just the backend control
  // loop).
  const offset = getMotorOffsetSigned(data);
  return (((raw - offset) % 4096) + 4096) % 4096;
}

export function getMotorCurrent(data: Uint8Array): number {
  if (data.length < ADDR_PRESENT_CURRENT + 2) {
    return 0;
  }

  return data[ADDR_PRESENT_CURRENT] | (data[ADDR_PRESENT_CURRENT + 1] << 8);
}

export function getMotorVelocity(data: Uint8Array): number {
  if (data.length < ADDR_PRESENT_VELOCITY + 2) {
    return 0;
  }

  return data[ADDR_PRESENT_VELOCITY] | (data[ADDR_PRESENT_VELOCITY + 1] << 8);
}

export function getMotorTemperature(data: Uint8Array): number {
  if (data.length < ADDR_PRESENT_TEMPERATURE + 1) {
    return 0;
  }

  return data[ADDR_PRESENT_TEMPERATURE];
}

export function getMotorVoltage(data: Uint8Array): number {
  if (data.length < ADDR_PRESENT_VOLTAGE + 1) {
    return 0;
  }

  return data[ADDR_PRESENT_VOLTAGE];
}

export function isTorqueEnabled(data: Uint8Array): boolean {
  if (data.length < ADDR_TORQUE_ENABLE + 1) {
    return false;
  }

  return data[ADDR_TORQUE_ENABLE] !== 0;
}

export function isMotorError(data: Uint8Array): boolean {
  if (data.length < BUFFER_SIZE) {
    return true;
  }

  return data[ADDR_STATUS] !== 0;
}

export function getMotorMidpoint(data: Uint8Array): number {
  if (data.length < ADDR_MIDPOINT + 2) {
    return 0;
  }

  return data[ADDR_MIDPOINT] | (data[ADDR_MIDPOINT + 1] << 8);
}
