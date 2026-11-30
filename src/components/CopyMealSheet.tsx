import { useState } from 'react';
import { api, type JoinedEntry } from '../lib/api';
import { dayLabel, shiftDay } from '../lib/dates';
import { useData } from '../lib/useData';
import { formatCalories } from '../lib/units';
import { MEAL_LABELS, MEALS, type Meal } from '../types';
import Sheet from './Sheet';

/** Logs copies of some entries into a meal on a date, keeping what each knew. */
export async function copyEntries(entries: JoinedEntry[], date: string, meal: Meal) {
  await Promise.all(
    entries.map((e) =>
      api.addLogEntry({
        date,
        meal,
        foodId: e.foodId,
        servings: e.servings,
        caloriesCached: e.caloriesCached,
        label: e.label,
        proteinCached: e.proteinCached,
        carbsCached: e.carbsCached,
        fatCached: e.fatCached,
        fiberCached: e.fiberCached,
        estimated: e.estimated,
      }),
    ),
  );
}

// Pick an earlier day, then one of its meals, and log it again into this meal.
export default function CopyMealSheet({
  date,
  meal,
  onClose,
  onCopied,
}: {
  /** Where the copy goes. */
  date: string;
  meal: Meal;
  onClose: () => void;
  onCopied: () => void;
}) {
  const latest = shiftDay(date, -1);
  const [from, setFrom] = useState(latest);
  const [busy, setBusy] = useState(false);
  const day = useData(() => api.getDay(from, shiftDay(from, -1)), [from]);
  const meals = MEALS.map((m) => ({
    meal: m,
    entries: (day?.entries ?? []).filter((e) => e.meal === m),
  })).filter((m) => m.entries.length > 0);

  async function copy(entries: JoinedEntry[]) {
    setBusy(true);
    try {
      await copyEntries(entries, date, meal);
      onCopied();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet onClose={onClose}>
      <h2 className="text-lg font-semibold">Copy into {MEAL_LABELS[meal]}</h2>

      <label className="mt-3 flex items-center justify-between gap-3 text-sm text-ink-secondary">
        From
        <input
          type="date"
          value={from}
          max={latest}
          onChange={(e) => e.target.value && setFrom(e.target.value)}
          className="rounded-xl border border-line bg-card px-3 py-2 text-sm"
        />
      </label>
      <div className="mt-2 flex gap-2">
        <button
          type="button"
          onClick={() => setFrom(shiftDay(from, -1))}
          className="flex-1 rounded-lg border border-line py-1.5 text-xs font-semibold text-ink-secondary hover:bg-surface"
        >
          Earlier day
        </button>
        <button
          type="button"
          onClick={() => setFrom(shiftDay(from, 1))}
          disabled={from >= latest}
          className="flex-1 rounded-lg border border-line py-1.5 text-xs font-semibold text-ink-secondary hover:bg-surface disabled:opacity-40"
        >
          Later day
        </button>
      </div>

      <div className="mt-4">
        {!day ? (
          <p className="text-sm text-ink-muted">Loading…</p>
        ) : meals.length === 0 ? (
          <p className="text-sm text-ink-muted">Nothing logged on {dayLabel(from)}.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {meals.map(({ meal: m, entries }) => (
              <li key={m} className="rounded-xl border border-line">
                <div className="flex items-center gap-2 px-3 py-2">
                  <span className="flex-1 text-sm font-semibold">{MEAL_LABELS[m]}</span>
                  <span className="text-sm tabular-nums text-ink-secondary">
                    {formatCalories(entries.reduce((sum, e) => sum + e.caloriesCached, 0))}
                  </span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => copy(entries)}
                    className="rounded-full bg-accent-soft px-3 py-1 text-xs font-semibold text-accent disabled:opacity-40"
                  >
                    Copy
                  </button>
                </div>
                <ul className="border-t border-line px-3 py-1.5">
                  {entries.map((e) => (
                    <li key={e.id} className="flex justify-between gap-2 py-0.5 text-xs text-ink-muted">
                      <span className="truncate">{e.food?.name ?? e.label ?? 'Deleted food'}</span>
                      <span className="tabular-nums">{formatCalories(e.caloriesCached)}</span>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Sheet>
  );
}
