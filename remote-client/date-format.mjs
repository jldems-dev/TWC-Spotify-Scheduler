const pad = number => String(number).padStart(2, "0");
const isoDatePattern = /^(\d{4})-(\d{2})-(\d{2})$/;
const displayDatePattern = /^(\d{2})\/(\d{2})\/(\d{4})$/;
const clockPattern = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;
const displayClockPattern = /^(0?[1-9]|1[0-2]):([0-5]\d)\s+(AM|PM)$/i;
const weekdays = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

export function formatCalendarDate(isoDate) {
  const parts = isoDatePattern.exec(isoDate);
  return parts ? `${parts[3]}/${parts[2]}/${parts[1]}` : "";
}

export function parseCalendarDate(text) {
  const parts = displayDatePattern.exec(text.trim());
  if (!parts) return null;
  const [, day, month, year] = parts;
  const iso = `${year}-${month}-${day}`;
  const date = new Date(`${iso}T00:00:00Z`);
  return year !== "0000" && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === iso ? iso : null;
}

export function formatSpecialHoursName(name) {
  return name.replace(/ · (\d{4}-\d{2}-\d{2}) special hours$/, (_, date) => ` · ${formatCalendarDate(date)} special hours`);
}

export function formatClockTime(value) {
  const match = clockPattern.exec(value);
  if (!match) return "";
  const [, hours, minutes, seconds] = match;
  const hour = Number(hours);
  return `${hour % 12 || 12}:${minutes}${seconds === undefined ? "" : ":" + seconds} ${hour < 12 ? "AM" : "PM"}`;
}

export function parseClockTime(text) {
  const match = displayClockPattern.exec(text.trim());
  if (!match) return null;
  const [, hours, minutes, period] = match;
  return `${pad((Number(hours) % 12) + (period.toUpperCase() === "PM" ? 12 : 0))}:${minutes}`;
}

export function formatLogDateTimes(message) {
  return message
    .replace(/(?<![\w:-])\d{4}-\d{2}-\d{2}(?![\w:-])/g, formatCalendarDate)
    .replace(/(?<![\w:/-])((?:[01]\d|2[0-3]):[0-5]\d)-((?:[01]\d|2[0-3]):[0-5]\d)(?![\w:/-]|\s*(?:AM|PM)\b)/gi,
      (_, start, end) => `${formatClockTime(start)} – ${formatClockTime(end)}`)
    .replace(/(?<![\w:/-])(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?![\w:/-]|\s*(?:AM|PM)\b)/gi, formatClockTime);
}

function localCalendarDate(date) {
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${String(date.getFullYear()).padStart(4, "0")}`;
}

export function formatLocalDateTime(value, { weekday = false, seconds = false } = {}) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  const day = weekday ? weekdays[date.getDay()] + " " : "";
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}${seconds ? ":" + pad(date.getSeconds()) : ""}`;
  return `${day}${localCalendarDate(date)}${weekday ? " @ " : " · "}${formatClockTime(time)}`;
}
