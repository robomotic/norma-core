use std::{collections::HashMap, sync::Arc};

use bytes::Bytes;
use log::warn;
use prost::Message;
use st3215::protocol::{EepromRegister, RamRegister, get_motor_position, get_motor_goal_position, get_motor_current};

use crate::{proto::mirroring, types::BusKey};

#[derive(Default)]
pub struct State {
    pub from_to: HashMap<BusKey, Vec<BusKey>>,
    pub to_from: HashMap<BusKey, BusKey>,
}

#[derive(Default)]
pub struct BusState {
    pub motors: HashMap<u8, MotorState>,
    pub monotonic_stamp_ns: u64, // Timestamp when this bus data was published
}

#[derive(Default)]
pub struct MotorState {
    pub present_position: u16,
    pub target_position: u16,
    pub range_min: u16,
    pub range_max: u16,
    pub range_freezed: bool,
    pub error: bool,
    pub error_status: u8,
    pub current: u16,
    pub current_limit: u16,
    /// Present temperature in degrees Celsius (`RamRegister::PresentTemperature`,
    /// a raw single-byte register - same convention the frontend already
    /// reads directly for display in `motor-parser.ts::getMotorTemperature`).
    pub temperature: u8,

    pub goal_speed: u16,
    pub goal_accel: u8,

    /// EEPROM position offset (`EepromRegister::Offset`, ordinary signed
    /// 16-bit little-endian - a different sign convention than
    /// `present_position`'s own). Applied by the servo's own firmware to
    /// produce `present_position` while in position mode (0), but *not*
    /// while in open-loop PWM mode (2) - confirmed empirically, since
    /// Feetech doesn't document this. `present_position` above is already
    /// corrected for this (see `correct_pwm_mode_position`, applied at
    /// parse time based on the motor's current mode) - this field is kept
    /// around for diagnostics, not because callers need to apply the
    /// correction themselves.
    pub offset: i16,

    /// The full raw register dump this cycle's other fields were parsed
    /// from. Kept around (not just parsed-and-discarded) so callers can
    /// diagnose cases where a specific register's meaning is
    /// mode-dependent - e.g. confirming what `PresentPosition` actually
    /// contains while a motor is in open-loop PWM mode, where its normal
    /// position-mode semantics may not hold.
    pub raw_state: Bytes,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum MovementDirection {
    Positive,  // Increasing position values
    Negative,  // Decreasing position values
}

#[derive(Clone, Debug, Default)]
pub struct MotorProtectionState {
    pub blocked_direction: Option<MovementDirection>,
    pub previous_position: u16,
}

// Key for protection state: (bus_id, motor_id)
pub type ProtectionKey = (String, u8);

#[derive(Default)]
pub struct StationState {
    pub buses: HashMap<BusKey, BusState>,
    pub id: Bytes,
}

impl StationState {
    pub async fn update_from_st3215_queue(&mut self, normfs: &Arc<normfs::NormFS>) {
        const ST3215_INFERENCE_QUEUE: &str = "st3215/inference";

        // Resolve queue ID
        let queue_id = normfs.resolve(ST3215_INFERENCE_QUEUE);

        // Read the last entry using backward read with offset 1, limit 1
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        let offset = normfs::UintN::from(1u64);
        let read_result = normfs.read(
            &queue_id,
            normfs::ReadPosition::ShiftFromTail(offset),
            1,
            1,
            tx,
        ).await;

        if let Err(e) = read_result {
            log::error!("Failed to read from st3215/inference queue: {:?}", e);
            return;
        }

        // Get the data from the channel
        if let Some(entry) = rx.recv().await {
            // Decode as InferenceState directly
            let inference_state = match st3215::st3215_proto::InferenceState::decode(entry.data.as_ref()) {
                Ok(state) => state,
                Err(e) => {
                    warn!("Failed to decode ST3215 inference state: {}", e);
                    return;
                }
            };

            // Use the entry ID as state_id
            let state_id = entry.id.value_to_bytes();
            self.update_from_st3215_inference_state(&state_id, inference_state);
        }
    }

    fn update_from_st3215_inference_state(&mut self, state_id: &Bytes, inference_state: st3215::st3215_proto::InferenceState) {
        const STATUS_REGISTER: u8 = RamRegister::Status.address();
        const SPEED_REGISTER: u8 = RamRegister::GoalSpeed.address();
        const ACCEL_REGISTER: u8 = RamRegister::Acc.address();
        const TORQUE_REGISTER: u8 = RamRegister::TorqueEnable.address();
        const TEMPERATURE_REGISTER: u8 = RamRegister::PresentTemperature.address();
        const OFFSET_REGISTER: u8 = EepromRegister::Offset.address();
        const MODE_REGISTER: u8 = EepromRegister::Mode.address();
        const MODE_PWM: u8 = 2;

        self.id = state_id.clone();

        for bus in inference_state.buses {
            let bus_serial = bus.bus.as_ref().map(|b| b.serial_number.clone()).unwrap_or_default();
            if bus_serial.is_empty() {
                continue;
            }

            let bus_key = BusKey {
                bus_id: bus_serial,
                bus_type: mirroring::BusType::MbtSt3215,
            };
            let bus_state = self.buses.entry(bus_key.clone()).or_default();

            // Store the bus timestamp
            bus_state.monotonic_stamp_ns = bus.monotonic_stamp_ns;

            for motor in bus.motors {
                let motor_state = bus_state.motors.entry(motor.id as u8).or_default();

                motor_state.raw_state = motor.state.clone();
                let state_bytes = &motor.state;

                // Check minimum size for status register
                if state_bytes.len() < STATUS_REGISTER as usize + 1 {
                    continue;
                }

                let status = state_bytes[STATUS_REGISTER as usize];
                motor_state.error = status != 0;
                motor_state.error_status = status;

                if state_bytes.len() >= OFFSET_REGISTER as usize + 2 {
                    motor_state.offset = i16::from_le_bytes([
                        state_bytes[OFFSET_REGISTER as usize],
                        state_bytes[OFFSET_REGISTER as usize + 1],
                    ]);
                }

                // Use helper functions from st3215
                let raw_position = get_motor_position(state_bytes);
                let mode = state_bytes.get(MODE_REGISTER as usize).copied().unwrap_or(0);
                motor_state.present_position = if mode == MODE_PWM {
                    // While in open-loop PWM mode, PresentPosition is the
                    // raw, uncorrected encoder reading - the calibration
                    // `offset` normally folded in by position mode isn't
                    // applied. Confirmed empirically on real hardware (not
                    // documented by Feetech); see `offset`'s doc comment.
                    // Correcting here, at the source, means every consumer
                    // of `present_position` (gravity_comp_pwm's control
                    // loop, and the UI/3D display) sees the true calibrated
                    // position regardless of which mode the servo is in.
                    correct_pwm_mode_position(raw_position, motor_state.offset)
                } else {
                    raw_position
                };

                let torque_enabled = state_bytes.len() > TORQUE_REGISTER as usize &&
                                     state_bytes[TORQUE_REGISTER as usize] != 0;
                if torque_enabled {
                    motor_state.target_position = get_motor_goal_position(state_bytes);
                } else {
                    motor_state.target_position = motor_state.present_position;
                }

                motor_state.range_min = motor.range_min as u16;
                motor_state.range_max = motor.range_max as u16;
                motor_state.range_freezed = motor.range_freezed;

                if state_bytes.len() >= SPEED_REGISTER as usize + 2 {
                    motor_state.goal_speed = u16::from_le_bytes([
                        state_bytes[SPEED_REGISTER as usize],
                        state_bytes[SPEED_REGISTER as usize + 1],
                    ]);
                }

                if state_bytes.len() > ACCEL_REGISTER as usize {
                    motor_state.goal_accel = state_bytes[ACCEL_REGISTER as usize];
                }

                motor_state.current = get_motor_current(state_bytes);

                if state_bytes.len() > TEMPERATURE_REGISTER as usize {
                    motor_state.temperature = state_bytes[TEMPERATURE_REGISTER as usize];
                }

                // Current limit is stored in motor metadata, not state bytes
                // Keep existing value or use default
            }
        }
    }
}

/// Recovers the calibrated position from a raw, uncorrected encoder reading
/// taken while a motor is in open-loop PWM mode. See `MotorState::offset`'s
/// doc comment for how this was determined.
fn correct_pwm_mode_position(raw_position: u16, offset: i16) -> u16 {
    (raw_position as i32 - offset as i32).rem_euclid(4096) as u16
}

#[cfg(test)]
mod tests {
    use super::*;

    // Values below are from a live hardware capture (2026-08-28, ElRobot
    // leader arm, bus 5B14033257): each arm motor's real position (read
    // from position mode) and its EEPROM offset, cross-checked against
    // what that same motor's PresentPosition read as once switched to PWM
    // mode. Motors 3-6 landed on an exact tick; 1/2/7 are within 1 tick
    // (rounding noise in the field capture, not the formula).
    #[test]
    fn correct_pwm_mode_position_matches_hardware_capture() {
        assert_eq!(correct_pwm_mode_position(109, -1812), 1921);
        assert_eq!(correct_pwm_mode_position(1715, -1473), 3188);
        assert_eq!(correct_pwm_mode_position(2050, -165), 2215);
        assert_eq!(correct_pwm_mode_position(113, 1977), 2232);

        assert!(correct_pwm_mode_position(2445, 276).abs_diff(2168) <= 1);
        assert!(correct_pwm_mode_position(2525, 1338).abs_diff(1186) <= 1);
        assert!(correct_pwm_mode_position(325, -867).abs_diff(1191) <= 1);
    }

    #[test]
    fn correct_pwm_mode_position_wraps_both_directions() {
        assert_eq!(correct_pwm_mode_position(4, 10), 4090);
        assert_eq!(correct_pwm_mode_position(4089, -10), 3);
    }
}