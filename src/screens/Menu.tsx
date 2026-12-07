import { PICNIC_ENABLED } from "../lib/features";
import { Link } from "react-router-dom";
import {
  BasketIcon,
  BookIcon,
  CalendarIcon,
  ChatIcon,
  ChevronRightIcon,
  ChipIcon,
  ClockIcon,
  GradeIcon,
  ListIcon,
  MoreIcon,
  TagIcon,
} from "../components/Icons";

// The rest of the app, for phones. On a wide screen these sit in the sidebar;
// on a narrow one there is no room for them in a five-tab bar, so they live
// one tap away here rather than being buried inside a settings page.

const ALL_ITEMS = [
  {
    to: "/fasting",
    label: "Fasting",
    hint: "The clock, your goal, and past fasts",
    icon: ClockIcon,
  },
  {
    to: "/foods",
    label: "Foods",
    hint: "The food database, and the ones you added",
    icon: ListIcon,
  },
  {
    to: "/assistant",
    label: "Assistant",
    hint: PICNIC_ENABLED ? "Ask about meals, plans and groceries" : "Ask about meals and food",
    icon: ChatIcon,
  },
  {
    to: "/plan",
    label: "Plan",
    hint: "The week’s meals, and the shopping list",
    icon: CalendarIcon,
  },
  {
    to: "/picnic",
    label: "Picnic",
    hint: "Search groceries, and your cart",
    icon: BasketIcon,
  },
  {
    to: "/prices",
    label: "Prices",
    hint: "What groceries cost over time, and spending",
    icon: TagIcon,
  },
  {
    to: "/nutri-score",
    label: "Nutri-Score",
    hint: "Common foods by grade, and what decides it",
    icon: GradeIcon,
  },
  {
    to: "/recipes",
    label: "Recipes",
    hint: "Recipes, and what a serving of each comes to",
    icon: BookIcon,
  },
  {
    to: "/settings",
    label: "Settings",
    hint: "Profile, goals, reminders, your data",
    icon: MoreIcon,
  },
  {
    to: "/ai-usage",
    label: "AI usage",
    hint: "Photo reads, what they cost, what failed",
    icon: ChipIcon,
  },
];

const ITEMS = PICNIC_ENABLED
  ? ALL_ITEMS
  : ALL_ITEMS.filter((i) => !["/plan", "/picnic", "/prices"].includes(i.to));

export default function Menu() {
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-2 px-4 py-4">
      <h1 className="mb-1 text-xl font-semibold">More</h1>
      {ITEMS.map(({ to, label, hint, icon: Icon }) => (
        <Link
          key={to}
          to={to}
          className="flex items-center gap-3 rounded-2xl border border-line bg-card p-4 shadow-sm"
        >
          <Icon className="h-5 w-5 text-accent" />
          <span className="min-w-0 flex-1">
            <span className="block font-medium">{label}</span>
            <span className="block truncate text-xs text-ink-muted">
              {hint}
            </span>
          </span>
          <ChevronRightIcon className="h-5 w-5 text-ink-muted" />
        </Link>
      ))}
    </div>
  );
}
