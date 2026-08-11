"use client";

import { useCallback, useRef } from "react";
import s from "./LeverageSlider.module.css";

/**
 * The leverage control: a slider from the contract's own MIN_LEVERAGE_BPS to its
 * MAX_LEVERAGE_BPS.
 *
 * It is a slider because the contract takes a continuum. `openPositionLoop` took
 * a whole number of rounds, so the three buttons that used to be here were three
 * real outcomes and every value between them cost a round without reaching the
 * next multiple — the note in `LoopSetup.module.css` said exactly that, and it
 * was right about the function it described. `openLeveragedPosition` takes
 * `leverageBps` and does one swap, so 2.65x is as buildable as 3x and rounding
 * the visitor to the nearest of three is the interface inventing a limit the
 * contract does not have.
 *
 * **Not the `Ruler`.** Every ruler on this screen is drawn on one 0→100 LTV
 * scale so the 80 and 90 marks land in the same place on all of them, which is
 * what lets four loans be compared at a glance. This is a different quantity on
 * a different scale, and rescaling `Ruler` to 1–4.5x would have moved those
 * marks everywhere they appear. The drag handling is deliberately the same
 * though, because the lessons in it were paid for: pointer capture, and mouse
 * only on the initial press — with `touch-action: pan-y` the browser has not yet
 * decided whether a finger press is a drag or a scroll, and committing on
 * pointerdown moves the leverage for somebody who was trying to leave.
 *
 * The tone comes from `riskTone(riskOf(ltv))` upstream, so this control is
 * coloured by the same rule as everything else on the screen — headroom to
 * liquidation, not the multiple, which is the number that actually hurts.
 */
export function LeverageSlider({
  value,
  min,
  max,
  ltv,
  tone,
  presets,
  step = 0.05,
  disabled = false,
  onChange,
}: {
  value: number;
  min: number;
  max: number;
  /** Where this multiple lands the position, for the line beside the value. */
  ltv: number;
  tone: "safe" | "danger";
  /** Round multiples worth a one-tap jump. Any outside [min, max] are dropped. */
  presets: number[];
  step?: number;
  disabled?: boolean;
  onChange: (next: number) => void;
}) {
  const track = useRef<HTMLDivElement>(null);

  /* Snapped to `step` and pinned to the contract's range. Rounding through an
     integer number of steps rather than `toFixed` keeps 2.65 from arriving as
     2.6500000000000004, which would then be shown as 2.65x and sent as 26500
     bps — harmless here only because the bps conversion rounds too. */
  const clamp = useCallback(
    (raw: number) => {
      const snapped = Math.round(raw / step) * step;
      return Math.min(max, Math.max(min, Number(snapped.toFixed(4))));
    },
    [min, max, step]
  );

  const at = (v: number) => ((v - min) / (max - min)) * 100;

  const set = useCallback(
    (clientX: number) => {
      const r = track.current?.getBoundingClientRect();
      if (!r || disabled) return;
      const ratio = (clientX - r.left) / r.width;
      onChange(clamp(min + ratio * (max - min)));
    },
    [clamp, disabled, max, min, onChange]
  );

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (disabled) return;
    // Shift jumps by ten steps, as on the LTV ruler, so the whole range is
    // crossable from the keyboard without a hundred presses.
    const jump = e.shiftKey ? step * 10 : step;
    const map: Record<string, number> = {
      ArrowRight: value + jump,
      ArrowUp: value + jump,
      ArrowLeft: value - jump,
      ArrowDown: value - jump,
      Home: min,
      End: max,
    };
    if (!(e.key in map)) return;
    e.preventDefault();
    onChange(clamp(map[e.key]));
  };

  const marks = presets.filter((p) => p > min && p < max);

  return (
    <div className={s.wrap}>
      <div className={s.head}>
        <span className={s.value}>{value.toFixed(2)}x</span>
        {/* The consequence, next to the cause. A multiple on its own is not a
            number anybody can be liquidated by; the ratio is. */}
        <span className={s.at} data-tone={tone}>
          rests at <b>{ltv.toFixed(1)}% LTV</b>
        </span>
      </div>

      <div
        ref={track}
        className={`${s.track} ${disabled ? "" : s.drag}`}
        data-tone={tone}
        style={{ ["--at" as string]: at(value) }}
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label="How much leverage"
        /* Reported in the units the visitor sees. A slider that says 20000 to a
           screen reader while showing 2.00x is describing the contract's
           calldata rather than the control. */
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={value}
        aria-valuetext={`${value.toFixed(2)} times, resting at ${ltv.toFixed(1)} percent loan to value`}
        aria-disabled={disabled || undefined}
        onKeyDown={onKeyDown}
        onPointerDown={
          disabled
            ? undefined
            : (e) => {
                e.currentTarget.setPointerCapture(e.pointerId);
                if (e.pointerType === "mouse") set(e.clientX);
              }
        }
        onPointerMove={
          disabled
            ? undefined
            : (e) => {
                if (e.currentTarget.hasPointerCapture(e.pointerId)) set(e.clientX);
              }
        }
      >
        <div className={s.fill} />
        {marks.map((m) => (
          <div key={m} className={s.notch} style={{ left: `${at(m)}%` }} />
        ))}
        <div className={s.knob} />
      </div>

      {/* The ends only. The marks label themselves through the chips below —
          which sit directly under the notches they name, are big enough to hit
          on a phone, and do something when pressed. Naming them here as well
          put the same four numbers on the screen twice, one row above a row of
          buttons saying them again. */}
      <div className={s.scale} aria-hidden="true">
        <span className={s.first}>{min.toFixed(2)}x</span>
        <span className={s.last} style={{ left: "100%" }}>
          {max}x
        </span>
      </div>

      <div className={s.presets}>
        {marks.map((m) => (
          <button
            key={m}
            type="button"
            className={s.preset}
            aria-pressed={Math.abs(value - m) < step / 2}
            disabled={disabled}
            onClick={() => onChange(clamp(m))}
          >
            {m}x
          </button>
        ))}
        <button
          type="button"
          className={s.preset}
          aria-pressed={Math.abs(value - max) < step / 2}
          disabled={disabled}
          onClick={() => onChange(max)}
        >
          Max {max}x
        </button>
      </div>
    </div>
  );
}
