import { useId, useRef, useState } from "react";
import { CalendarDays } from "lucide-react";
import { formatCalendarDate, parseCalendarDate } from "../remote-client/date-format.mjs";

export function DateField({ label, value, onChange }: { label: string; value: string; onChange: (isoDate: string) => void }) {
  const id = useId();
  const [draft, setDraft] = useState({ value, text: formatCalendarDate(value) });
  const picker = useRef<HTMLInputElement>(null);
  const text = draft.value === value ? draft.text : formatCalendarDate(value);
  const update = (nextText: string) => {
    const iso = parseCalendarDate(nextText) ?? "";
    setDraft({ value: iso, text: iso ? formatCalendarDate(iso) : nextText });
    onChange(iso);
  };

  return (
    <div className="date-control">
      <label htmlFor={id}>{label}</label>
      <div className="date-field">
        <input
          id={id}
          type="text"
          placeholder="DD/MM/YYYY"
          title="Enter the date as DD/MM/YYYY"
          value={text}
          aria-invalid={!!text && !value}
          onChange={event => update(event.target.value)}
          required
        />
        {typeof HTMLInputElement.prototype.showPicker === "function" && (
          <>
            <button type="button" className="icon-btn" aria-label={`Choose ${label.toLowerCase()}`} onClick={() => picker.current?.showPicker()}>
              <CalendarDays size={18} />
            </button>
            <input
              className="date-field-picker"
              ref={picker}
              type="date"
              lang="en-GB"
              tabIndex={-1}
              aria-hidden="true"
              value={value}
              onChange={event => update(formatCalendarDate(event.target.value))}
            />
          </>
        )}
      </div>
    </div>
  );
}
