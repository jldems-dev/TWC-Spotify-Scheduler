export function formatCalendarDate(isoDate: string): string;
export function parseCalendarDate(text: string): string | null;
export function formatSpecialHoursName(name: string): string;
export function formatClockTime(value: string): string;
export function parseClockTime(text: string): string | null;
export function formatLogDateTimes(message: string): string;
export function formatLocalDateTime(value: Date | string | number, options?: { weekday?: boolean; seconds?: boolean }): string;
