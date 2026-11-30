import { useState } from "react";
import { Link } from "react-router-dom";
import { api, type JoinedEntry, type PlannedPortion } from "../lib/api";
import { useData } from "../lib/useData";
import { computeBudget, remaining } from "../lib/budget";
import { dayLabel, shiftDay, todayStr } from "../lib/dates";
import { formatCalories } from "../lib/units";
import { STRINGS } from "../lib/strings";
import { useUI } from "../store/ui";
import MealGrade, { type MealGradeData } from "../components/MealGrade";
import FastingCard from "../components/FastingCard";
import { AbToday } from "../components/AbMonth";
import { RateRecent } from "../components/Ratings";
import { STATUS_FILL, STATUS_TEXT } from "../components/DayImpact";
import {
  MACRO_LABELS,
  MACRO_SENSE,
  MACROS,
  entryMacro,
  macroTargets,
  standingFor,
  standingWithout,
  sumMacros,
  targetStatus,
  tracksAnyMacro,
  type DayStanding,
} from "../lib/macros";
import { pendingForDate, useQueue } from "../lib/offlineQueue";
import {
  MEAL_LABELS,
  MEALS,
  type ExerciseEntry,
  type FoodLogEntry,
  type Meal,
  type Profile,
} from "../types";
import EntrySheet from "../components/EntrySheet";
import ExerciseSheet from "../components/ExerciseSheet";
import CopyMealSheet, { copyEntries } from "../components/CopyMealSheet";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  PlusIcon,
  WarnIcon,
  XIcon,
} from "../components/Icons";

// A photo-estimated portion is a fraction of a serving — 1.6274… of a 100g
// serving. Two decimals is as much as anyone reads.
const round2 = (n: number) => Math.round(n * 100) / 100;

function mealMacros(entries: JoinedEntry[]) {
  const total = sumMacros(entries);
  return {
    protein: Math.round(total.protein),
    carbs: Math.round(total.carbs),
    fat: Math.round(total.fat),
    fiber: Math.round(total.fiber),
  };
}

/** "P 20 g · C 30 g · F 10 g", with fiber on the end once there is some. */
function macroLine(m: { protein: number; carbs: number; fat: number; fiber: number }) {
  const line = `P ${m.protein} g · C ${m.carbs} g · F ${m.fat} g`;
  return m.fiber > 0 ? `${line} · Fiber ${m.fiber} g` : line;
}

function DateNav() {
  const { date, setDate } = useUI();
  return (
    <>
      <header className="hidden items-center justify-between pb-4 lg:flex">
        <h1 className="text-2xl font-bold tracking-tight">{dayLabel(date)}</h1>
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label="Previous day"
            onClick={() => setDate(shiftDay(date, -1))}
            className="rounded-lg border border-line p-1.5 text-ink-secondary hover:bg-card"
          >
            <ChevronLeftIcon className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => setDate(todayStr())}
            disabled={date === todayStr()}
            className="rounded-lg border border-line px-3 py-1.5 text-xs font-semibold text-ink-secondary hover:bg-card disabled:opacity-40"
          >
            Today
          </button>
          <button
            type="button"
            aria-label="Next day"
            onClick={() => setDate(shiftDay(date, 1))}
            className="rounded-lg border border-line p-1.5 text-ink-secondary hover:bg-card"
          >
            <ChevronRightIcon className="h-4 w-4" />
          </button>
        </div>
      </header>

      <div className="flex items-center justify-between px-2 py-3 lg:hidden">
        <button
          type="button"
          aria-label="Previous day"
          onClick={() => setDate(shiftDay(date, -1))}
          className="rounded-full p-2 text-ink-secondary hover:bg-card"
        >
          <ChevronLeftIcon className="h-5 w-5" />
        </button>
        <button
          type="button"
          onClick={() => setDate(todayStr())}
          className="text-base font-semibold"
        >
          {dayLabel(date)}
        </button>
        <button
          type="button"
          aria-label="Next day"
          onClick={() => setDate(shiftDay(date, 1))}
          className="rounded-full p-2 text-ink-secondary hover:bg-card"
        >
          <ChevronRightIcon className="h-5 w-5" />
        </button>
      </div>
    </>
  );
}

function BudgetSummary({ budget, food }: { budget: number; food: number }) {
  const left = remaining(budget, food);
  const over = left < 0;
  const consumedPct =
    budget > 0 ? Math.min(100, (Math.max(0, food) / budget) * 100) : 0;

  const stat = (label: string, value: number) => (
    <div className="flex flex-col items-center">
      <span className="text-[11px] font-medium uppercase tracking-wide text-ink-muted">
        {label}
      </span>
      <span className="text-lg font-semibold tabular-nums">
        {formatCalories(value)}
      </span>
    </div>
  );

  return (
    <section className="mx-4 rounded-2xl border border-line bg-card p-4 shadow-sm lg:mx-0">
      <div className="flex items-center justify-between">
        {stat("Budget", budget)}
        <span className="text-ink-muted">−</span>
        {stat("Food", food)}
        <span className="text-ink-muted">=</span>
        <div className="flex flex-col items-center">
          <span className="text-[11px] font-medium uppercase tracking-wide text-ink-muted">
            Remaining
          </span>
          <span
            className={`text-lg font-bold tabular-nums ${over ? "text-over" : "text-good"}`}
          >
            {formatCalories(left)}
          </span>
        </div>
      </div>

      <div
        className="mt-4 h-2.5 overflow-hidden rounded-full bg-line"
        role="presentation"
      >
        <div
          className={`h-full rounded-full transition-all ${over ? "bg-over" : "bg-good"}`}
          style={{ width: `${over ? 100 : consumedPct}%` }}
        />
      </div>

      <p
        className={`mt-3 flex items-center gap-1.5 text-sm ${over ? "text-over" : "text-ink-secondary"}`}
      >
        {over ? (
          <WarnIcon className="h-4 w-4 shrink-0" />
        ) : (
          <CheckIcon className="h-4 w-4 shrink-0 text-good" />
        )}
        {over
          ? STRINGS.overBudget(formatCalories(-left))
          : left === 0
            ? STRINGS.onBudget
            : STRINGS.underBudget(formatCalories(left))}
      </p>
    </section>
  );
}

// A week's budget, spent so far. People eat in weeks, not days: a big Friday
// is fine if the week holds. Only shown once the week is under way.
function WeekLine({
  date,
  dailyBudget,
}: {
  date: string;
  dailyBudget: number;
}) {
  const week = useData(() => api.getWeek(date), [date]);
  if (!week) return null;

  const elapsed = week.days.filter((d) => d.date <= date).length;
  const used = week.days
    .filter((d) => d.date <= date)
    .reduce((sum, d) => sum + d.food, 0);
  if (used === 0) return null;

  const weekBudget = dailyBudget * 7;
  const left = weekBudget - used;
  const pace = elapsed > 0 ? Math.round(used / elapsed) : 0;

  return (
    <section className="mx-4 mt-3 rounded-2xl border border-line bg-card px-4 py-3 shadow-sm lg:mx-0 lg:mt-0">
      <div className="flex items-baseline justify-between text-sm">
        <h2 className="font-semibold">This week</h2>
        <span className="tabular-nums text-ink-secondary">
          {formatCalories(used)} of {formatCalories(weekBudget)}
        </span>
      </div>
      <div
        className="mt-2 h-2 overflow-hidden rounded-full bg-line"
        role="presentation"
      >
        <div
          className={`h-full rounded-full ${left < 0 ? "bg-over" : "bg-accent"}`}
          style={{ width: `${Math.min(100, (used / weekBudget) * 100)}%` }}
        />
      </div>
      <p className="mt-2 text-xs text-ink-muted">
        {left >= 0
          ? `${formatCalories(left)} left for the rest of the week · averaging ${formatCalories(pace)} a day`
          : `${formatCalories(-left)} over for the week so far · averaging ${formatCalories(pace)} a day`}
      </p>
    </section>
  );
}

// The day's macros against their targets: protein a floor to reach, carbs
// and fat ceilings to stay under. Macros come from the food behind an entry,
// or from the entry itself when it has none and they were typed with it.
// Anything that knows neither counts as nothing, so the totals are a floor,
// not a claim of completeness. With targets set the card is always there,
// because where you stand at breakfast is as much the point as at night.
function MacroBreakdown({ day }: { day: DayStanding }) {
  const { eaten, targets } = day.macros;
  const tracked = tracksAnyMacro(targets);
  if (!tracked && eaten.protein + eaten.carbs + eaten.fat + eaten.fiber === 0) return null;

  return (
    <section className="mx-4 mt-3 rounded-2xl border border-line bg-card p-4 shadow-sm lg:mx-0 lg:mt-0">
      <h2 className="text-sm font-semibold">Macros</h2>
      <ul className="mt-2 flex flex-col gap-2.5">
        {MACROS.map((macro) => {
          const grams = Math.round(eaten[macro]);
          const target = targets[macro];
          const status = target != null ? targetStatus(macro, grams, target) : null;
          const left = target != null ? target - grams : null;
          return (
            <li key={macro}>
              <div className="flex items-baseline justify-between text-sm">
                <span>{MACRO_LABELS[macro]}</span>
                <span className="tabular-nums">
                  <strong className={status ? STATUS_TEXT[status] : ""}>
                    {grams} g
                  </strong>
                  {target != null && (
                    <span className="text-ink-muted"> of {target} g</span>
                  )}
                </span>
              </div>
              {target != null && status && left != null && (
                <>
                  <div
                    className="mt-1 h-2 overflow-hidden rounded-full bg-line"
                    role="presentation"
                  >
                    <div
                      className={`h-full rounded-full transition-all ${STATUS_FILL[status]}`}
                      style={{ width: `${Math.min(100, (grams / target) * 100)}%` }}
                    />
                  </div>
                  <p className="mt-1 text-xs text-ink-muted">
                    {MACRO_SENSE[macro] === "floor"
                      ? left > 0
                        ? `${left} g to go`
                        : "Target reached"
                      : left >= 0
                        ? `${left} g left`
                        : `${-left} g over`}
                  </p>
                </>
              )}
            </li>
          );
        })}
      </ul>
      {!tracked && (
        <p className="mt-2 text-xs text-ink-muted">
          Set macro targets in Settings to see how each day measures up.
        </p>
      )}
    </section>
  );
}

function MealSection({
  meal,
  date,
  entries,
  yesterdayCount,
  grade,
  day,
  planned,
}: {
  meal: Meal;
  date: string;
  entries: JoinedEntry[];
  /** Your portions of this meal from the household plan, not yet logged. */
  planned: PlannedPortion[];
  yesterdayCount: number;
  grade?: MealGradeData | null;
  /** The whole day's standing, for measuring an edit against the rest of it. */
  day: DayStanding;
}) {
  const [open, setOpen] = useState(true);
  const [editing, setEditing] = useState<JoinedEntry | null>(null);
  const [copying, setCopying] = useState(false);
  const bump = useUI((s) => s.bump);
  const subtotal = entries.reduce((sum, e) => sum + e.caloriesCached, 0);
  const macros = mealMacros(entries);

  async function saveAsMeal() {
    const name = window.prompt("Save this meal as:", MEAL_LABELS[meal]);
    if (!name?.trim()) return;
    await api.saveMealAsTemplate(name.trim(), date, meal);
    bump();
  }

  async function copyYesterday() {
    const yesterday = shiftDay(date, -1);
    const prev = await api.getDay(yesterday, yesterday);
    await copyEntries(
      prev.entries.filter((e) => e.meal === meal),
      date,
      meal,
    );
    bump();
  }

  return (
    <section className="mx-4 mt-3 rounded-2xl border border-line bg-card shadow-sm lg:mx-0 lg:mt-0">
      <header className="flex items-center gap-2 px-4 py-3">
        <button
          type="button"
          aria-label={
            open
              ? `Collapse ${MEAL_LABELS[meal]}`
              : `Expand ${MEAL_LABELS[meal]}`
          }
          onClick={() => setOpen(!open)}
          className="text-ink-muted"
        >
          <ChevronDownIcon
            className={`h-4 w-4 transition-transform ${open ? "" : "-rotate-90"}`}
          />
        </button>
        <h2 className="font-semibold">{MEAL_LABELS[meal]}</h2>
        <MealGrade data={grade} />
        <span className="flex-1" />
        {subtotal > 0 && (
          <span className="text-sm font-medium tabular-nums text-ink-secondary">
            {formatCalories(subtotal)}
          </span>
        )}
        <Link
          to={`/add-food?meal=${meal}&date=${date}&tab=quick`}
          className="rounded-full px-2 py-1 text-xs font-semibold text-accent hover:bg-accent-soft"
        >
          Quick
        </Link>
        <Link
          to={`/add-food?meal=${meal}&date=${date}`}
          aria-label={`Add food to ${MEAL_LABELS[meal]}`}
          className="flex h-7 w-7 items-center justify-center rounded-full bg-accent-soft text-accent"
        >
          <PlusIcon className="h-4 w-4" />
        </Link>
      </header>

      {open && (
        <div className="border-t border-line">
          {entries.length > 0 && (
            <div className="border-b border-line px-4 py-2 text-xs text-ink-muted">
              {macroLine(macros)}
            </div>
          )}
          {planned.length > 0 && (
            <ul className="border-b border-line bg-surface/50">
              {planned.map((p) => (
                <li key={p.itemId} className="flex items-center gap-3 px-4 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-ink-secondary">{p.name}</p>
                    <p className="truncate text-xs text-ink-muted">
                      Planned · {round2(p.servings)} × {p.servingLabel}
                    </p>
                  </div>
                  <span className="text-sm tabular-nums text-ink-muted">{formatCalories(p.calories)}</span>
                  <button
                    type="button"
                    onClick={() => api.logPlanItem(p.itemId).then(bump)}
                    className="rounded-full bg-accent-soft px-3 py-1 text-xs font-semibold text-accent"
                  >
                    Log
                  </button>
                </li>
              ))}
            </ul>
          )}
          {entries.length === 0 && planned.length > 0 ? null : entries.length === 0 ? (
            <div className="flex items-center justify-between gap-2 px-4 py-3">
              <p className="text-sm text-ink-muted">{STRINGS.emptyMeal}</p>
              {yesterdayCount > 0 && (
                <button
                  type="button"
                  onClick={copyYesterday}
                  className="shrink-0 text-sm font-medium text-accent"
                >
                  Copy yesterday's
                </button>
              )}
            </div>
          ) : (
            <ul>
              {entries.map((e) => (
                <li
                  key={e.id}
                  className="flex items-center gap-3 border-b border-line px-4 py-2.5 last:border-b-0"
                >
                  <button
                    type="button"
                    onClick={() => setEditing(e)}
                    aria-label={`Edit ${e.food?.name ?? e.label ?? "entry"}`}
                    className="min-w-0 flex-1 text-left"
                  >
                    <p className="truncate text-sm font-medium">
                      {e.food?.name ?? e.label ?? "Deleted food"}
                      {/* An amount judged from a photograph, not weighed or
                          scanned. Marked because a guess shown like a lookup
                          is a guess wearing a lookup's authority. */}
                      {e.estimated ? (
                        <span
                          title="Estimated from a photo"
                          className="ml-1.5 rounded-full bg-warn-soft px-1.5 py-0.5 align-middle text-[10px] font-medium text-warn-deep"
                        >
                          est.
                        </span>
                      ) : null}
                    </p>
                    <p className="truncate text-xs text-ink-muted">
                      {(e as { pending?: boolean }).pending
                        ? "Waiting to sync"
                        : e.food
                          ? `${e.estimated ? "≈" : ""}${round2(e.servings)} × ${e.food.servingLabel}${e.food.brand ? ` · ${e.food.brand}` : ""}`
                          : "Calories only"}
                    </p>
                    {(() => {
                      const protein = Math.round(entryMacro(e, "protein"));
                      const carbs = Math.round(entryMacro(e, "carbs"));
                      const fat = Math.round(entryMacro(e, "fat"));
                      const fiber = Math.round(entryMacro(e, "fiber"));
                      if (protein + carbs + fat + fiber === 0) return null;
                      return (
                        <p className="truncate text-xs text-ink-muted">
                          {macroLine({ protein, carbs, fat, fiber })}
                        </p>
                      );
                    })()}
                  </button>
                  <span className="text-sm font-medium tabular-nums">
                    {formatCalories(e.caloriesCached)}
                  </span>
                  <button
                    type="button"
                    aria-label={`Remove ${e.food?.name ?? e.label ?? "entry"}`}
                    onClick={() => api.deleteLogEntry(e.id).then(bump)}
                    className="rounded-full p-1 text-ink-muted hover:bg-surface hover:text-over"
                  >
                    <XIcon className="h-4 w-4" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex border-t border-line">
            <button
              type="button"
              onClick={() => setCopying(true)}
              className="flex-1 py-2 text-xs font-medium text-accent hover:bg-surface"
            >
              Copy from another day
            </button>
            {entries.length > 0 && (
              <button
                type="button"
                onClick={saveAsMeal}
                className="flex-1 border-l border-line py-2 text-xs font-medium text-accent hover:bg-surface"
              >
                Save as a meal
              </button>
            )}
          </div>
        </div>
      )}

      {copying && (
        <CopyMealSheet
          date={date}
          meal={meal}
          onClose={() => setCopying(false)}
          onCopied={() => {
            setCopying(false);
            bump();
          }}
        />
      )}

      {editing && (
        <EntrySheet
          entry={editing}
          day={standingWithout(day, editing)}
          onClose={() => setEditing(null)}
          onChanged={() => {
            setEditing(null);
            bump();
          }}
        />
      )}
    </section>
  );
}

// Marking a day as finished changes nothing in the data — it's a line you
// draw for yourself. The strip replaces the button so the day reads as closed.
function DayDone({
  date,
  done,
  left,
}: {
  date: string;
  done: boolean;
  left: number;
}) {
  const bump = useUI((s) => s.bump);
  const toggle = (next: boolean) => api.setDayDone(date, next).then(bump);

  if (!done) {
    return (
      <button
        type="button"
        onClick={() => toggle(true)}
        className="mx-4 mt-3 mb-4 block w-[calc(100%-2rem)] lg:mx-0 lg:w-full rounded-2xl border border-line bg-card py-3 text-sm font-semibold text-ink-secondary hover:bg-surface"
      >
        I'm done logging for today
      </button>
    );
  }
  return (
    <div className="mx-4 mt-3 mb-4 flex items-center gap-2 rounded-2xl bg-good-soft px-4 py-3 lg:mx-0">
      <CheckIcon className="h-4 w-4 shrink-0 text-good" />
      <p className="flex-1 text-sm text-ink-secondary">
        Logging closed for today
        {left >= 0 ? ` — ${formatCalories(left)} calories under budget.` : "."}
      </p>
      <button
        type="button"
        onClick={() => toggle(false)}
        className="text-xs font-medium text-accent"
      >
        Reopen
      </button>
    </div>
  );
}

export default function Today({ profile }: { profile: Profile }) {
  const date = useUI((s) => s.date);
  const bump = useUI((s) => s.bump);

  const day = useData(() => api.getDay(date, shiftDay(date, -1)), [date]);
  const [editingExercise, setEditingExercise] = useState<ExerciseEntry | null>(
    null,
  );

  const queue = useQueue((s) => s.queue);
  const online = useQueue((s) => s.online);

  // Entries logged while offline aren't on the server yet, but they're real to
  // the person who logged them — show them in place, marked as not yet synced.
  const pending: JoinedEntry[] = pendingForDate(queue, date)
    .filter((w) => w.path === "/api/food-log")
    .map((w) => {
      const body = w.body as Omit<FoodLogEntry, "id"> & { id: string };
      return { ...body, id: w.id, pending: true } as JoinedEntry & {
        pending: boolean;
      };
    });

  const joined = [...(day?.entries ?? []), ...pending];
  const exercises = day?.exercises ?? [];
  const foodCalories = joined.reduce((sum, e) => sum + e.caloriesCached, 0);
  const exerciseCalories = exercises.reduce(
    (sum, e) => sum + e.caloriesBurned,
    0,
  );
  const { budget } = computeBudget(profile, date, day?.latestWeightKg);
  const yesterdayByMeal = day?.yesterdayMealCounts ?? {};
  const left = remaining(budget, foodCalories);
  const standing = standingFor(joined, budget, macroTargets(profile));

  return (
    <div className="pt-[env(safe-area-inset-top)]">
      <DateNav />

      {(!online || queue.length > 0) && (
        <p className="mx-4 mb-3 rounded-xl bg-amber/15 px-3 py-2 text-xs text-ink-secondary lg:mx-0">
          {online
            ? `Syncing ${queue.length} entr${queue.length === 1 ? "y" : "ies"} logged offline…`
            : `Offline — ${queue.length > 0 ? `${queue.length} logged here, ` : ""}everything you add is saved and sent when you're back.`}
        </p>
      )}

      <div className="lg:grid lg:grid-cols-[22rem_minmax(0,1fr)] lg:items-start lg:gap-5 lg:px-0">
        {/* The standings: pinned while you scroll the log beside them. */}
        <div className="lg:sticky lg:top-8 lg:space-y-3">
          <BudgetSummary budget={budget} food={foodCalories} />
          <WeekLine date={date} dailyBudget={budget} />
          <AbToday date={date} />
          <RateRecent date={date} />
          <MacroBreakdown day={standing} />
          {/* A fast is running now, not on the day you happen to be reading. */}
          {date === todayStr() && <FastingCard profile={profile} />}
          <div className="hidden lg:block">
            {day && <DayDone date={date} done={day.done} left={left} />}
          </div>
        </div>

        {/* The working surface. */}
        <div className="lg:space-y-3">
          {MEALS.map((meal) => (
            <MealSection
              key={meal}
              meal={meal}
              date={date}
              entries={joined.filter((e) => e.meal === meal)}
              yesterdayCount={yesterdayByMeal[meal] ?? 0}
              grade={day?.meals?.[meal]}
              day={standing}
              planned={(day?.planned ?? []).filter((p) => p.meal === meal)}
            />
          ))}

          <section className="mx-4 mt-3 mb-4 rounded-2xl border border-line bg-card shadow-sm lg:mx-0 lg:mb-0 lg:mt-0">
            <header className="flex items-center gap-2 px-4 py-3">
              <h2 className="flex-1 font-semibold">Exercise</h2>
              {exerciseCalories > 0 && (
                <span className="text-sm font-medium tabular-nums text-ink-secondary">
                  {formatCalories(exerciseCalories)} cal
                </span>
              )}
              <Link
                to={`/add-exercise?date=${date}`}
                aria-label="Add exercise"
                className="flex h-7 w-7 items-center justify-center rounded-full bg-accent-soft text-accent"
              >
                <PlusIcon className="h-4 w-4" />
              </Link>
            </header>
            <div className="border-t border-line">
              {exercises.length === 0 ? (
                <p className="px-4 py-3 text-sm text-ink-muted">
                  {STRINGS.emptyExercise}
                </p>
              ) : (
                <ul>
                  {exercises.map((e) => (
                    <li
                      key={e.id}
                      className="flex items-center gap-3 border-b border-line px-4 py-2.5 last:border-b-0"
                    >
                      <button
                        type="button"
                        onClick={() => setEditingExercise(e)}
                        aria-label={`Edit ${e.name}`}
                        className="min-w-0 flex-1 text-left"
                      >
                        <p className="truncate text-sm font-medium">{e.name}</p>
                        <p className="text-xs text-ink-muted">
                          {e.minutes} min
                        </p>
                      </button>
                      <span className="text-sm font-medium tabular-nums text-good">
                        +{formatCalories(e.caloriesBurned)}
                      </span>
                      <button
                        type="button"
                        aria-label={`Remove ${e.name}`}
                        onClick={() => api.deleteExercise(e.id).then(bump)}
                        className="rounded-full p-1 text-ink-muted hover:bg-surface hover:text-over"
                      >
                        <XIcon className="h-4 w-4" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>
        </div>
      </div>

      {editingExercise && (
        <ExerciseSheet
          entry={editingExercise}
          onClose={() => setEditingExercise(null)}
          onChanged={() => {
            setEditingExercise(null);
            bump();
          }}
        />
      )}

      <div className="lg:hidden">
        {day && <DayDone date={date} done={day.done} left={left} />}
      </div>
    </div>
  );
}
