import { Fragment, useState } from "react";
import { formatClockTime, parseClockTime } from "../remote-client/date-format.mjs";

const hours = Array.from({ length: 12 }, (_, index) => String(index + 1));
const minutes = Array.from({ length: 60 }, (_, index) => String(index).padStart(2, "0"));
const periods = ["AM", "PM"];

export function TimeField({ label, value, onChange, disabled, hideLabel, commitOnBlur }: {
  label: string;
  value: string;
  onChange: (time: string) => void;
  disabled?: boolean;
  hideLabel?: boolean;
  commitOnBlur?: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [clock, period] = formatClockTime(draft ?? value).split(" ");
  const [hour, minute] = clock.split(":");
  const fields = [hour, minute, period];
  const controls = [
    { name: "hour", options: hours },
    { name: "minute", options: minutes },
    { name: "AM or PM", options: periods },
  ];

  return (
    <div className="time-control" role="group" aria-label={label} onBlur={event => {
      if (!commitOnBlur || event.currentTarget.contains(event.relatedTarget)) return;
      if (draft && draft !== value && !disabled) onChange(draft);
      setDraft(null);
    }}>
      {!hideLabel && <span>{label}</span>}
      <div className="time-field">
        {controls.map(({ name, options }, index) => (
          <Fragment key={name}>
            <select
              aria-label={`${label}, ${name}`}
              value={fields[index] || ""}
              disabled={disabled}
              required
              onChange={event => {
                const next = [hour || "12", minute || "00", period || "AM"];
                next[index] = event.target.value;
                const time = parseClockTime(`${next[0]}:${next[1]} ${next[2]}`);
                if (!time) return;
                if (commitOnBlur) setDraft(time);
                else onChange(time);
              }}
            >
              {!fields[index] && <option value="" disabled>{name}</option>}
              {options.map(option => <option key={option} value={option}>{option}</option>)}
            </select>
            {index === 0 && <span aria-hidden="true">:</span>}
          </Fragment>
        ))}
      </div>
    </div>
  );
}
