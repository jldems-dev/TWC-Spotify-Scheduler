import { formatLocalDateTime as formatDateTime, formatSpecialHoursName } from '../remote-client/date-format.mjs';

const dayIndex = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
const minute = value => { const [h, m] = value.split(':').map(Number); return h * 60 + m; };
/** Detects recurring weekly overlaps, including overnight and Sunday→Monday intervals. */
export function schedulesConflict(a, b) {
  if (!a.enabled || !b.enabled) return false;
  const week = 7 * 1440;
  for (const day of a.days) {
    const startA = dayIndex[day] * 1440 + minute(a.start);
    let endA = dayIndex[day] * 1440 + minute(a.end); if (endA <= startA) endA += 1440;
    for (const otherDay of b.days) {
      const startB = dayIndex[otherDay] * 1440 + minute(b.start);
      let endB = dayIndex[otherDay] * 1440 + minute(b.end); if (endB <= startB) endB += 1440;
      for (const shift of [-week, 0, week]) if (startA < endB + shift && startB + shift < endA) return true;
    }
  }
  return false;
}
export function validateSchedule(s) {
  if (s.date) {
    const parsed = new Date(`${s.date}T00:00:00`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s.date) || Number.isNaN(parsed.getTime()) || localDateKey(parsed) !== s.date) return 'Select a valid specific date.';
    if (!['never', 'daily', 'weekly', 'monthly', 'yearly'].includes(s.repeat || 'never')) return 'Select a valid repeat option.';
  } else if (!s.days.length) return 'Select at least one day.';
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s.start) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(s.end)) return 'Choose valid start and end times.';
  if (s.start === s.end) return 'Start and end times cannot be the same.';
  if (s.days.some(d => dayIndex[d] === undefined)) return 'Schedule contains an invalid day.';
  return null;
}

const weekdayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export function formatLocalDateTime(date) {
  return formatDateTime(date, { weekday: true });
}
export function dashboardNextAction(settings, schedules, exceptions, now, options = {}) {
  const enabled = settings?.schedulerEnabled === true;
  const next = enabled ? nextDashboardOccurrence({ settings, schedules, exceptions, ...options }, now) : null;
  const name = formatSpecialHoursName(next?.schedule.name || "");
  let timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    if (options.timeZone || settings?.timezone) timeZone = new Intl.DateTimeFormat("en", { timeZone: options.timeZone || settings.timezone }).resolvedOptions().timeZone;
  } catch { /* Invalid stored time zones fall back to the Scheduler computer's zone. */ }
  return {
    name,
    at: next?.at.toISOString() ?? null,
    title: next ? formatLocalDateTime(next.at) : enabled ? "No upcoming scheduled action" : "Scheduler disabled",
    description: next
      ? `${name}  |  ${next.description}${!settings?.defaultPlaylist && next.exception?.type === "replace" ? "  |  date replacement" : ""}`
      : enabled ? "Configure a schedule to get started" : "Enable the scheduler in Settings to run actions",
    recurrence: next ? dashboardRecurrence(next.schedule) : "",
    timeZone,
  };
}

const validClock = value => typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
const validDate = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && localDateKey(new Date(`${value}T00:00:00`)) === value;
const dayAt = (date, offset = 0) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset);
const dashboardRecurrence = schedule => {
  if (schedule.date) return schedule.repeat === "yearly" ? "Yearly" : "Specific date";
  const days = Array.isArray(schedule.days) ? schedule.days.join(", ") : "";
  if (schedule.type === "repeat" && Number.isInteger(schedule.repeatIntervalMinutes))
    return `${days}${days ? "  ·  " : ""}Every ${schedule.repeatIntervalMinutes} minutes`;
  if (schedule.type === "random") return `${days}${days ? "  ·  " : ""}Random interval`;
  return schedule.dates?.length ? "Specific dates" : days;
};

function nextDashboardOccurrence(store, now) {
  const { settings, schedules = [], exceptions = [], announcementSchedules = [], advertisementSchedules = [],
    announcements = [], advertisements = [], randomTimes = new Map() } = store;
  const candidates = [];
  const add = (schedule, at, description, exception = null) => {
    if (at instanceof Date && Number.isFinite(at.getTime()) && at > now)
      candidates.push({ schedule, at, description, exception });
  };
  const music = nextScheduledAction(schedules, now, exceptions);
  if (music) add(music.schedule, music.at,
    music.schedule.quiet
      ? music.boundary === "start" ? "Quiet Hours begin – Pause Spotify" : "Quiet Hours end"
      : music.boundary === "start" ? "Start Spotify" : "Pause Spotify",
    music.exception);

  const quiet = schedules.filter(schedule => schedule?.quiet && schedule.enabled);
  const available = (at, schedule) => at > now &&
    !exceptions.some(item => item?.type === "skip" && item.date === localDateKey(at) && (!item.scheduleId || item.scheduleId === schedule.id)) &&
    !activeQuietSchedules(quiet, at).length;
  const enabledAnnouncementIds = new Set(announcements.filter(item => item?.enabled).map(item => item.id));
  const dayName = date => weekdayNames[date.getDay()];
  for (const schedule of announcementSchedules) {
    if (!schedule?.enabled || !Array.isArray(schedule.days) && !schedule.date) continue;
    if (schedule.date && !validDate(schedule.date)) continue;
    const today = dayAt(now);
    const anchor = schedule.date ? dayAt(new Date(`${schedule.date}T00:00:00`)) : today;
    const first = anchor > today && schedule.repeat !== "yearly" ? anchor : today;
    const horizon = schedule.date ? schedule.repeat === "yearly" ? 367 : 1 : 8;
    for (let offset = 0; offset < horizon; offset++) {
      const day = dayAt(first, offset);
      let occurs = false;
      if (schedule.date) {
        const [year, month, date] = schedule.date.split("-").map(Number);
        const anchor = new Date(year, month - 1, date);
        occurs = schedule.repeat === "yearly"
          ? day >= anchor && day.getMonth() === month - 1 && day.getDate() === date
          : localDateKey(day) === schedule.date;
      } else occurs = schedule.days.includes(dayName(day));
      if (!occurs) continue;
      const events = schedule.date
        ? [[schedule.time, schedule.announcementId, "Play announcement"]]
        : [[schedule.start, schedule.firstAnnouncementId, "Play start announcement"],
          [schedule.end, schedule.secondAnnouncementId, "Play end announcement"]];
      for (const [clock, id, description] of events) {
        if (!validClock(clock) || !enabledAnnouncementIds.has(id)) continue;
        const [hour, minute] = clock.split(":").map(Number);
        const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute);
        if (available(at, schedule)) add(schedule, at, description);
      }
    }
  }

  const enabledAdvertisementIds = new Set(advertisements.filter(item => item?.enabled).map(item => item.id));
  for (const schedule of advertisementSchedules) {
    if (!schedule?.enabled || !Array.isArray(schedule.days) || !validClock(schedule.start) || !validClock(schedule.end) ||
        !Array.isArray(schedule.advertisementIds) || !schedule.advertisementIds.some(id => enabledAdvertisementIds.has(id))) continue;
    const start = Number(schedule.start.slice(0, 2)) * 60 + Number(schedule.start.slice(3));
    const end = Number(schedule.end.slice(0, 2)) * 60 + Number(schedule.end.slice(3));
    if (end <= start) continue;
    if (schedule.type === "random") {
      const planned = randomTimes instanceof Map ? randomTimes.get(schedule.id) : randomTimes?.[schedule.id];
      const at = Number.isFinite(planned) && planned > 0 ? new Date(planned) : null;
      if (at && schedule.days.includes(dayName(at)) &&
          at.getHours() * 60 + at.getMinutes() >= start && at.getHours() * 60 + at.getMinutes() < end && available(at, schedule))
        add(schedule, at, "Play advertisement");
      continue;
    }
    const times = schedule.type === "weekly" && Array.isArray(schedule.times)
      ? schedule.times.filter(validClock).map(value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3))).sort((a, b) => a - b)
      : [];
    if (schedule.type === "repeat") {
      const interval = schedule.repeatIntervalMinutes;
      if (!Number.isInteger(interval) || interval <= 0) continue;
      for (let minute = start; minute < end; minute += interval) times.push(minute);
    }
    if (!times.length) continue;
    for (let offset = 0; offset < 14; offset++) {
      const day = dayAt(now, offset);
      if (!schedule.days.includes(dayName(day))) continue;
      for (const minute of times) {
        if (minute < start || minute >= end) continue;
        const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(minute / 60), minute % 60);
        if (available(at, schedule)) add(schedule, at, "Play advertisement");
      }
    }
  }
  candidates.sort((a, b) => a.at - b.at);
  return candidates[0] || null;
}

/** Resolve the next scheduled boundary using the computer's local zone rules. */
export function nextScheduledAction(schedules, now = new Date(), exceptions = []) {
  const candidates = [];
  for (const schedule of schedules || []) {
    if (!schedule?.enabled || !validClock(schedule.start) || !validClock(schedule.end) ||
        schedule.date && !validDate(schedule.date) || !Array.isArray(schedule.days) && !schedule.date) continue;
    const dateListHorizon = Array.isArray(schedule.dates) ? schedule.dates.reduce((max, key) => {
      if (!validDate(key)) return max;
      const offset = Math.ceil((dayAt(new Date(`${key}T00:00:00`)) - dayAt(now)) / 86400000) + 1;
      return Math.max(max, offset);
    }, 0) : 0;
    const recurrenceHorizon = schedule.date ? ((schedule.repeat || 'never') === 'yearly' ? 1462 : (schedule.repeat || 'never') === 'monthly' ? 63 : (schedule.repeat || 'never') === 'never' ? 1 : 8) : Math.max(8, dateListHorizon);
    const anchorOffset = schedule.date ? Math.max(0, Math.ceil((new Date(`${schedule.date}T00:00:00`) - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000)) : 0;
    const horizon = Math.min(36500, anchorOffset + recurrenceHorizon);
    for (let offset = schedule.end <= schedule.start ? -1 : 0; offset < horizon; offset++) {
      const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
      if (schedule.dates && !schedule.dates.includes(localDateKey(date))) continue;
      const day = weekdayNames[date.getDay()];
      if (schedule.date) {
        const [y, m, d] = schedule.date.split('-').map(Number);
        const anchor = new Date(y, m - 1, d);
        const afterAnchor = date >= anchor;
        const repeat = schedule.repeat || 'never';
        const matches = repeat === 'never' ? localDateKey(date) === schedule.date
          : repeat === 'daily' ? afterAnchor
          : repeat === 'weekly' ? afterAnchor && date.getDay() === anchor.getDay()
          : repeat === 'monthly' ? afterAnchor && date.getDate() === d
          : afterAnchor && date.getMonth() === m - 1 && date.getDate() === d;
        if (!matches) continue;
      } else if (!schedule.days.includes(day)) continue;
      const [hour, minute] = schedule.start.split(':').map(Number);
      const at = new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour, minute);
      const exception = (exceptions || []).find(item => item.date === localDateKey(at) && item.scheduleId === schedule.id)
        || exceptions.find(item => item.date === localDateKey(at) && !item.scheduleId);
      if (at > now && !(exception?.type === 'skip' && !schedule.quiet)) {
        const effective = exception?.type === 'replace' && !schedule.quiet
          ? { ...schedule, playlistId: exception.playlistId, playlistName: exception.playlistName || 'Replacement playlist' }
          : schedule;
        candidates.push({ schedule: effective, at, boundary: 'start', exception: exception || null });
      }
      const [endHour, endMinute] = schedule.end.split(':').map(Number);
      const endAt = new Date(date.getFullYear(), date.getMonth(), date.getDate() + (schedule.end <= schedule.start ? 1 : 0), endHour, endMinute);
      if (endAt > now) candidates.push({ schedule: exception?.type === 'replace' && !schedule.quiet
        ? { ...schedule, playlistId: exception.playlistId, playlistName: exception.playlistName || 'Replacement playlist' }
        : schedule, at: endAt, boundary: 'end', exception: exception || null });
    }
  }
  candidates.sort((a, b) => a.at - b.at);
  return candidates[0] || null;
}

export function localDateKey(date) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
/** Returns recurring boundaries matching this PC-local minute. */
export function scheduleBoundariesAt(schedules, now) {
  const weekdayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const today = weekdayNames[now.getDay()];
  const yesterdayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const yesterday = weekdayNames[yesterdayDate.getDay()];
  const dateKey = localDateKey(now);
  const result = [];
  const matches = (date, time, dayOffset = 0) => { const [h, m] = time.split(':').map(Number); const target = new Date(date.getFullYear(), date.getMonth(), date.getDate() + dayOffset, h, m); return target.getFullYear() === now.getFullYear() && target.getMonth() === now.getMonth() && target.getDate() === now.getDate() && target.getHours() === now.getHours() && target.getMinutes() === now.getMinutes(); };
  for (const schedule of schedules || []) {
    if (!schedule.enabled) continue;
    if (schedule.days?.includes(today) && matches(now, schedule.start)) result.push({ schedule, boundary: 'start', key: `${schedule.id}:start:${dateKey}:${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}` });
    const overnight = schedule.end <= schedule.start;
    if ((schedule.days?.includes(today) && !overnight || schedule.days?.includes(yesterday) && overnight) && matches(overnight ? yesterdayDate : now, schedule.end, overnight ? 1 : 0)) result.push({ schedule, boundary: 'end', key: `${schedule.id}:end:${dateKey}:${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}` });
  }
  return result;
}
/** Quiet intervals use the schedule's start weekday and local wall-clock boundaries. */
export function activeQuietSchedules(schedules, now) {
  const weekdayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const today = weekdayNames[now.getDay()];
  const yesterdayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const yesterday = weekdayNames[yesterdayDate.getDay()];
  return (schedules || []).filter(s => {
    if (!s?.enabled || !s.quiet || !validClock(s.start) || !validClock(s.end) || !Array.isArray(s.days)) return false;
    const overnight = s.end <= s.start;
    const inside = (date, crosses) => { const [sh, sm] = s.start.split(':').map(Number), [eh, em] = s.end.split(':').map(Number); const start = new Date(date.getFullYear(), date.getMonth(), date.getDate(), sh, sm); const end = new Date(date.getFullYear(), date.getMonth(), date.getDate() + (crosses ? 1 : 0), eh, em); return now >= start && now < end; };
    return s.days?.includes(today) && inside(now, overnight) || overnight && s.days?.includes(yesterday) && inside(yesterdayDate, true);
  });
}
