import { dashboardNextAction } from "../src/schedule.mjs";
import { activeQuietSchedules, boundariesBetween, scheduleExceptionFor, scheduledAt, type ScheduledEntry, type ScheduleException } from "./scheduler";

type DashboardStore = {
  settings: Record<string, unknown>;
  schedules: (ScheduledEntry & { playlistName?: string })[];
  exceptions: (ScheduleException & { playlistName?: string })[];
  playlists: { id: string; name: string; tracks?: number }[];
  announcements?: { id: string; enabled: boolean }[];
  advertisements?: { id: string; enabled: boolean }[];
  announcementSchedules?: any[];
  advertisementSchedules?: AdvertisementSchedule[];
};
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

export function clientUpcomingActions(store: ClientDashboardStore, assignment: Assignment, randomTimes: ReadonlyMap<string, number>, now: Date) {
  if (store.settings.schedulerEnabled !== true) return [];
  void assignment; // Dashboard visibility is independent from playback assignment.
  const action = dashboardNextAction(store.settings, store.schedules, store.exceptions, now, {
    announcementSchedules: store.announcementSchedules || [],
    advertisementSchedules: store.advertisementSchedules || [],
    announcements: store.announcements || [],
    advertisements: store.advertisements || [],
    randomTimes,
    timeZone: schedulerTimeZone(store.settings),
  });
  return action.at ? [{ title: action.title, description: action.description, at: action.at, recurrence: action.recurrence }] : [];
}

export function remoteScheduleSummary(store: DashboardStore, now = new Date(), randomTimes: ReadonlyMap<string, number> = new Map()) {
  const schedulerEnabled = store.settings.schedulerEnabled === true;
  const nextAction = dashboardNextAction(store.settings, store.schedules, store.exceptions, now, {
    announcementSchedules: store.announcementSchedules || [],
    advertisementSchedules: store.advertisementSchedules || [],
    announcements: store.announcements || [],
    advertisements: store.advertisements || [],
    randomTimes,
    timeZone: schedulerTimeZone(store.settings),
  });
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
