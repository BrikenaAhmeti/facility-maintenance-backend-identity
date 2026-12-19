export function calendarDate(date: Date) {
  return date.toISOString().slice(0, 10);
}

export function dateStart(date: string) {
  return new Date(date + 'T00:00:00.000Z');
}

export function dayAfter(date: string) {
  const next = dateStart(date);
  next.setUTCDate(next.getUTCDate() + 1);
  return next;
}

function lastDayOfMonth(date: Date) {
  const next = new Date(date);
  next.setUTCMonth(date.getUTCMonth() + 1, 0);
  return next.getUTCDate();
}

export function termEnd(anchor: Date, startsAt: Date, months: number) {
  const end = new Date(startsAt);
  end.setUTCMonth(startsAt.getUTCMonth() + months, 1);
  const lastDay = lastDayOfMonth(end);
  const anchorDay = anchor.getUTCDate();
  end.setUTCDate(anchorDay === lastDayOfMonth(anchor) ? lastDay : Math.min(anchorDay, lastDay));
  return end;
}

export function paidThrough(endsAt: Date) {
  return calendarDate(new Date(endsAt.getTime() - 1));
}
