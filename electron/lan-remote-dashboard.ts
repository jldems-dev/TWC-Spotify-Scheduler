import { dashboardNextAction, formatLocalDateTime, localDateKey, nextScheduledAction } from "../src/schedule.mjs";
import { formatSpecialHoursName } from "../remote-client/date-format.mjs";
import { activeQuietSchedules, boundariesBetween, scheduleExceptionFor, scheduledAt, type ScheduledEntry, type ScheduleException } from "./scheduler";

type DashboardStore = {
  settings: Record<string, unknown>;
  schedules: (ScheduledEntry & { playlistName?: string })[];
  exceptions: (ScheduleException & { playlistName?: string })[];
  playlists: { id: string; name: string; tracks?: number }[];
};
import { announcementOccursOn } from "./announcement-service";
import type { AdvertisementSchedule } from "./advertisement-schedule";
import { schedulerTimeZone, synchronizedExceptions, type Assignment } from "./client-sync";

type ClientDashboardStore = DashboardStore & {
  announcements: { id: string; enabled: boolean }[];
  advertisements: { id: string; enabled: boolean }[];
  announcementSchedules: any[];
  advertisementSchedules: AdvertisementSchedule[];
};
export type UpcomingAction = { title: string; description: string; at: string; recurrence: string };
type Activity = { announcement: boolean; advertisement: boolean; blocked: boolean };
const name = (value: unknown) => typeof value === "string" ? value.slice(0, 200) : "";
const dayAt = (date: Date, offset = 0) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset);

export function remotePlaybackBlock(activity: Activity, quiet: boolean) {
  if (activity.announcement && activity.advertisement) return "Announcement and advertisement playing. Spotify controls are temporarily disabled.";
  if (activity.announcement) return "Announcement playing. Spotify controls are temporarily disabled.";
  if (activity.advertisement) return "Advertisement playing. Spotify controls are temporarily disabled.";
  if (activity.blocked) return "Spotify controls are unavailable during the scheduled announcement window.";
  return quiet ? "Spotify controls are unavailable during Quiet Hours." : null;
}

const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const clockMinute = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
const dateAt = (day: Date, minute: number) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, minute);
const recurrence = (schedule: { days?: string[]; dates?: string[]; date?: string; repeat?: string }) => {
  if (schedule.date) {
    const day = weekdays[new Date(schedule.date + "T00:00:00").getDay()];
    return { daily: "Daily", weekly: day ? "Weekly on " + day : "Weekly", monthly: "Monthly", yearly: "Yearly" }[schedule.repeat ?? ""] ?? "Specific date";
  }
  if (schedule.dates?.length) return "Specific dates";
  return schedule.days?.join(", ") ?? "";
};

export function clientUpcomingActions(store: ClientDashboardStore, assignment: Assignment, randomTimes: ReadonlyMap<string, number>, now: Date) {
  if (store.settings.schedulerEnabled !== true) return [];
  const actions: UpcomingAction[] = [];
  const project = (schedule: { name: string; days?: string[]; date?: string; repeat?: string }, at: Date, action: string) => ({
    title: formatLocalDateTime(at), description: formatSpecialHoursName(name(schedule.name)) + "  |  " + action, at: at.toISOString(), recurrence: recurrence(schedule),
  });
  const music = nextScheduledAction(store.schedules, now, store.exceptions);
  if (music) {
    const action = music.schedule.quiet
      ? music.boundary === "start" ? "Quiet Hours begin ? Pause Spotify" : "Quiet Hours end"
      : music.boundary === "start" ? "Start Spotify" : "Pause Spotify";
    actions.push(project(music.schedule, music.at, action +
      (!store.settings.defaultPlaylist && music.exception?.type === "replace" ? "  |  date replacement" : "")));
  }

  const quiet = store.schedules.filter(schedule => schedule.quiet);
  const holidays = new Set(store.exceptions.filter(item => item.type === "skip" && !item.scheduleId).map(item => item.date));
  const available = (at: Date) => at > now && !holidays.has(localDateKey(at)) && !activeQuietSchedules(quiet, at).length;
  const enabledAnnouncements = new Set(store.announcements.filter(item => item.enabled).map(item => item.id));
  const enabledAdvertisements = new Set(store.advertisements.filter(item => item.enabled).map(item => item.id));
  let announcement: UpcomingAction | undefined;
  for (const schedule of store.announcementSchedules) {
    if (!schedule.enabled || !assignment.announcements.includes(schedule.id)) continue;
    const anchor = schedule.date ? new Date(schedule.date + "T00:00:00") : dayAt(now);
    const first = anchor > now ? anchor : dayAt(now);
    const horizon = schedule.date ? schedule.repeat === "yearly" ? 3654 : 1 : 14;
    for (let offset = 0; offset < horizon; offset++) {
      const day = dayAt(first, offset);
      if (announcement && day.toISOString() >= announcement.at) break;
      if (!announcementOccursOn(schedule, day)) continue;
      const candidates: [string, string, string][] = schedule.date
        ? [[schedule.time, schedule.announcementId, "Play announcement"]]
        : [[schedule.start, schedule.firstAnnouncementId, "Play start announcement"],
          [schedule.end, schedule.secondAnnouncementId, "Play end announcement"]];
      for (const [clock, id, action] of candidates) {
        if (!enabledAnnouncements.has(id) || !clock) continue;
        const at = dateAt(day, clockMinute(clock));
        if (available(at) && (!announcement || at.toISOString() < announcement.at)) announcement = project(schedule, at, action);
      }
    }
  }
  if (announcement) actions.push(announcement);

  let advertisement: UpcomingAction | undefined;
  for (const schedule of store.advertisementSchedules) {
    if (!schedule.enabled || !assignment.advertisements.includes(schedule.id) ||
        !schedule.advertisementIds.some(id => enabledAdvertisements.has(id))) continue;
    let next: Date | undefined;
    const start = clockMinute(schedule.start), end = clockMinute(schedule.end);
    if (schedule.type === "random") {
      const planned = randomTimes.get(schedule.id);
      if (planned) {
        const at = new Date(planned);
        const minute = at.getHours() * 60 + at.getMinutes();
        if (schedule.days.includes(weekdays[at.getDay()]) && minute >= start && minute < end && available(at)) next = at;
      }
    } else {
      const times = schedule.type === "weekly" ? schedule.times.map(clockMinute).sort((a, b) => a - b) : [];
      if (schedule.type === "repeat") {
        const interval = schedule.repeatIntervalMinutes ?? 0;
        if (interval <= 0) continue;
        for (let minute = start; minute < end; minute += interval) times.push(minute);
      }
      for (let offset = 0; offset < 14 && !next; offset++) {
        const day = dayAt(now, offset);
        if (schedule.days.includes(weekdays[day.getDay()])) next = times.map(minute => dateAt(day, minute)).find(available);
      }
    }
    if (next && (!advertisement || next.toISOString() < advertisement.at)) advertisement = project(schedule, next, "Play advertisement");
  }
  if (advertisement) actions.push(advertisement);
  return actions.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(0, 1);
}

export function remoteScheduleSummary(store: DashboardStore, now = new Date()) {
  const schedulerEnabled = store.settings.schedulerEnabled === true;
  const nextAction = dashboardNextAction(store.settings, store.schedules, store.exceptions, now);
  const defaultList = store.playlists.find(item => item.id === store.settings.defaultPlaylist);
  const playlistName = (id: unknown) => name(store.playlists.find(item => item.id === id)?.name);
  const today = dayAt(now);
  const tomorrow = dayAt(now, 1);
  const timeZone = schedulerTimeZone(store.settings);
  const dateParts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now).map(({ type, value }) => [type, value]));
  const todayKey = `${dateParts.year}-${dateParts.month}-${dateParts.day}`;
  const todayExceptions = synchronizedExceptions(store.exceptions.filter(item => item.date === todayKey), store.playlists)
    .map(item => ({ type: item.type, playlistName: name(item.playlistName), label: name(item.label) }));
  const todayPlaylists = new Set<string>();
  if (schedulerEnabled) {
    const music = store.schedules.filter(schedule => !schedule.quiet);
    const events = boundariesBetween(music, new Date(dayAt(today, -1).getTime() - 1), new Date(tomorrow.getTime() - 1));
    const carried = new Set(events.filter(({ schedule, boundary, key }) =>
      boundary === "end" && schedule.end <= schedule.start && scheduledAt(key, now) > today &&
      scheduledAt(key, now) < tomorrow).map(({ schedule }) => schedule.id));
    for (const event of events.sort((a, b) => Number(scheduledAt(a.key, now)) - Number(scheduledAt(b.key, now)))) {
      if (event.boundary !== "start" || (scheduledAt(event.key, now) < today && !carried.has(event.schedule.id))) continue;
      const exception = scheduleExceptionFor(event, store.exceptions);
      if (exception?.type === "skip") continue;
      const replacement = exception?.type === "replace" && exception.playlistId;
      const title = store.settings.defaultPlaylist
        ? playlistName(store.settings.defaultPlaylist) || "Configured playlist unavailable"
        : replacement ? playlistName(replacement) || name(exception.playlistName)
        : playlistName(event.schedule.playlistId) || name((event.schedule as DashboardStore["schedules"][number]).playlistName);
      if (title) todayPlaylists.add(title);
    }
  }
  const defaultPlaylist = defaultList ? name(defaultList.name) : null;
  const scheduledPlaylists = [...todayPlaylists].slice(0, 30);
  const replacements = [...new Set(todayExceptions.filter(item => item.type === "replace")
    .map(item => item.playlistName || "Selected playlist"))];
  const skips = todayExceptions.some(item => item.type === "skip");
  const todayPlaylist = {
    title: replacements.join(", ") || (skips ? "Skip scheduled playback"
      : scheduledPlaylists.join(", ") || defaultPlaylist || "No playlist assigned"),
    detail: !todayExceptions.length ? "No exception set"
      : replacements.length && skips ? "Date exceptions · Replacement and skip"
      : replacements.length ? "Date exception · Replacement playlist" : "Date exception",
  };
  return {
    schedulerEnabled,
    quiet: schedulerEnabled && activeQuietSchedules(store.schedules, now).length > 0,
    nextAction,
    defaultPlaylistTracks: defaultList?.tracks ?? null,
    timeZone,
    defaultPlaylist,
    todayPlaylists: scheduledPlaylists,
    todayExceptions,
    todayPlaylist,
  };
}
