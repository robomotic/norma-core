# ST3215 driver

## The EEPROM cache trap (read this before writing to any EEPROM register at runtime)

`port.rs` keeps a per-motor cache of each servo's **EEPROM** region
(`eeprom_cache: Arc<Mutex<HashMap<u8, Bytes>>>`), populated **once**, the
first time a motor is successfully read in full (`scan_motors`). Every poll
after that only re-reads the **RAM** region (`read_motor_ram`) and prepends
the *cached* EEPROM bytes to build the buffer that gets broadcast on
`st3215/inference` — the same buffer every consumer (other Rust code, and
the frontend, which reads it directly) treats as "the current state of this
motor."

This is a reasonable optimization for registers that never change at
runtime (PID coefficients, the calibration `Offset`, etc.) — but it means
**any EEPROM register a feature writes to while the station is running
will keep reporting its stale, cached value in every broadcast, forever,
unless something explicitly invalidates that motor's cache entry.** The
write itself still reaches the servo and takes effect physically; only the
*readback* lies.

A handful of code paths already knew to invalidate proactively before this
was generalized — `reset_calibration`/`freeze_calibration` (`clear()` the
whole cache) and single-motor `reset`/`reg_write` commands
(`remove(&motor_id)`) — all keyed off *specific command kinds*, not off
*which register address was actually written*. The generic `sync_write`
path (`Inference::send_st3215_commands` in `motors-mirroring`, used for
anything from `TorqueLimit` to `GoalPosition` to, critically, the `Mode`
register) did **not** invalidate anything, for any address, ever.

### How this actually bit us

`gravity_comp_pwm` (`motors-mirroring/src/gravity_comp_pwm/`) switches a
motor's `Mode` register (`0x21`, EEPROM) from `0` (position) to `2`
(open-loop PWM) via exactly this generic `sync_write` path. The write
verifiably succeeded on the hardware (confirmed via the EEPROM write
helper's own read-back verification). But because `sync_write` never
invalidated the cache, every subsequent broadcast kept reporting
`Mode = 0` — whatever was cached at first connect, typically long before
gravity comp ever ran — no matter how long PWM mode had actually been
active.

This silently broke two independent, correctly-written fixes downstream
(`inference::model::correct_pwm_mode_position` in `motors-mirroring`, and
`getMotorPosition` in station-viewer's `motor-parser.ts`), both of which
gate a position-correction formula on "is this motor's `Mode` byte
currently `2`." Both formulas were right the whole time; the flag they
checked could just never become true, because it was reading a value that
had been frozen since before the feature even started. Confirmed
byte-for-byte on real hardware: `TorqueLimit`, `Lock`, and
`PresentTemperature` all read correctly at their expected offsets in the
exact same buffer where `Mode` read stale — ruling out a parsing/offset
bug and pointing straight at the cache.

**Two full rounds of "fix the formula, redeploy, still broken" happened
before this was found** — if a register you just wrote via `sync_write`
keeps reading back its old value, check `eeprom_cache` invalidation before
assuming the formula (or the deploy) is wrong.

### The fix

`port.rs`'s `sync_write` handling now invalidates every motor the write
touched whenever `sync_write_cmd.address` falls below
`RamRegister::TorqueEnable.address()` (the EEPROM/RAM boundary this driver
already uses elsewhere, e.g. in `scan_motors`) — so the next poll does a
full re-read instead of reusing stale bytes. This is general: it protects
*any* future feature that writes an EEPROM register via `sync_write`, not
just `Mode`.

If you add a new code path that writes EEPROM registers by some *other*
mechanism (not `sync_write`, not the existing `reg_write`/`reset`/
`*_calibration` commands), it needs its own `eeprom_cache` invalidation —
this cache has no automatic way to know a register changed underneath it.
