import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZipArchive } from 'archiver';
import compression from 'compression';
import { barcodeVariants } from './lib/barcode.mjs';
import { per100FromServing } from './lib/foodSchema.mjs';
import { matchFood, searchFoods, searchFoodsTiered } from './lib/foodSearch.mjs';
import { gradeMeal, nutriScore, processingForMeal } from './lib/nutriScore.mjs';
import { abMonth, AbError, clearGoal, createAbTables, goalFor, setGoal } from './lib/abMonth.mjs';
import { createRatingTables, rate, RatingError, ratingsOf, toRate } from './lib/ratings.mjs';
import { picnicHome } from './lib/picnicHome.mjs';
import { trackingOf } from './lib/picnicTracking.mjs';
import {
  backfillPrices,
  createPriceTables,
  dayOf,
  pricesFromDelivery,
  pricesFromSearch,
  pricesFromSearchPage,
  recordPrices,
} from './lib/priceHistory.mjs';
import { priceOverview, productPrices } from './lib/priceInsights.mjs';
import { createPicnicReminders, createPicnicReminderTables, reminderFor, setReminder } from './lib/picnicReminder.mjs';
import { cachedCost, costRecipe, createRecipeCostTables } from './lib/recipeCost.mjs';
import {
  authenticate,
  countUsers,
  createUsersTable,
  findUser,
  listUsers,
  setPassword,
  USER_TABLES,
} from './lib/users.mjs';
import { createVisionProvider, VisionError } from './lib/vision.mjs';
import {
  createLabelExtractHandler,
  createLabelValidateHandler,
} from './lib/labelRoute.mjs';
import { createMealEstimateHandler } from './lib/mealRoute.mjs';
import {
  createMealFeedbackHandler,
  createMealPhotoTables,
  scrubVisionRequestsForUser,
  validateMealPhotoLogLink,
} from './lib/mealFeedback.mjs';
import {
  createRecipeFromPhotoHandler,
  createRecipeFromUrlHandler,
  createRecipePriceHandler,
  createRecipeRoutes,
} from './lib/recipeRoute.mjs';
import { createRecipeTables } from './lib/recipeStore.mjs';
import { createRecipeSiteTables, createRecipeSites, SiteError } from './lib/recipeSites.mjs';
import { fetchPage } from './lib/recipeImport.mjs';
import { createAssistant, createAssistantTables } from './lib/assistant.mjs';
import { createChatModel } from './lib/geminiChat.mjs';
import { ToolError } from './lib/assistantTools.mjs';
import { createPicnic, PicnicError } from './lib/picnic.mjs';
import { PICNIC_ENABLED } from './lib/features.mjs';
import { picnicFood } from './lib/picnicNutrition.mjs';
import {
  cartAdditions,
  clearChoice,
  createPicnicShoppingTables,
  createSuggester,
  mapLimited,
  productFrom,
  setChoice,
  withProducts,
} from './lib/picnicShopping.mjs';
import {
  cancelPayment,
  checkoutState,
  confirm as confirmCheckout,
  createCheckoutTables,
  pay as payCheckout,
  returnUrlFor,
  startCheckout,
} from './lib/picnicCheckout.mjs';
import { createHistoryTables, pastOrders, syncHistory, usuals } from './lib/picnicHistory.mjs';
import { createSwapChecker, createSwapTables } from './lib/picnicSwaps.mjs';
import { lessWaste } from './lib/lessWaste.mjs';
import { createDealFinder } from './lib/picnicDeals.mjs';
import { createLazyOrder, OrderError } from './lib/lazyOrder.mjs';
import { createRecipeFinder } from './lib/recipeFinder.mjs';
import {
  addItem as addPlanItem,
  createMealPlanTables,
  listPlan,
  logItem as logPlanItem,
  plannedFor,
  PlanError,
  recipeShoppingList,
  removeItem as removePlanItem,
  setChecked,
  shoppingList,
  updateItem as updatePlanItem,
} from './lib/mealPlan.mjs';
import { createVisionExtractHandler } from './lib/visionRoute.mjs';
import { createVisionUsageHandler } from './lib/visionUsage.mjs';
import webpush from 'web-push';
import Database from 'better-sqlite3';
import express from 'express';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = process.env.SQLITE_PATH ?? path.join(__dirname, 'dev.db');
const PORT = Number(process.env.PORT ?? 8080);

// ——— database ———

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
// A food's Nutri-Score from its per-100g figures, callable from SQL so the food
// database can be filtered and sorted by grade without storing a second copy
// that would go stale when the nutrients are edited.
db.function(
  'nutri_grade',
  { deterministic: true },
  (kcal100, sugar100, satFat100, sodiumMg100, fiber100, protein100, fruitVeg, basis) =>
    nutriScore({ kcal100, sugar100, satFat100, sodiumMg100, fiber100, protein100, fruitVeg, basis })
      ?.grade ?? null,
);

db.exec(`
CREATE TABLE IF NOT EXISTS profile (
  id TEXT PRIMARY KEY, sex TEXT NOT NULL, birthDate TEXT NOT NULL,
  heightCm REAL NOT NULL, startWeightKg REAL NOT NULL, goalWeightKg REAL NOT NULL,
  activityLevel TEXT NOT NULL, weeklyRateKg REAL NOT NULL, units TEXT NOT NULL,
  createdAt TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS foods (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, brand TEXT, barcode TEXT,
  servingLabel TEXT NOT NULL, servingGrams REAL, caloriesPerServing REAL NOT NULL,
  protein REAL, carbs REAL, fat REAL, source TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_foods_barcode ON foods(barcode);
-- foodId is null for quick-add entries (calories typed straight into a meal);
-- label names those, and preserves the name of a food that is later deleted.
CREATE TABLE IF NOT EXISTS food_log (
  id TEXT PRIMARY KEY, date TEXT NOT NULL, meal TEXT NOT NULL, foodId TEXT,
  servings REAL NOT NULL, caloriesCached REAL NOT NULL, label TEXT,
  mealPhotoRunId TEXT, mealPhotoItemId TEXT
);
CREATE INDEX IF NOT EXISTS idx_log_date ON food_log(date);
CREATE TABLE IF NOT EXISTS exercise_log (
  id TEXT PRIMARY KEY, date TEXT NOT NULL, name TEXT NOT NULL,
  minutes REAL NOT NULL, caloriesBurned REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ex_date ON exercise_log(date);
CREATE TABLE IF NOT EXISTS weights (
  id TEXT PRIMARY KEY, date TEXT NOT NULL UNIQUE, weightKg REAL NOT NULL
);
-- One row per day the user declared logging finished. Purely a marker.
CREATE TABLE IF NOT EXISTS day_done (
  date TEXT PRIMARY KEY, completedAt TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS photos (
  id TEXT PRIMARY KEY, date TEXT NOT NULL, createdAt TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_photos_date ON photos(date);
-- A saved meal: a named bundle of items logged together in one tap.
CREATE TABLE IF NOT EXISTS meal_templates (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, createdAt TEXT NOT NULL
);
-- Items mirror food_log: a food reference, or a label-only calorie amount.
CREATE TABLE IF NOT EXISTS meal_template_items (
  id TEXT PRIMARY KEY, templateId TEXT NOT NULL, foodId TEXT, servings REAL NOT NULL,
  caloriesCached REAL NOT NULL, label TEXT, position INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tpl_items ON meal_template_items(templateId);
CREATE TABLE IF NOT EXISTS measurements (
  id TEXT PRIMARY KEY, date TEXT NOT NULL, site TEXT NOT NULL, valueCm REAL NOT NULL,
  UNIQUE(date, site)
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, createdAt TEXT NOT NULL
);
-- A fast is a stretch of clock time, stored as two instants rather than as
-- dates. It is not derived from the food log: eating from 8pm to 1am is one
-- window, and a fast worked out from meal times would read the 1am plate as
-- the next day's first meal and start counting from the wrong place. endedAt
-- is null exactly while the fast is running.
CREATE TABLE IF NOT EXISTS fasts (
  id TEXT PRIMARY KEY, startedAt TEXT NOT NULL, endedAt TEXT, goalHours REAL
);
CREATE INDEX IF NOT EXISTS idx_fasts_started ON fasts(startedAt);
`);

createUsersTable(db);
createRecipeTables(db);
createAbTables(db);
createRatingTables(db);
createPicnicReminderTables(db);
createRecipeCostTables(db);
createRecipeSiteTables(db);

// Columns added after the first release. SQLite only supports ADD COLUMN, which
// is all these need — every one is nullable or defaulted.
function ensureColumns(table, columns) {
  const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  for (const [name, type] of Object.entries(columns)) {
    if (!have.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
}

// ——— canonical nutrition schema ———
//
// The original foods table stored one serving and its calories, which is what
// the app logs against. Everything downstream of a photo needs the opposite:
// nutrition per 100g, so an estimated portion in grams can be turned into
// numbers. Both now live on the row — per-100g is the canonical form, the
// per-serving fields stay as the logging surface and are derived from it.
ensureColumns('foods', {
  // Where the number came from, so any figure can be traced back.
  sourceId: 'TEXT',
  // 'g' for solids, 'ml' for liquids — per-100 values are per 100 of this.
  basis: "TEXT NOT NULL DEFAULT 'g'",
  kcal100: 'REAL',
  protein100: 'REAL',
  carbs100: 'REAL',
  fat100: 'REAL',
  fiber100: 'REAL',
  sugar100: 'REAL',
  satFat100: 'REAL',
  sodiumMg100: 'REAL',
  updatedAt: 'TEXT',
});

db.exec(`
-- A food can have several ways of being eaten: "1 medium (182g)", "1 cup",
-- "100 g". The photo path estimates grams; people think in the others.
CREATE TABLE IF NOT EXISTS food_servings (
  id TEXT PRIMARY KEY, foodId TEXT NOT NULL, label TEXT NOT NULL,
  grams REAL NOT NULL, isDefault INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_servings_food ON food_servings(foodId);
CREATE INDEX IF NOT EXISTS idx_foods_source ON foods(source, sourceId);

-- Every call to a vision model, kept whether it succeeded or not. Without a
-- record of which model and which prompt produced which answer, "is the new
-- one better?" can only be answered by guessing, and never retroactively.
-- The image itself is not stored — only its hash, which is enough to tell
-- whether two calls were about the same photo.
CREATE TABLE IF NOT EXISTS vision_requests (
  id TEXT PRIMARY KEY, createdAt TEXT NOT NULL, task TEXT NOT NULL,
  promptVersion TEXT NOT NULL, model TEXT NOT NULL, imageHash TEXT NOT NULL,
  imageBytes INTEGER NOT NULL, status TEXT NOT NULL, errorCode TEXT,
  latencyMs INTEGER, inputTokens INTEGER, outputTokens INTEGER, totalTokens INTEGER,
  responseJson TEXT, userId TEXT, mealPhotoRunId TEXT
);
CREATE INDEX IF NOT EXISTS idx_vision_created ON vision_requests(createdAt);

-- Search index over the foods table. External-content FTS5: the index holds no
-- copy of the data, just the terms, so it stays small on a 1GB volume.
-- Porter stemming, not plain unicode61: the index would otherwise store
-- "beans" while a query for "black beans" normalises to "bean", matching only
-- rows containing the literal singular — which is how "black beans" found
-- "black bean soup" instead of "Beans, black, cooked".
CREATE VIRTUAL TABLE IF NOT EXISTS foods_fts USING fts5(
  name, brand, content='foods', content_rowid='rowid', tokenize='porter unicode61'
);
`);

createMealPhotoTables(db);
ensureColumns('vision_requests', { userId: 'TEXT', mealPhotoRunId: 'TEXT' });
// Rows created before request ownership existed cannot be assigned safely.
// Retain their anonymous usage metadata, but discard hashes and model output.
db.prepare(`UPDATE vision_requests SET imageHash = '', responseJson = NULL
  WHERE userId IS NULL AND (imageHash != '' OR responseJson IS NOT NULL)`).run();
db.exec('CREATE INDEX IF NOT EXISTS idx_vision_user ON vision_requests(userId)');
db.exec('CREATE INDEX IF NOT EXISTS idx_vision_meal_run ON vision_requests(mealPhotoRunId)');

// Whether the index has been populated can't be read from the index itself:
// on an external-content table COUNT(*) counts the *content* table, so it
// reports "full" while the index is empty — and the update trigger then tries
// to delete terms that were never written, which SQLite reports as a malformed
// image. A marker row records the build instead.
db.exec('CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
const FTS_VERSION = '2'; // bumped when the tokenizer changed
const ftsBuilt = db.prepare("SELECT value FROM schema_meta WHERE key = 'foods_fts'").get()?.value;
if (ftsBuilt !== FTS_VERSION) {
  db.exec("INSERT INTO foods_fts(foods_fts) VALUES('rebuild')");
  db.prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('foods_fts', ?)").run(FTS_VERSION);
}

// Triggers go on after the rebuild, so nothing fires against a half-built index.
db.exec(`
CREATE TRIGGER IF NOT EXISTS foods_fts_insert AFTER INSERT ON foods BEGIN
  INSERT INTO foods_fts(rowid, name, brand) VALUES (new.rowid, new.name, new.brand);
END;
CREATE TRIGGER IF NOT EXISTS foods_fts_delete AFTER DELETE ON foods BEGIN
  INSERT INTO foods_fts(foods_fts, rowid, name, brand) VALUES('delete', old.rowid, old.name, old.brand);
END;
CREATE TRIGGER IF NOT EXISTS foods_fts_update AFTER UPDATE ON foods BEGIN
  INSERT INTO foods_fts(foods_fts, rowid, name, brand) VALUES('delete', old.rowid, old.name, old.brand);
  INSERT INTO foods_fts(rowid, name, brand) VALUES (new.rowid, new.name, new.brand);
END;
`);

// Existing rows predate the canonical schema. Where a serving weight is known,
// per-100g follows by division; where it isn't, the row stays per-serving only
// and is excluded from gram-based estimation rather than guessed at.
const needsBackfill = db
  .prepare('SELECT * FROM foods WHERE kcal100 IS NULL AND servingGrams > 0')
  .all();
if (needsBackfill.length > 0) {
  const update = db.prepare(
    `UPDATE foods SET kcal100 = @kcal100, protein100 = @protein100, carbs100 = @carbs100,
     fat100 = @fat100, sourceId = COALESCE(sourceId, @sourceId), updatedAt = @updatedAt WHERE id = @id`,
  );
  db.transaction(() => {
    for (const row of needsBackfill) {
      const per100 = per100FromServing(row);
      if (!per100) continue;
      update.run({
        ...per100,
        id: row.id,
        sourceId: row.barcode ?? null,
        updatedAt: new Date().toISOString(),
      });
    }
  })();
  console.log(`Backfilled per-100g nutrition for ${needsBackfill.length} foods`);
}

// Migration: older databases have food_log without `label` and with a NOT NULL
// foodId. SQLite can't relax NOT NULL in place, so rebuild the table once. This
// runs before every food_log column migration below, because the rebuild copies
// the columns it names and nothing else.
const logColumns = db.prepare('PRAGMA table_info(food_log)').all().map((c) => c.name);
if (!logColumns.includes('label')) {
  db.exec(`
    BEGIN;
    ALTER TABLE food_log RENAME TO food_log_old;
    CREATE TABLE food_log (
      id TEXT PRIMARY KEY, date TEXT NOT NULL, meal TEXT NOT NULL, foodId TEXT,
      servings REAL NOT NULL, caloriesCached REAL NOT NULL, label TEXT
    );
    INSERT INTO food_log (id, date, meal, foodId, servings, caloriesCached)
      SELECT id, date, meal, foodId, servings, caloriesCached FROM food_log_old;
    DROP TABLE food_log_old;
    CREATE INDEX IF NOT EXISTS idx_log_date ON food_log(date);
    COMMIT;
  `);
  console.log('Migrated food_log for quick-add entries');
}

// An entry from a photographed plate is an estimate; one from a barcode is a
// lookup. The day's list says which, because presenting them alike would give
// a guess the authority of a measurement.
ensureColumns('food_log', { estimated: 'INTEGER NOT NULL DEFAULT 0' });
ensureColumns('food_log', { mealPhotoRunId: 'TEXT', mealPhotoItemId: 'TEXT' });
db.exec('CREATE INDEX IF NOT EXISTS idx_food_log_meal_run ON food_log(mealPhotoRunId)');

// Macros for entries with no food behind them: grams for the whole entry, not
// per serving. Null means unknown, which is not the same as zero — a quick add
// left blank must not count as 0 g of protein against the day's total.
const ENTRY_MACROS = { proteinCached: 'REAL', carbsCached: 'REAL', fatCached: 'REAL', fiberCached: 'REAL' };
ensureColumns('food_log', ENTRY_MACROS);
// The planned meal an entry was logged from, so the plan knows it was eaten.
ensureColumns('food_log', { planItemId: 'TEXT' });
ensureColumns('meal_template_items', ENTRY_MACROS);

// Three tables were unique on a date alone, which is right for one person and
// wrong for several: your weigh-in on Tuesday would collide with mine. SQLite
// can't alter a constraint, so the table is rebuilt with the user in the key.
function widenKey(table, hasOldKey, create, columns) {
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table)?.sql;
  if (!sql || !hasOldKey(sql)) return;
  db.exec(`
    BEGIN;
    ALTER TABLE ${table} RENAME TO ${table}_old;
    ${create}
    INSERT INTO ${table} (${columns}) SELECT ${columns} FROM ${table}_old;
    DROP TABLE ${table}_old;
    COMMIT;
  `);
  console.log(`Rebuilt ${table} so it is per-user`);
}

// ——— whose data is this ———
//
// Every personal table carries the user it belongs to, and every query that
// reads one filters by it. Rows written before there were accounts have no
// owner and are visible to nobody — there is no sensible person to give them
// to, and guessing would hand one user another's history.
createMealPlanTables(db);
createAssistantTables(db);
for (const table of USER_TABLES) ensureColumns(table, { userId: 'TEXT' });

widenKey(
  'weights',
  (sql) => /date TEXT NOT NULL UNIQUE/.test(sql),
  `CREATE TABLE weights (
     id TEXT PRIMARY KEY, date TEXT NOT NULL, weightKg REAL NOT NULL, userId TEXT,
     UNIQUE(date, userId)
   );`,
  'id, date, weightKg, userId',
);
widenKey(
  'day_done',
  (sql) => /date TEXT PRIMARY KEY/.test(sql),
  `CREATE TABLE day_done (
     date TEXT NOT NULL, completedAt TEXT NOT NULL, userId TEXT,
     PRIMARY KEY (date, userId)
   );`,
  'date, completedAt, userId',
);
widenKey(
  'measurements',
  (sql) => /UNIQUE\(date, site\)/.test(sql),
  `CREATE TABLE measurements (
     id TEXT PRIMARY KEY, date TEXT NOT NULL, site TEXT NOT NULL, valueCm REAL NOT NULL,
     userId TEXT, UNIQUE(date, site, userId)
   );`,
  'id, date, site, valueCm, userId',
);
// Foods are shared reference data except where someone made one: a food you
// typed in is yours, but a food with a barcode belongs to the barcode, so the
// next person to scan that packet finds it.
ensureColumns('foods', { ownerId: 'TEXT' });
// The published Nutri-Score grade and NOVA processing group, where a source
// states them. Foods without one are graded from their nutrients instead.
ensureColumns('foods', { nutriGrade: 'TEXT', nova: 'INTEGER', fruitVeg: 'INTEGER' });
db.exec('CREATE INDEX IF NOT EXISTS idx_foods_owner ON foods(ownerId)');
for (const table of USER_TABLES) {
  db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_user ON ${table}(userId)`);
}
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_food_log_meal_item
  ON food_log(userId, mealPhotoRunId, mealPhotoItemId)
  WHERE mealPhotoRunId IS NOT NULL AND mealPhotoItemId IS NOT NULL`);

ensureColumns('profile', {
  proteinTargetG: 'REAL',
  // Daily carbohydrate and fat targets in grams; null means not tracked.
  carbsTargetG: 'REAL',
  fatTargetG: 'REAL',
  fiberTargetG: 'REAL',
  // 'formula' (Mifflin-St Jeor) or 'measured' (from logged intake vs weight trend)
  budgetSource: "TEXT NOT NULL DEFAULT 'formula'",
  measuredTdee: 'REAL',
  reminderHour: 'INTEGER',
  timezone: 'TEXT',
  // The length the next fast starts out aiming for. Null means no target.
  fastGoalHours: 'REAL',
});

// Progress photos live next to the database — on Fly that's the persistent
// volume, so they survive deploys like everything else.
const PHOTOS_DIR = process.env.PHOTOS_PATH ?? path.join(path.dirname(DB_PATH), 'photos');
fs.mkdirSync(PHOTOS_DIR, { recursive: true });

const seedCount = db.prepare("SELECT COUNT(*) AS c FROM foods WHERE source = 'seed'").get().c;

// The curated foods gained sugar, saturated fat, sodium and a fruit share when
// grading arrived. Seeding only runs on an empty database, so a database that
// already had them would never see the new figures — and those rows are the
// ones search prefers. Fill the gaps from the shipped file, never overwriting
// what a row already has.
if (seedCount > 0) {
  const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, 'seedFoods.json'), 'utf8'));
  const update = db.prepare(
    `UPDATE foods SET
       sugar100 = COALESCE(sugar100, @sugar100), satFat100 = COALESCE(satFat100, @satFat100),
       sodiumMg100 = COALESCE(sodiumMg100, @sodiumMg100), fiber100 = COALESCE(fiber100, @fiber100),
       fruitVeg = COALESCE(fruitVeg, @fruitVeg), basis = @basis
     WHERE id = @id AND source = 'seed'`,
  );
  let filled = 0;
  db.transaction(() => {
    for (const seed of shipped) {
      const per100 = per100FromServing(seed) ?? {};
      if (per100.sugar100 == null && per100.satFat100 == null && seed.fruitVeg == null) continue;
      filled += update.run({
        id: seed.id,
        sugar100: per100.sugar100 ?? null,
        satFat100: per100.satFat100 ?? null,
        sodiumMg100: per100.sodiumMg100 ?? null,
        fiber100: per100.fiber100 ?? null,
        fruitVeg: seed.fruitVeg ?? null,
        basis: seed.basis ?? 'g',
      }).changes;
    }
  })();
  if (filled > 0) console.log(`Filled nutrients on ${filled} curated foods`);

  // The fill above never overwrites, which is right for a gap and wrong for a
  // figure that was itself a mistake: it would stay in every existing database
  // however often the shipped file was corrected. Built-in foods can't be
  // edited, so the shipped file is their only authority — when this version
  // moves, their grading nutrients are taken from it again.
  //
  // 2: bacon had been matched to USDA's meatless bacon bits, and carried 10 g
  //    of fibre per 100 g.
  const SEED_NUTRIENTS_VERSION = '2';
  const applied = db.prepare("SELECT value FROM schema_meta WHERE key = 'seed_nutrients'").get()?.value;
  if (applied !== SEED_NUTRIENTS_VERSION) {
    const correct = db.prepare(
      `UPDATE foods SET sugar100 = @sugar100, satFat100 = @satFat100, sodiumMg100 = @sodiumMg100,
         fiber100 = @fiber100, fruitVeg = @fruitVeg
       WHERE id = @id AND source = 'seed'`,
    );
    db.transaction(() => {
      for (const seed of shipped) {
        const per100 = per100FromServing(seed) ?? {};
        correct.run({
          id: seed.id,
          sugar100: per100.sugar100 ?? null,
          satFat100: per100.satFat100 ?? null,
          sodiumMg100: per100.sodiumMg100 ?? null,
          fiber100: per100.fiber100 ?? null,
          fruitVeg: seed.fruitVeg ?? null,
        });
      }
      db.prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('seed_nutrients', ?)").run(
        SEED_NUTRIENTS_VERSION,
      );
    })();
    console.log('Corrected nutrients on curated foods');
  }
}

if (seedCount === 0) {
  const seeds = JSON.parse(fs.readFileSync(path.join(__dirname, 'seedFoods.json'), 'utf8'));
  const ins = db.prepare(`INSERT OR REPLACE INTO foods
    (id, name, brand, barcode, servingLabel, servingGrams, caloriesPerServing, protein, carbs, fat,
     source, basis, kcal100, protein100, carbs100, fat100, fiber100, sugar100, satFat100, sodiumMg100,
     fruitVeg, updatedAt)
    VALUES (@id, @name, @brand, @barcode, @servingLabel, @servingGrams, @caloriesPerServing, @protein,
     @carbs, @fat, @source, @basis, @kcal100, @protein100, @carbs100, @fat100, @fiber100, @sugar100,
     @satFat100, @sodiumMg100, @fruitVeg, @updatedAt)`);
  db.transaction(() => {
    for (const f of seeds) {
      const row = {
        brand: null, barcode: null, servingGrams: null, protein: null, carbs: null, fat: null, ...f,
      };
      // The per-100g form, derived here rather than left to the next startup's
      // backfill. Seeding runs after that backfill, so on a brand-new database
      // the seed foods had no canonical nutrition until the server was
      // restarted — and until then a photographed meal could match none of them.
      ins.run({
        ...row,
        kcal100: null, protein100: null, carbs100: null, fat100: null,
        fiber100: null, sugar100: null, satFat100: null, sodiumMg100: null,
        fruitVeg: row.fruitVeg ?? null,
        basis: row.basis ?? 'g',
        ...(per100FromServing(row) ?? {}),
        updatedAt: new Date().toISOString(),
      });
    }
  })();
  console.log(`Seeded ${seeds.length} foods`);
}

// ——— app & auth ———

const app = express();
// The OCR runtime (wasm ~13MB) and its models (~6MB) compress well and are
// too big to send raw to a phone. Compress .ort model files too — the default
// filter skips application/octet-stream.
app.use(
  compression({
    filter: (req, res) => req.path.endsWith('.ort') || compression.filter(req, res),
  }),
);
// Photo endpoints carry a base64 image — a few hundred kilobytes, against this
// parser's 100kb default. It runs before any route's own parser, so without
// this exemption a real photo is rejected here and the caller gets Express's
// HTML error page instead of the endpoint's typed JSON. Those routes install
// their own parser with a limit that fits.
const IMAGE_ROUTES = new Set([
  '/api/vision/extract',
  '/api/labels/extract',
  '/api/meals/estimate',
  '/api/recipes/from-photo',
]);
const parseJson = express.json();
app.use((req, res, next) => (IMAGE_ROUTES.has(req.path) ? next() : parseJson(req, res, next)));

const sha = (s) => crypto.createHash('sha256').update(s).digest();

// A session is a signed "who, until when" — there is still no session state
// worth storing, but now it has to say which account it is for.
//
// The signing key is a secret generated once and kept in the database, rather
// than derived from a password as it was when there was only one. That means
// changing a password no longer signs out every device by accident of the
// implementation; sessions carry the password's own version instead, below.
const SESSION_COOKIE = 'bendit_session';
const SESSION_DAYS = 365;

function sessionSecret() {
  const existing = db.prepare("SELECT value FROM schema_meta WHERE key = 'session_secret'").get();
  if (existing) return existing.value;
  const secret = crypto.randomBytes(32).toString('hex');
  db.prepare("INSERT INTO schema_meta (key, value) VALUES ('session_secret', ?)").run(secret);
  return secret;
}
const sessionKey = sha(`bendit-session:${sessionSecret()}`);

/**
 * A token is bound to the password that was current when it was issued, so
 * changing a password signs that user's other devices out — and only theirs.
 */
const passwordStamp = (hash) => sha(hash).toString('base64url').slice(0, 12);

const signature = (payload) =>
  crypto.createHmac('sha256', sessionKey).update(payload).digest('base64url');

function issueSession(res, user, secure) {
  const expiry = Date.now() + SESSION_DAYS * 86_400_000;
  const payload = `${user.id}.${expiry}.${passwordStamp(user.passwordHash)}`;
  res.setHeader(
    'Set-Cookie',
    [
      `${SESSION_COOKIE}=${payload}.${signature(payload)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${SESSION_DAYS * 86_400}`,
      secure ? 'Secure' : '',
    ]
      .filter(Boolean)
      .join('; '),
  );
}

function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return null;
}

/** The user this request is for, or null. */
function userFromSession(req) {
  const value = readCookie(req, SESSION_COOKIE);
  if (!value) return null;
  const [userId, rawExpiry, stamp, mac] = value.split('.');
  if (!userId || !stamp || !mac) return null;

  const expiry = Number(rawExpiry);
  if (!Number.isFinite(expiry) || expiry < Date.now()) return null;

  const expected = signature(`${userId}.${rawExpiry}.${stamp}`);
  if (mac.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  // A deleted account, or a password changed since: the signature is still
  // good, but it is no longer a session anyone should be holding.
  if (!user || passwordStamp(user.passwordHash) !== stamp) return null;
  return { id: user.id, username: user.username };
}

/**
 * For scripts: `Authorization: Bearer <username>:<password>`.
 *
 * Deliberately not HTTP Basic. Browsers cache Basic credentials for an origin
 * and re-send them on every request, which silently un-did signing out — the
 * cookie was cleared and the cached header immediately signed you back in.
 * Nothing makes a browser send a Bearer header on its own.
 */
function userFromBearer(req) {
  const [scheme, token] = (req.headers.authorization ?? '').split(' ');
  if (scheme !== 'Bearer' || !token) return null;
  const separator = token.indexOf(':');
  if (separator === -1) return null;
  return authenticate(db, token.slice(0, separator), token.slice(separator + 1));
}

// Rate limiting is per username, so one person fat-fingering their password
// can't lock everyone else out — which a single shared counter would do.
const loginAttempts = new Map();
function tooManyAttempts(username) {
  const cutoff = Date.now() - 60_000;
  const attempts = (loginAttempts.get(username) ?? []).filter((at) => at > cutoff);
  loginAttempts.set(username, attempts);
  return attempts.length >= 10;
}

const isSecure = (req) => req.secure || req.headers['x-forwarded-proto'] === 'https';

app.get('/api/session', (req, res) => {
  const user = userFromSession(req) ?? userFromBearer(req);
  res.json({
    authed: !!user,
    username: user?.username ?? null,
    // False until somebody has been added with the users tool, which is what
    // the sign-in screen needs to know to explain itself.
    configured: countUsers(db) > 0,
  });
});

app.post('/api/login', (req, res) => {
  const username = String(req.body?.username ?? '').trim().toLowerCase();
  if (countUsers(db) === 0) {
    return res.status(503).json({ error: 'No accounts exist yet on this server.' });
  }
  if (tooManyAttempts(username)) {
    return res.status(429).json({ error: 'Too many attempts. Wait a minute and try again.' });
  }
  const user = authenticate(db, username, req.body?.password);
  if (!user) {
    // Only failures count toward the limit.
    loginAttempts.set(username, [...(loginAttempts.get(username) ?? []), Date.now()]);
    // One message for both halves: which of the two was wrong is not something
    // to tell someone guessing.
    return res.status(401).json({ error: "That username and password don't match." });
  }
  loginAttempts.delete(username); // a correct password clears the slate
  issueSession(res, findUser(db, username), isSecure(req));
  res.json({ ok: true, username: user.username });
});

app.post('/api/logout', (_req, res) => {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  res.json({ ok: true });
});

// Only the API is guarded. The app shell and its assets are public — they hold
// no data, and the login screen has to load before anyone can sign in. Every
// byte of personal data goes through /api.
//
// Deliberately no WWW-Authenticate header on failure: that header is what makes
// the browser throw its own login box up on every cold start of the app.
app.use('/api', (req, res, next) => {
  const user = userFromSession(req) ?? userFromBearer(req);
  if (!user) return res.status(401).json({ error: 'Not signed in.' });
  // Everything downstream reads this rather than trusting anything in the
  // request body. A client cannot ask for someone else's data by naming them.
  req.userId = user.id;
  req.username = user.username;
  next();
});

// ——— helpers ———

const newId = () => crypto.randomUUID();

const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

/** Only the fields a client is allowed to change, and only those it sent. */
function pick(body, keys) {
  const out = {};
  for (const key of keys) if (body?.[key] !== undefined) out[key] = body[key];
  return out;
}

const foodColumns =
  'f.id AS f_id, f.name AS f_name, f.brand AS f_brand, f.barcode AS f_barcode, ' +
  'f.servingLabel AS f_servingLabel, f.servingGrams AS f_servingGrams, ' +
  'f.caloriesPerServing AS f_caloriesPerServing, f.protein AS f_protein, ' +
  'f.carbs AS f_carbs, f.fat AS f_fat, f.source AS f_source, ' +
  'f.nutriGrade AS f_nutriGrade, f.nova AS f_nova, f.servingGrams AS f_servingGrams2, ' +
  'f.kcal100 AS f_kcal100, f.sugar100 AS f_sugar100, f.satFat100 AS f_satFat100, ' +
  'f.sodiumMg100 AS f_sodiumMg100, f.fiber100 AS f_fiber100, f.protein100 AS f_protein100, ' +
  'f.fruitVeg AS f_fruitVeg, f.basis AS f_basis';

function rowFood(row) {
  if (!row.f_id) return undefined;
  return {
    id: row.f_id,
    name: row.f_name,
    brand: row.f_brand ?? undefined,
    barcode: row.f_barcode ?? undefined,
    servingLabel: row.f_servingLabel,
    servingGrams: row.f_servingGrams ?? undefined,
    caloriesPerServing: row.f_caloriesPerServing,
    protein: row.f_protein ?? undefined,
    carbs: row.f_carbs ?? undefined,
    fat: row.f_fat ?? undefined,
    fiber: fiberPerServing(row.f_fiber100, row.f_servingGrams),
    fiber100: row.f_fiber100 ?? undefined,
    source: row.f_source,
  };
}

/** Fiber in one serving, from the per-100 figure; undefined when either is missing. */
function fiberPerServing(fiber100, servingGrams) {
  if (fiber100 == null || !servingGrams) return undefined;
  return Math.round(((fiber100 * servingGrams) / 100) * 10) / 10;
}

/**
 * How an entry grades, and how much of it there was.
 *
 * The published grade is used where the source states one, because it accounts
 * for the fruit and vegetable share that nothing here records. Otherwise the
 * grade is computed from the nutrients, which is a letter worse on whole fruit
 * and right about most other things.
 */
function gradedEntry(row) {
  if (!row.f_id) return null;
  const grams = (row.f_servingGrams2 ?? 0) * (row.servings ?? 0);
  const grade =
    row.f_nutriGrade ??
    nutriScore({
      kcal100: row.f_kcal100,
      sugar100: row.f_sugar100,
      satFat100: row.f_satFat100,
      sodiumMg100: row.f_sodiumMg100,
      fiber100: row.f_fiber100,
      protein100: row.f_protein100,
      fruitVeg: row.f_fruitVeg,
      basis: row.f_basis,
    })?.grade ??
    null;
  return { grade, nova: row.f_nova ?? null, grams };
}

const upsertFood = db.prepare(`INSERT OR REPLACE INTO foods
  (id, name, brand, barcode, servingLabel, servingGrams, caloriesPerServing, protein, carbs, fat,
   source, sourceId, basis, kcal100, protein100, carbs100, fat100, fiber100, sugar100, satFat100,
   sodiumMg100, fruitVeg, updatedAt, ownerId)
  VALUES (@id, @name, @brand, @barcode, @servingLabel, @servingGrams, @caloriesPerServing, @protein,
   @carbs, @fat, @source, @sourceId, @basis, @kcal100, @protein100, @carbs100, @fat100, @fiber100,
   @sugar100, @satFat100, @sodiumMg100, @fruitVeg, @updatedAt, @ownerId)`);

const clearServings = db.prepare('DELETE FROM food_servings WHERE foodId = ?');
const insertServing = db.prepare(
  `INSERT INTO food_servings (id, foodId, label, grams, isDefault)
   VALUES (@id, @foodId, @label, @grams, @isDefault)`,
);

/**
 * Writes a food, keeping everything the row carries.
 *
 * INSERT OR REPLACE deletes the old row and writes a new one, so any column
 * left out of the statement comes back null. Before the per-100g columns were
 * listed here, saving an edited food quietly erased its canonical nutrition —
 * and with it the ability to rescale a portion.
 */
function saveFood(f) {
  // A food that arrives per-serving still needs its per-100 form: it's what
  // portions are computed from. Derive it when the caller didn't send it.
  const derived = f.kcal100 == null ? (per100FromServing(f) ?? {}) : {};
  upsertFood.run({
    brand: null,
    barcode: null,
    servingGrams: null,
    protein: null,
    carbs: null,
    fat: null,
    sourceId: null,
    basis: 'g',
    kcal100: null,
    protein100: null,
    carbs100: null,
    fat100: null,
    fiber100: null,
    sugar100: null,
    satFat100: null,
    sodiumMg100: null,
    fruitVeg: null,
    // Null means shared: the reference data, and anything with a barcode.
    ownerId: null,
    ...f,
    // Derived values fill gaps; they never overwrite what the caller sent.
    ...derived,
    updatedAt: new Date().toISOString(),
  });

  // Household servings, when the caller has them — "1 portie (40 g)", "whole
  // pack (150 g)". Replaced wholesale so an edit can remove one.
  if (Array.isArray(f.servings)) {
    clearServings.run(f.id);
    f.servings.forEach((serving, index) => {
      if (!serving?.label || !(serving.grams > 0)) return;
      insertServing.run({
        id: `${f.id}:${index}`,
        foodId: f.id,
        label: serving.label,
        grams: serving.grams,
        isDefault: index === 0 ? 1 : 0,
      });
    });
  }
}

// Changing your own password. The CLI can do this too, but needing a shell to
// change a password is not a thing to ask of someone who is already signed in.
app.post('/api/password', (req, res) => {
  const { currentPassword, newPassword } = req.body ?? {};
  if (tooManyAttempts(req.username)) {
    return res.status(429).json({ error: 'Too many attempts. Wait a minute and try again.' });
  }
  if (!authenticate(db, req.username, currentPassword)) {
    loginAttempts.set(req.username, [...(loginAttempts.get(req.username) ?? []), Date.now()]);
    return res.status(401).json({ error: "That's not your current password." });
  }
  if (String(newPassword ?? '') === String(currentPassword ?? '')) {
    return res.status(400).json({ error: 'That is the password you already have.' });
  }
  try {
    setPassword(db, req.username, newPassword);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  loginAttempts.delete(req.username);

  // Every session carries a stamp of the password it was issued against, so
  // changing it signs out this user's other devices. This one is signing in
  // again on the spot rather than being thrown out for doing the right thing.
  issueSession(res, findUser(db, req.username), isSecure(req));
  res.json({ ok: true });
});

// ——— API ———

app.get('/api/profile', (req, res) => {
  res.json(db.prepare('SELECT * FROM profile WHERE userId = ?').get(req.userId) ?? null);
});

app.put('/api/profile', (req, res) => {
  const p = {
    proteinTargetG: null,
    carbsTargetG: null,
    fatTargetG: null,
    fiberTargetG: null,
    budgetSource: 'formula',
    measuredTdee: null,
    reminderHour: null,
    timezone: null,
    fastGoalHours: null,
    ...req.body,
    id: req.userId,
    userId: req.userId,
  };
  db.prepare(`INSERT OR REPLACE INTO profile
    (id, sex, birthDate, heightCm, startWeightKg, goalWeightKg, activityLevel, weeklyRateKg, units, createdAt,
     proteinTargetG, carbsTargetG, fatTargetG, fiberTargetG, budgetSource, measuredTdee, reminderHour, timezone, fastGoalHours, userId)
    VALUES (@id, @sex, @birthDate, @heightCm, @startWeightKg, @goalWeightKg, @activityLevel, @weeklyRateKg, @units, @createdAt,
     @proteinTargetG, @carbsTargetG, @fatTargetG, @fiberTargetG, @budgetSource, @measuredTdee, @reminderHour, @timezone, @fastGoalHours, @userId)`).run(p);
  res.json(p);
});

app.get('/api/day', (req, res) => {
  const { date, yesterday } = req.query;
  const rows = db
    .prepare(`SELECT l.*, ${foodColumns} FROM food_log l LEFT JOIN foods f ON f.id = l.foodId
       WHERE l.date = ? AND l.userId = ?`)
    .all(date, req.userId);
  const entries = rows.map((row) => ({
      id: row.id,
      date: row.date,
      meal: row.meal,
      foodId: row.foodId,
      servings: row.servings,
      caloriesCached: row.caloriesCached,
      label: row.label ?? undefined,
      proteinCached: row.proteinCached,
      carbsCached: row.carbsCached,
      fatCached: row.fatCached,
      fiberCached: row.fiberCached,
    estimated: row.estimated === 1,
    food: rowFood(row),
  }));
  const exercises = db
    .prepare('SELECT * FROM exercise_log WHERE date = ? AND userId = ?')
    .all(date, req.userId);
  const latest = db
    .prepare('SELECT weightKg FROM weights WHERE userId = ? ORDER BY date DESC LIMIT 1')
    .get(req.userId);
  const yesterdayMealCounts = {};
  if (yesterday) {
    for (const row of db
      .prepare('SELECT meal, COUNT(*) AS c FROM food_log WHERE date = ? AND userId = ? GROUP BY meal')
      .all(yesterday, req.userId)) {
      yesterdayMealCounts[row.meal] = row.c;
    }
  }
  const done =
    db.prepare('SELECT 1 FROM day_done WHERE date = ? AND userId = ?').get(date, req.userId) != null;

  // A grade per meal, weighted by how much of each food was eaten.
  const meals = {};
  for (const meal of ['breakfast', 'lunch', 'dinner', 'snacks']) {
    const graded = rows.filter((row) => row.meal === meal).map(gradedEntry).filter(Boolean);
    const nutrition = gradeMeal(graded);
    const processing = processingForMeal(graded);
    if (nutrition || processing) meals[meal] = { ...nutrition, processing };
  }

  res.json({
    entries,
    exercises,
    latestWeightKg: latest?.weightKg,
    yesterdayMealCounts,
    done,
    meals,
    planned: plannedFor(db, req.userId, date),
  });
});

// Browsing the whole database: every food, newest sources first, with how many
// log entries reference each one so deletes are an informed choice.
// The Monday-to-Sunday week containing `date`, for the week-so-far line.
// An A/B month: the person's goal, and each day's share of calories from food
// graded A or B. See lib/abMonth.mjs.
const abRoute = (fn) => (req, res) => {
  try {
    res.json(fn(req));
  } catch (error) {
    if (error instanceof AbError) return res.status(error.status).json({ error: error.message });
    throw error;
  }
};
const abMonthFor = (userId, month) => {
  const rows = db
    .prepare(
      `SELECT l.*, ${foodColumns} FROM food_log l LEFT JOIN foods f ON f.id = l.foodId
       WHERE l.userId = ? AND l.date LIKE ?`,
    )
    .all(userId, `${String(month).slice(0, 7)}-%`);
  return abMonth(db, userId, month, { rows, gradeOf: (row) => gradedEntry(row)?.grade ?? null });
};
app.get('/api/ab-month', abRoute((req) => abMonthFor(req.userId, String(req.query.month ?? ''))));
app.put(
  '/api/ab-month',
  abRoute((req) => {
    setGoal(db, req.userId, req.body ?? {});
    return abMonthFor(req.userId, req.body.month);
  }),
);
app.delete(
  '/api/ab-month',
  abRoute((req) => {
    clearGoal(db, req.userId, String(req.query.month ?? ''));
    return abMonthFor(req.userId, String(req.query.month ?? ''));
  }),
);

app.get('/api/week', (req, res) => {
  const { date } = req.query;
  if (!isDate(date)) return res.status(400).json({ error: 'bad date' });
  const monday = new Date(`${date}T00:00:00Z`);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  const from = monday.toISOString().slice(0, 10);
  const sunday = new Date(monday);
  sunday.setUTCDate(sunday.getUTCDate() + 6);
  const to = sunday.toISOString().slice(0, 10);

  const days = new Map();
  const day = (d) => {
    if (!days.has(d)) days.set(d, { date: d, food: 0, exercise: 0, entries: 0 });
    return days.get(d);
  };
  for (const row of db
    .prepare(`SELECT date, SUM(caloriesCached) AS food, COUNT(*) AS n FROM food_log
              WHERE date BETWEEN ? AND ? AND userId = ? GROUP BY date`)
    .all(from, to, req.userId)) {
    const d = day(row.date);
    d.food = row.food;
    d.entries = row.n;
  }
  for (const row of db
    .prepare(`SELECT date, SUM(caloriesBurned) AS burned FROM exercise_log
              WHERE date BETWEEN ? AND ? AND userId = ? GROUP BY date`)
    .all(from, to, req.userId)) {
    day(row.date).exercise = row.burned;
  }
  res.json({ from, to, days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)) });
});

app.get('/api/foods/browse', (req, res) => {
  const { q, source, sort } = req.query;
  const grades = String(req.query.grades ?? '')
    .toUpperCase()
    .split(',')
    .filter((g) => /^[A-E]$/.test(g));
  // How often *you* have logged it, not how often anyone has.
  const params = [req.userId];
  // Reference data plus the foods you made — never another user's.
  const where = ['(f.ownerId IS NULL OR f.ownerId = ?)'];
  params.push(req.userId);
  if (q) {
    where.push('(f.name LIKE ? OR f.brand LIKE ?)');
    params.push(`%${q}%`, `%${q}%`);
  }
  // One source, or several separated by commas: "Packaged" is two of them.
  const sources = String(source ?? '').split(',').filter(Boolean);
  if (sources.length) {
    where.push(`f.source IN (${sources.map(() => '?').join(', ')})`);
    params.push(...sources);
  }
  const outer = [];
  if (grades.length) {
    outer.push(`grade IN (${grades.map(() => '?').join(', ')})`);
    params.push(...grades);
  }
  // Your own foods first, then the curated ones, and the 300,000 crowd-sourced
  // products last: unfiltered, they would be the entire list and nothing you
  // recognise would appear in it.
  const bySource = `CASE source
                      WHEN 'custom' THEN 0 WHEN 'seed' THEN 1 WHEN 'usda' THEN 2 ELSE 3 END`;
  // Ungraded foods go last either way round.
  const order =
    sort === 'grade'
      ? `grade IS NULL, grade, ${bySource}, name COLLATE NOCASE`
      : sort === 'grade-desc'
        ? `grade IS NULL, grade DESC, ${bySource}, name COLLATE NOCASE`
        : `${bySource}, name COLLATE NOCASE`;
  res.json(
    db
      .prepare(
        `SELECT g.*, (SELECT COUNT(*) FROM food_log l WHERE l.foodId = g.id AND l.userId = ?) AS usageCount
         FROM (
           -- The published grade where the source states one, otherwise the
           -- one computed from the nutrients — the same rule meals are graded by.
           SELECT f.*, COALESCE(f.nutriGrade, nutri_grade(f.kcal100, f.sugar100, f.satFat100,
                    f.sodiumMg100, f.fiber100, f.protein100, f.fruitVeg, f.basis)) AS grade
           FROM foods f
           WHERE ${where.join(' AND ')}
         ) g
         ${outer.length ? `WHERE ${outer.join(' AND ')}` : ''}
         ORDER BY ${order}
         LIMIT 500`,
      )
      .all(...params),
  );
});

// The reference foods by Nutri-Score: the curated and USDA rows, which describe
// a food rather than a product. Graded here rather than in SQL because each one
// comes back with its breakdown — the points for and against it.
app.get('/api/nutri-score', (req, res) => {
  const q = String(req.query.q ?? '').trim();
  const wanted = String(req.query.grade ?? 'A').toUpperCase();
  const grade = /^[A-E]$/.test(wanted) ? wanted : 'A';
  const rows = db
    .prepare(
      `SELECT id, name, servingLabel, basis, kcal100, protein100, fiber100, sugar100, satFat100,
              sodiumMg100, fruitVeg, nutriGrade
       FROM foods
       WHERE source IN ('seed', 'usda') AND ownerId IS NULL ${q ? 'AND name LIKE ?' : ''}
       ORDER BY name COLLATE NOCASE`,
    )
    .all(...(q ? [`%${q}%`] : []));

  const counts = { A: 0, B: 0, C: 0, D: 0, E: 0 };
  const foods = [];
  for (const row of rows) {
    const scored = nutriScore(row);
    const rowGrade = row.nutriGrade ?? scored?.grade;
    if (!rowGrade) continue;
    counts[rowGrade]++;
    if (rowGrade !== grade) continue;
    const { nutriGrade, ...food } = row;
    foods.push({
      ...food,
      grade: rowGrade,
      published: nutriGrade != null,
      score: scored?.score ?? null,
      breakdown: scored?.breakdown ?? null,
    });
  }
  res.json({ grade, counts, total: foods.length, foods: foods.slice(0, 500) });
});

app.get('/api/foods/counts', (req, res) => {
  const counts = { custom: 0, openfoodfacts: 0, usda: 0, seed: 0, picnic: 0 };
  // The counts on the Foods screen should add up to what that screen lists,
  // which is the shared data plus this user's own.
  for (const row of db
    .prepare(
      `SELECT source, COUNT(*) AS c FROM foods
       WHERE ownerId IS NULL OR ownerId = ? GROUP BY source`,
    )
    .all(req.userId)) {
    counts[row.source] = row.c;
  }
  res.json(counts);
});

// Everything the reports screen needs for a date range, in one round trip.
// Only days with data come back; the client fills the gaps.
app.get('/api/report', (req, res) => {
  const bounds = db
    .prepare(
      `SELECT MIN(d) AS first, MAX(d) AS last FROM (
         SELECT MIN(date) AS d FROM food_log WHERE userId = @userId
         UNION ALL SELECT MAX(date) FROM food_log WHERE userId = @userId
         UNION ALL SELECT MIN(date) FROM exercise_log WHERE userId = @userId
         UNION ALL SELECT MAX(date) FROM exercise_log WHERE userId = @userId
         UNION ALL SELECT MIN(date) FROM weights WHERE userId = @userId
         UNION ALL SELECT MAX(date) FROM weights WHERE userId = @userId
       ) WHERE d IS NOT NULL`,
    )
    .get({ userId: req.userId });
  if (!bounds?.first) return res.json({ from: null, to: null, days: [], weights: [] });
  // Clamp to the data that exists, so a 3-month range on a week-old account
  // reports on that week rather than on 90 mostly-empty days.
  const from = req.query.from > bounds.first ? req.query.from : bounds.first;
  const to = req.query.to && req.query.to < bounds.last ? req.query.to : bounds.last;

  const byDate = new Map();
  const day = (date) => {
    let d = byDate.get(date);
    if (!d) {
      d = { date, food: 0, exercise: 0, entries: 0, protein: 0, meals: {} };
      byDate.set(date, d);
    }
    return d;
  };
  for (const row of db
    .prepare(
      `SELECT date, meal, SUM(caloriesCached) AS calories, COUNT(*) AS n
       FROM food_log WHERE date BETWEEN ? AND ? AND userId = ? GROUP BY date, meal`,
    )
    .all(from, to, req.userId)) {
    const d = day(row.date);
    d.food += row.calories;
    d.entries += row.n;
    d.meals[row.meal] = row.calories;
  }
  // Macros come from the food behind an entry, or — for one typed straight into
  // a meal — from the entry itself. Entries with neither contribute nothing.
  for (const row of db
    .prepare(
      `SELECT l.date, SUM(COALESCE(l.proteinCached, f.protein * l.servings)) AS protein
       FROM food_log l LEFT JOIN foods f ON f.id = l.foodId
       WHERE l.date BETWEEN ? AND ? AND l.userId = ?
         AND (l.proteinCached IS NOT NULL OR f.protein IS NOT NULL) GROUP BY l.date`,
    )
    .all(from, to, req.userId)) {
    day(row.date).protein = Math.round(row.protein * 10) / 10;
  }
  for (const row of db
    .prepare(
      `SELECT date, SUM(caloriesBurned) AS calories FROM exercise_log
       WHERE date BETWEEN ? AND ? AND userId = ? GROUP BY date`,
    )
    .all(from, to, req.userId)) {
    day(row.date).exercise += row.calories;
  }

  res.json({
    from,
    to,
    done: db
      .prepare('SELECT date FROM day_done WHERE date BETWEEN ? AND ? AND userId = ? ORDER BY date')
      .all(from, to, req.userId)
      .map((r) => r.date),
    days: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)),
    weights: db
      .prepare('SELECT date, weightKg FROM weights WHERE date BETWEEN ? AND ? AND userId = ? ORDER BY date')
      .all(from, to, req.userId),
  });
});

app.get('/api/foods', (req, res) => {
  const { q, source } = req.query;
  if (source) {
    return res.json(
      db
        .prepare(
          `SELECT * FROM foods WHERE source = ? AND (ownerId IS NULL OR ownerId = ?) ORDER BY name`,
        )
        .all(source, req.userId),
    );
  }
  if (!q) return res.json([]);
  // Ranked full-text search. A LIKE scan can't tell "Chicken breast" from
  // "Chicken breast flavoured crisps", and can't match a phrase against USDA's
  // qualifiers-last naming at all.
  res.json(searchFoodsTiered(db, q, { limit: 50, ownerId: req.userId }));
});

// The lookup the meal-photo path will use: one answer or none, never a guess.
app.get('/api/foods/match', (req, res) => {
  const food = matchFood(db, req.query.q ?? '', { ownerId: req.userId });
  res.json(food ?? null);
});

// Serving options for a food, so portions can be offered in units people use.
app.get('/api/foods/:id/servings', (req, res) => {
  res.json(
    db
      .prepare('SELECT * FROM food_servings WHERE foodId = ? ORDER BY isDefault DESC, grams DESC')
      .all(req.params.id),
  );
});

app.get('/api/foods/barcode/:code', (req, res) => {
  // Local first: with the bulk import in place this answers without touching
  // the network, which is the whole point of the barcode path. The same product
  // may be stored under either its UPC-A or EAN-13 form, so both are tried.
  const variants = barcodeVariants(req.params.code);
  if (variants.length === 0) return res.json(null);

  const local = db
    .prepare(
      `SELECT * FROM foods WHERE barcode IN (${variants.map(() => '?').join(', ')})
         AND (ownerId IS NULL OR ownerId = ?)
       ORDER BY (kcal100 IS NULL), (source = 'custom') DESC LIMIT 1`,
    )
    .get(...variants, req.userId);
  res.json(local ?? null);
});

app.post('/api/foods', (req, res) => {
  const foods = Array.isArray(req.body) ? req.body : [req.body];
  db.transaction(() =>
    foods.forEach((food) =>
      saveFood({
        ...food,
        // A food with a barcode is about a packet rather than about you, so it
        // goes into the shared database and the next person to scan that packet
        // finds it. Anything else you create is yours alone.
        ownerId: food.barcode ? null : req.userId,
      }),
    ),
  )();
  res.json({ ok: true, count: foods.length });
});

app.delete('/api/foods/:id', (req, res) => {
  const food = db.prepare('SELECT * FROM foods WHERE id = ?').get(req.params.id);
  if (!food) return res.status(404).json({ error: 'not found' });
  if (food.source === 'seed') {
    return res.status(400).json({ error: 'built-in foods cannot be deleted' });
  }
  if (food.ownerId && food.ownerId !== req.userId) {
    return res.status(403).json({ error: 'that food belongs to someone else' });
  }
  // Past log entries keep their calories; stamp the name so history stays
  // readable, and the macros the food carried so the day's totals don't shift.
  db.transaction(() => {
    db
      .prepare(
        `UPDATE food_log SET label = COALESCE(label, @label), foodId = NULL,
           proteinCached = COALESCE(proteinCached, @protein * servings),
           carbsCached = COALESCE(carbsCached, @carbs * servings),
           fatCached = COALESCE(fatCached, @fat * servings),
           fiberCached = COALESCE(fiberCached, @fiber * servings)
         WHERE foodId = @foodId AND userId = @userId`,
      )
      .run({
        label: food.brand ? `${food.name} (${food.brand})` : food.name,
        protein: food.protein,
        carbs: food.carbs,
        fat: food.fat,
        fiber: fiberPerServing(food.fiber100, food.servingGrams) ?? null,
        foodId: food.id,
        userId: req.userId,
      });
    db.prepare('DELETE FROM foods WHERE id = ?').run(food.id);
  })();
  res.json({ ok: true });
});

app.get('/api/recents', (req, res) => {
  res.json(
    db
      .prepare(`SELECT f.* FROM foods f JOIN (
          SELECT foodId, MAX(rowid) AS r FROM food_log WHERE userId = ?
          GROUP BY foodId ORDER BY r DESC LIMIT 25
        ) l ON l.foodId = f.id ORDER BY l.r DESC`)
      .all(req.userId),
  );
});

// Quick adds have no food behind them, so they can never show up in /api/recents.
// Their labels are the next best handle: the ten you've typed most recently.
app.get('/api/recent-quick-adds', (req, res) => {
  res.json(
    db
      .prepare(`SELECT label, caloriesCached AS calories,
                       proteinCached, carbsCached, fatCached, fiberCached, MAX(rowid) AS r
                FROM food_log
                WHERE foodId IS NULL AND label IS NOT NULL AND label != '' AND userId = ?
                GROUP BY label COLLATE NOCASE
                ORDER BY r DESC LIMIT 10`)
      .all(req.userId)
      .map(({ label, calories, proteinCached, carbsCached, fatCached, fiberCached }) => ({
        label,
        calories: Math.round(calories),
        protein: proteinCached,
        carbs: carbsCached,
        fat: fatCached,
        fiber: fiberCached,
      })),
  );
});

app.post('/api/food-log', (req, res) => {
  const e = {
    id: newId(),
    foodId: null,
    label: null,
    servings: 1,
    estimated: 0,
    proteinCached: null,
    carbsCached: null,
    fatCached: null,
    fiberCached: null,
    ...req.body,
  };
  e.estimated = e.estimated ? 1 : 0;
  for (const macro of Object.keys(ENTRY_MACROS)) {
    const grams = Number(e[macro]);
    e[macro] = e[macro] == null || !Number.isFinite(grams) ? null : grams;
  }
  e.userId = req.userId; // from the session, never from the body
  try {
    const link = validateMealPhotoLogLink(
      db,
      req.userId,
      e.mealPhotoRunId ?? null,
      e.mealPhotoItemId ?? null,
    );
    e.mealPhotoRunId = link.runId;
    e.mealPhotoItemId = link.itemId;
  } catch (error) {
    return res.status(error?.status ?? 400).json({ error: error?.message ?? 'Invalid meal photo link.' });
  }
  // INSERT OR IGNORE, not INSERT: an entry queued offline may be sent twice if
  // the reply is lost on a flaky connection. The client generates the id, so a
  // repeat is the same row and lands as a no-op rather than a duplicate meal.
  db.prepare(`INSERT OR IGNORE INTO food_log
      (id, date, meal, foodId, servings, caloriesCached, label, estimated,
       proteinCached, carbsCached, fatCached, fiberCached, mealPhotoRunId, mealPhotoItemId, userId)
    VALUES (@id, @date, @meal, @foodId, @servings, @caloriesCached, @label, @estimated,
       @proteinCached, @carbsCached, @fatCached, @fiberCached, @mealPhotoRunId, @mealPhotoItemId, @userId)`).run(e);
  res.json(e);
});

app.delete('/api/food-log/:id', (req, res) => {
  db.prepare('DELETE FROM food_log WHERE id = ? AND userId = ?').run(req.params.id, req.userId);
  res.json({ ok: true });
});

// Editing a logged entry in place, rather than delete-and-re-add.
app.patch('/api/food-log/:id', (req, res) => {
  const existing = db
    .prepare('SELECT * FROM food_log WHERE id = ? AND userId = ?')
    .get(req.params.id, req.userId);
  if (!existing) return res.status(404).json({ error: 'not found' });
  const e = {
    ...existing,
    ...pick(req.body, [
      'meal',
      'servings',
      'caloriesCached',
      'label',
      'proteinCached',
      'carbsCached',
      'fatCached',
      'fiberCached',
    ]),
    id: existing.id,
  };
  for (const macro of Object.keys(ENTRY_MACROS)) {
    const grams = Number(e[macro]);
    e[macro] = e[macro] == null || !Number.isFinite(grams) ? null : grams;
  }
  db.prepare(`UPDATE food_log SET meal = @meal, servings = @servings,
    caloriesCached = @caloriesCached, label = @label, proteinCached = @proteinCached,
    carbsCached = @carbsCached, fatCached = @fatCached, fiberCached = @fiberCached
    WHERE id = @id AND userId = @userId`).run(e);
  res.json(e);
});

// ——— saved meals ———

const templateItems = db.prepare(
  `SELECT i.*, ${foodColumns} FROM meal_template_items i
   LEFT JOIN foods f ON f.id = i.foodId WHERE i.templateId = ? ORDER BY i.position`,
);

function templateWithItems(row) {
  return {
    ...row,
    items: templateItems.all(row.id).map((i) => ({
      id: i.id,
      foodId: i.foodId,
      servings: i.servings,
      caloriesCached: i.caloriesCached,
      label: i.label ?? undefined,
      proteinCached: i.proteinCached,
      carbsCached: i.carbsCached,
      fatCached: i.fatCached,
      fiberCached: i.fiberCached,
      food: rowFood(i),
    })),
  };
}

app.get('/api/meal-templates', (req, res) => {
  const rows = db
    .prepare('SELECT * FROM meal_templates WHERE userId = ? ORDER BY name COLLATE NOCASE')
    .all(req.userId);
  res.json(rows.map(templateWithItems));
});

const insertTemplate = db.prepare(
  'INSERT INTO meal_templates (id, name, createdAt, userId) VALUES (@id, @name, @createdAt, @userId)',
);
const insertTemplateItem = db.prepare(
  `INSERT INTO meal_template_items (id, templateId, foodId, servings, caloriesCached, label,
     proteinCached, carbsCached, fatCached, fiberCached, position)
   VALUES (@id, @templateId, @foodId, @servings, @caloriesCached, @label,
     @proteinCached, @carbsCached, @fatCached, @fiberCached, @position)`,
);

function createTemplate(name, items, userId) {
  const template = { id: newId(), name, createdAt: new Date().toISOString(), userId };
  db.transaction(() => {
    insertTemplate.run(template);
    items.forEach((item, position) =>
      insertTemplateItem.run({
        id: newId(),
        templateId: template.id,
        foodId: item.foodId ?? null,
        servings: item.servings ?? 1,
        caloriesCached: Math.round(item.caloriesCached ?? 0),
        label: item.label ?? null,
        proteinCached: item.proteinCached ?? null,
        carbsCached: item.carbsCached ?? null,
        fatCached: item.fatCached ?? null,
        fiberCached: item.fiberCached ?? null,
        position,
      }),
    );
  })();
  return template;
}

app.post('/api/meal-templates', (req, res) => {
  const { name, items } = req.body ?? {};
  if (!name?.trim()) return res.status(400).json({ error: 'name required' });
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'at least one item required' });
  }
  const template = createTemplate(name.trim(), items, req.userId);
  res.json(templateWithItems(db.prepare('SELECT * FROM meal_templates WHERE id = ?').get(template.id)));
});

// The everyday path: turn what you just logged into a reusable meal.
app.post('/api/meal-templates/from-day', (req, res) => {
  const { name, date, meal } = req.body ?? {};
  if (!name?.trim()) return res.status(400).json({ error: 'name required' });
  const entries = db
    .prepare('SELECT * FROM food_log WHERE date = ? AND meal = ? AND userId = ? ORDER BY rowid')
    .all(date, meal, req.userId);
  if (entries.length === 0) return res.status(400).json({ error: 'nothing logged for that meal' });
  const template = createTemplate(name.trim(), entries, req.userId);
  res.json(templateWithItems(db.prepare('SELECT * FROM meal_templates WHERE id = ?').get(template.id)));
});

/** A saved meal, only if it is this user's. */
const ownTemplate = (id, userId) =>
  db.prepare('SELECT * FROM meal_templates WHERE id = ? AND userId = ?').get(id, userId);

app.post('/api/meal-templates/:id/log', (req, res) => {
  const { date, meal } = req.body ?? {};
  if (!ownTemplate(req.params.id, req.userId)) return res.status(404).json({ error: 'not found' });
  const items = templateItems.all(req.params.id);
  if (items.length === 0) return res.status(404).json({ error: 'not found' });
  const insert = db.prepare(`INSERT INTO food_log
      (id, date, meal, foodId, servings, caloriesCached, label,
       proteinCached, carbsCached, fatCached, fiberCached, userId)
    VALUES (@id, @date, @meal, @foodId, @servings, @caloriesCached, @label,
       @proteinCached, @carbsCached, @fatCached, @fiberCached, @userId)`);
  db.transaction(() => {
    for (const item of items) {
      insert.run({
        id: newId(),
        date,
        meal,
        foodId: item.foodId,
        servings: item.servings,
        caloriesCached: item.caloriesCached,
        label: item.label,
        proteinCached: item.proteinCached,
        carbsCached: item.carbsCached,
        fatCached: item.fatCached,
        fiberCached: item.fiberCached,
        userId: req.userId,
      });
    }
  })();
  res.json({ ok: true, count: items.length });
});

// A recipe is a saved meal divided into portions: sum the ingredients, split by
// how many servings it makes, and store that as an ordinary custom food.
app.post('/api/meal-templates/:id/as-food', (req, res) => {
  const { name, servings } = req.body ?? {};
  const makes = Number(servings);
  if (!name?.trim()) return res.status(400).json({ error: 'name required' });
  if (!Number.isFinite(makes) || makes <= 0) return res.status(400).json({ error: 'servings required' });
  if (!ownTemplate(req.params.id, req.userId)) return res.status(404).json({ error: 'not found' });
  const items = templateItems.all(req.params.id);
  if (items.length === 0) return res.status(404).json({ error: 'not found' });

  const total = { calories: 0, protein: 0, carbs: 0, fat: 0, grams: 0 };
  let macrosKnown = true;
  for (const item of items) {
    total.calories += item.caloriesCached;
    const food = rowFood(item);
    if (!food) {
      // A label-only item knows its macros only if they were typed with it.
      if (item.proteinCached == null && item.carbsCached == null && item.fatCached == null) {
        macrosKnown = false;
        continue;
      }
      total.protein += item.proteinCached ?? 0;
      total.carbs += item.carbsCached ?? 0;
      total.fat += item.fatCached ?? 0;
      continue;
    }
    total.protein += (food.protein ?? 0) * item.servings;
    total.carbs += (food.carbs ?? 0) * item.servings;
    total.fat += (food.fat ?? 0) * item.servings;
    total.grams += (food.servingGrams ?? 0) * item.servings;
    if (food.protein == null && food.carbs == null && food.fat == null) macrosKnown = false;
  }

  const per = (v) => Math.round((v / makes) * 10) / 10;
  const food = {
    id: `custom-${newId()}`,
    name: name.trim(),
    brand: null,
    barcode: null,
    servingLabel: makes === 1 ? '1 recipe' : `1 of ${makes} servings`,
    servingGrams: total.grams > 0 ? per(total.grams) : null,
    caloriesPerServing: Math.round(total.calories / makes),
    protein: macrosKnown ? per(total.protein) : null,
    carbs: macrosKnown ? per(total.carbs) : null,
    fat: macrosKnown ? per(total.fat) : null,
    source: 'custom',
  };
  saveFood(food);
  res.json(food);
});

app.delete('/api/meal-templates/:id', (req, res) => {
  if (!ownTemplate(req.params.id, req.userId)) return res.status(404).json({ error: 'not found' });
  db.transaction(() => {
    db.prepare('DELETE FROM meal_template_items WHERE templateId = ?').run(req.params.id);
    db.prepare('DELETE FROM meal_templates WHERE id = ?').run(req.params.id);
  })();
  res.json({ ok: true });
});

app.post('/api/exercise', (req, res) => {
  const e = { id: newId(), ...req.body, userId: req.userId };
  db.prepare(`INSERT OR IGNORE INTO exercise_log (id, date, name, minutes, caloriesBurned, userId)
    VALUES (@id, @date, @name, @minutes, @caloriesBurned, @userId)`).run(e);
  res.json(e);
});

app.patch('/api/exercise/:id', (req, res) => {
  const existing = db
    .prepare('SELECT * FROM exercise_log WHERE id = ? AND userId = ?')
    .get(req.params.id, req.userId);
  if (!existing) return res.status(404).json({ error: 'not found' });
  const e = { ...existing, ...pick(req.body, ['name', 'minutes', 'caloriesBurned']), id: existing.id };
  db.prepare(
    'UPDATE exercise_log SET name = @name, minutes = @minutes, caloriesBurned = @caloriesBurned WHERE id = @id',
  ).run(e);
  res.json(e);
});

app.delete('/api/exercise/:id', (req, res) => {
  db.prepare('DELETE FROM exercise_log WHERE id = ? AND userId = ?').run(req.params.id, req.userId);
  res.json({ ok: true });
});

app.get('/api/weights', (req, res) => {
  res.json(db.prepare('SELECT * FROM weights WHERE userId = ? ORDER BY date').all(req.userId));
});

app.put('/api/weights', (req, res) => {
  const { date, weightKg } = req.body;
  const existing = db
    .prepare('SELECT id FROM weights WHERE date = ? AND userId = ?')
    .get(date, req.userId);
  const id = existing?.id ?? newId();
  db.prepare('INSERT OR REPLACE INTO weights (id, date, weightKg, userId) VALUES (?, ?, ?, ?)').run(
    id,
    date,
    weightKg,
    req.userId,
  );
  res.json({ id, date, weightKg });
});

app.delete('/api/weights/:id', (req, res) => {
  db.prepare('DELETE FROM weights WHERE id = ? AND userId = ?').run(req.params.id, req.userId);
  res.json({ ok: true });
});

app.put('/api/day-done', (req, res) => {
  const { date, done } = req.body ?? {};
  if (!isDate(date)) return res.status(400).json({ error: 'bad date' });
  if (done) {
    db.prepare('INSERT OR REPLACE INTO day_done (date, completedAt, userId) VALUES (?, ?, ?)').run(
      date,
      new Date().toISOString(),
      req.userId,
    );
  } else {
    db.prepare('DELETE FROM day_done WHERE date = ? AND userId = ?').run(date, req.userId);
  }
  res.json({ date, done: !!done });
});

// ——— fasting ———
//
// A clock you start and stop, kept as instants rather than as days. Everything
// here refuses to guess: a fast is where you said it was, and the only thing
// the server works out is whether one interval runs into another.

const HOUR_MS = 3_600_000;

// Later than any real fast, so an unfinished one sorts and compares as though
// it ran forever — which, for the purpose of "does this overlap?", it does.
const FAR_FUTURE = '9999-12-31T00:00:00.000Z';

// A few minutes of slack, because "end it now" is timestamped by the phone and
// phones are not in step with the server to the second.
const CLOCK_SKEW_MS = 5 * 60_000;

/** An instant, normalised to UTC so two of them compare as plain strings. */
function instant(value) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Hours to aim for, or null for a fast that just runs. */
function goalHoursOf(value) {
  if (value === null || value === undefined || value === '') return null;
  const hours = Number(value);
  return Number.isFinite(hours) && hours > 0 && hours <= 240 ? hours : null;
}

/** The fast this interval would run into, if any. */
function overlappingFast(userId, startedAt, endedAt, excludeId = null) {
  return db
    .prepare(
      `SELECT id, endedAt FROM fasts
         WHERE userId = ? AND (? IS NULL OR id <> ?)
           AND startedAt < ? AND COALESCE(endedAt, ?) > ?
         LIMIT 1`,
    )
    .get(userId, excludeId, excludeId, endedAt ?? FAR_FUTURE, FAR_FUTURE, startedAt);
}

const clashError = (clash) =>
  clash.endedAt ? 'That runs into a fast you have already recorded.' : 'A fast is already running.';

app.get('/api/fasts', (req, res) => {
  const rows = db
    .prepare(
      `SELECT id, startedAt, endedAt, goalHours FROM fasts
         WHERE userId = ? ORDER BY startedAt DESC LIMIT 200`,
    )
    .all(req.userId);
  res.json({
    current: rows.find((f) => !f.endedAt) ?? null,
    recent: rows.filter((f) => f.endedAt),
  });
});

// Starting a fast and writing down one you forgot to start are the same call:
// an interval with an end, or without one yet.
app.post('/api/fasts', (req, res) => {
  const startedAt = instant(req.body?.startedAt ?? new Date().toISOString());
  if (!startedAt) return res.status(400).json({ error: "That start time isn't a time." });

  const endedAt = req.body?.endedAt ? instant(req.body.endedAt) : null;
  if (req.body?.endedAt && !endedAt) {
    return res.status(400).json({ error: "That end time isn't a time." });
  }
  if (endedAt && endedAt <= startedAt) {
    return res.status(400).json({ error: 'A fast has to end after it starts.' });
  }
  for (const [when, label] of [[startedAt, 'start'], [endedAt, 'end']]) {
    if (when && Date.parse(when) > Date.now() + CLOCK_SKEW_MS) {
      return res.status(400).json({ error: `A fast can't ${label} in the future.` });
    }
  }

  const clash = overlappingFast(req.userId, startedAt, endedAt);
  if (clash) return res.status(409).json({ error: clashError(clash) });

  const fast = {
    id: newId(),
    startedAt,
    endedAt,
    goalHours: goalHoursOf(req.body?.goalHours),
    userId: req.userId,
  };
  db.prepare(
    `INSERT INTO fasts (id, startedAt, endedAt, goalHours, userId)
     VALUES (@id, @startedAt, @endedAt, @goalHours, @userId)`,
  ).run(fast);
  const { userId, ...created } = fast;
  res.json(created);
});

// Ending a fast is a change of end time like any other, so there is one path
// for stopping the clock and for correcting it afterwards. A null endedAt puts
// a fast back on the clock.
app.patch('/api/fasts/:id', (req, res) => {
  const existing = db
    .prepare('SELECT * FROM fasts WHERE id = ? AND userId = ?')
    .get(req.params.id, req.userId);
  if (!existing) return res.status(404).json({ error: 'No such fast.' });

  const changes = pick(req.body ?? {}, ['startedAt', 'endedAt', 'goalHours']);
  const startedAt = 'startedAt' in changes ? instant(changes.startedAt) : existing.startedAt;
  const endedAt =
    'endedAt' in changes
      ? changes.endedAt === null
        ? null
        : instant(changes.endedAt)
      : existing.endedAt;
  const goalHours = 'goalHours' in changes ? goalHoursOf(changes.goalHours) : existing.goalHours;

  if (!startedAt) return res.status(400).json({ error: "That start time isn't a time." });
  if ('endedAt' in changes && changes.endedAt !== null && !endedAt) {
    return res.status(400).json({ error: "That end time isn't a time." });
  }
  if (endedAt && endedAt <= startedAt) {
    return res.status(400).json({ error: 'A fast has to end after it starts.' });
  }
  for (const [when, label] of [[startedAt, 'start'], [endedAt, 'end']]) {
    if (when && Date.parse(when) > Date.now() + CLOCK_SKEW_MS) {
      return res.status(400).json({ error: `A fast can't ${label} in the future.` });
    }
  }

  const clash = overlappingFast(req.userId, startedAt, endedAt, existing.id);
  if (clash) return res.status(409).json({ error: clashError(clash) });

  db.prepare('UPDATE fasts SET startedAt = ?, endedAt = ?, goalHours = ? WHERE id = ? AND userId = ?')
    .run(startedAt, endedAt, goalHours, existing.id, req.userId);
  res.json({ id: existing.id, startedAt, endedAt, goalHours });
});

app.delete('/api/fasts/:id', (req, res) => {
  db.prepare('DELETE FROM fasts WHERE id = ? AND userId = ?').run(req.params.id, req.userId);
  res.json({ ok: true });
});

// ——— vision proxy ———
//
// The one route to a model, mounted from lib so the provider can be swapped in
// tests. The key is read from the environment here and never leaves the server.

const vision = createVisionProvider();
// A photographed cookbook page asks for much more output than a label read.
// Give it enough room for one full retry on a faster fallback model: the
// general provider's 30-second whole-call budget can leave a retry only a few
// seconds after a slow 503.
const recipeVision = createVisionProvider({
  model: process.env.RECIPE_MODEL ?? process.env.VISION_MODEL,
  fallbackModel: process.env.RECIPE_FALLBACK_MODEL ?? 'gemini-3.5-flash-lite',
  thinkingLevel:
    process.env.RECIPE_THINKING_LEVEL ?? process.env.VISION_THINKING_LEVEL ?? 'LOW',
  timeoutMs: Number(process.env.RECIPE_VISION_TIMEOUT_MS ?? 30_000),
  deadlineMs: Number(process.env.RECIPE_VISION_DEADLINE_MS ?? 65_000),
  maxAttempts: Number(process.env.RECIPE_VISION_MAX_ATTEMPTS ?? 2),
});
// The meal model id is pinned so a provider alias cannot silently change
// accuracy between releases, and stays overridable for paired local bakeoffs.
const mealVision = createVisionProvider({
  // VISION_MODEL belongs to the general label/recipe provider. Letting that
  // legacy setting leak into this role couples meal accuracy to a change made
  // for labels.
  model: process.env.MEAL_MODEL ?? process.env.MEAL_PARSER_MODEL ?? 'gemini-3.5-flash-lite',
  thinkingLevel:
    process.env.MEAL_THINKING_LEVEL ?? process.env.MEAL_PARSER_THINKING_LEVEL ?? 'MINIMAL',
});
const bigJson = express.json({ limit: '4mb' });
const visionDailyLimit = Number(process.env.VISION_DAILY_LIMIT ?? 100);

const visionHandler = createVisionExtractHandler({
  db,
  provider: vision,
  providers: {
    recipePhoto: recipeVision,
    meal: mealVision,
  },
  dailyLimit: visionDailyLimit,
});

app.post('/api/vision/extract', bigJson, visionHandler);

// Every call is logged; this reads that log back as counts and an estimated
// cost, so what the model is being spent on can be seen without a query.
app.get(
  '/api/vision/usage',
  createVisionUsageHandler({ db, provider: vision, dailyLimit: visionDailyLimit }),
);

// ——— nutrition labels ———
//
// A photo goes through the model; numbers already read on the device by OCR
// come in through the second route. Both are checked by the same arithmetic
// before anything is offered to the user, so an offline read is held to the
// same standard as an online one.

app.post('/api/labels/extract', bigJson, createLabelExtractHandler({ visionHandler }));
app.post('/api/labels/validate', express.json(), createLabelValidateHandler());

// ——— meal photos ———
//
// A cheap parser extracts visible evidence and portion ranges while a stronger,
// independent call estimates the meal as a whole. Database arithmetic and the
// reconciliation rules live in the route below.

app.post('/api/meals/estimate', bigJson, createMealEstimateHandler({ db, visionHandler }));
app.put('/api/meals/estimate/:id/feedback', createMealFeedbackHandler({ db }));

// ——— recipes ———
//
// A recipe is a list of written lines and a number of servings. Saving one also
// writes the food for a single serving, which is what gets logged. Recipes are
// visible to everyone here; editing stays with whoever added it.

const recipes = createRecipeRoutes({
  db,
  saveFood,
  decorate: (recipe, req) => ({
    ...recipe,
    ratings: ratingsOf(db, recipe.id, req.userId),
    cost: cachedCost(db, recipe.id),
  }),
});

// Liked it, or not again: one rating per person per recipe. See lib/ratings.mjs.
app.put('/api/recipes/:id/rating', (req, res) => {
  try {
    rate(db, req.userId, req.params.id, req.body?.rating);
    res.json(ratingsOf(db, req.params.id, req.userId));
  } catch (error) {
    if (error instanceof RatingError) return res.status(error.status).json({ error: error.message });
    throw error;
  }
});
// Recipes eaten from the plan lately that this person hasn't rated.
app.get('/api/ratings/to-rate', (req, res) => {
  const today = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.today)) ? String(req.query.today) : new Date().toISOString().slice(0, 10);
  res.json(toRate(db, req.userId, today));
});
app.get('/api/recipes', recipes.list);
app.get('/api/recipes/:id', recipes.read);
app.post('/api/recipes', recipes.save);
app.put('/api/recipes/:id', recipes.save);
app.delete('/api/recipes/:id', recipes.remove);

app.post('/api/recipes/price', createRecipePriceHandler({ db }));
app.post('/api/recipes/from-url', createRecipeFromUrlHandler({ db, visionHandler }));
// Up to four pages of a recipe, each its own photo.
app.post(
  '/api/recipes/from-photo',
  express.json({ limit: '12mb' }),
  createRecipeFromPhotoHandler({ db, visionHandler }),
);

// The household's favourite recipe sites: what's new on them, and searching
// them. Shared, like recipes.
const recipeSites = createRecipeSites(db, { fetchPage });
const siteRoute = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (error) {
    if (error instanceof SiteError) return res.status(error.status).json({ error: { message: error.message } });
    console.error(error);
    res.status(500).json({ error: { message: 'Something went wrong.' } });
  }
};
app.get('/api/recipe-sites', siteRoute(() => recipeSites.list()));
app.post('/api/recipe-sites', siteRoute((req) => recipeSites.add(req.body?.url, { userId: req.userId })));
app.delete('/api/recipe-sites/:id', siteRoute((req) => ({ ok: recipeSites.remove(req.params.id) })));
app.get('/api/recipe-sites/posts', siteRoute((req) => recipeSites.posts(String(req.query.q ?? ''))));

// ——— meal plan ———
//
// One plan for the household; servings in it are per person. See lib/mealPlan.mjs.

const planRoute = (fn) => (req, res) => {
  try {
    res.json(fn(req));
  } catch (error) {
    if (error instanceof PlanError) return res.status(error.status).json({ error: error.message });
    throw error;
  }
};

// Everyone who can be planned for: a shared home, so names are no secret here.
app.get('/api/household', (req, res) => res.json(listUsers(db).map(({ id, username }) => ({ id, username }))));

app.get('/api/meal-plan', planRoute((req) => listPlan(db, req.query.from, req.query.to)));
app.post('/api/meal-plan', planRoute((req) => addPlanItem(db, req.body ?? {}, { userId: req.userId })));
app.patch('/api/meal-plan/:id', planRoute((req) => updatePlanItem(db, req.params.id, req.body ?? {})));
app.delete(
  '/api/meal-plan/:id',
  planRoute((req) => {
    removePlanItem(db, req.params.id);
    return { ok: true };
  }),
);
app.post('/api/meal-plan/:id/log', planRoute((req) => logPlanItem(db, req.params.id, req.userId)));

app.get('/api/shopping-list', planRoute((req) => shoppingList(db, req.query.from, req.query.to)));
app.put(
  '/api/shopping-list/checks',
  planRoute((req) => {
    setChecked(db, req.body ?? {}, { userId: req.userId });
    return { ok: true };
  }),
);

// ——— Picnic ———
//
// Groceries from Picnic, on the one account this installation is configured
// with. See lib/picnic.mjs for how the session is kept.

// Off, it has no account to sign in with, so it reports itself not connected.
const picnic = createPicnic({ db, env: PICNIC_ENABLED ? process.env : {} });
createPicnicShoppingTables(db);
createCheckoutTables(db);
createHistoryTables(db);
createSwapTables(db);
const checkSwaps = createSwapChecker(db, picnic);
createPriceTables(db);
const dealFinder = createDealFinder(picnic, {
  similarOf: checkSwaps.similar,
  grade: checkSwaps.gradeOf,
  onRead: (read) => recordPrices(db, pricesFromSearchPage(read, priceDay())),
});
/** The usuals worth checking for deals: everything due, and the most bought. */
const dealUsuals = () => {
  const list = usuals(db);
  return [...list.filter((u) => u.due), ...list.filter((u) => !u.due).slice(0, 40)].slice(0, 60);
};
const suggestProduct = createSuggester((term) => picnic.search(term));

// Price history. See lib/priceHistory.mjs.
const priceDay = () => dayOf();
/** A delivery fetched for the history: its prices too, once it's delivered. */
function keepDeliveryPrices(summary, delivery) {
  if (summary.status !== 'COMPLETED') return;
  recordPrices(db, pricesFromDelivery(delivery, summary.windowStart));
  db.prepare('INSERT OR REPLACE INTO picnic_price_scans (deliveryId, scannedAt) VALUES (?, ?)').run(
    summary.id,
    new Date().toISOString(),
  );
}
/**
 * Once a day, the usuals' prices, unless most were seen today already; and
 * older orders' prices, fifty at a time, until they're all read.
 */
async function priceTick() {
  if (!picnic.status().connected) return;
  const list = dealUsuals();
  const seen = db
    .prepare(`SELECT COUNT(*) AS n FROM picnic_prices WHERE day = ? AND productId IN (SELECT value FROM json_each(?))`)
    .get(priceDay(), JSON.stringify(list.map((u) => u.productId))).n;
  if (list.length && seen < list.length / 2) await dealFinder.usualDeals(list);
  await backfillPrices(db, picnic, { limit: 50 });
}
let pricing = null;
const runPriceTick = () => {
  pricing ??= priceTick()
    .catch((error) => console.error('price history failed:', error?.message ?? error))
    .finally(() => (pricing = null));
};
setTimeout(runPriceTick, 2 * 60_000).unref();
setInterval(runPriceTick, 60 * 60_000).unref();

// The Prices page: what's been kept, worked through. See lib/priceInsights.mjs.
app.get('/api/prices', (req, res) => {
  res.json(priceOverview(db, { usuals: usuals(db) }));
});
app.get('/api/prices/products/:id', (req, res) => {
  const found = productPrices(db, req.params.id);
  if (!found) return res.status(404).json({ error: 'No prices kept for that yet.' });
  res.json(found);
});

/** An async handler whose PicnicErrors become a status and a code the client can act on. */
const picnicRoute = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (error) {
    if (error instanceof PicnicError) {
      return res
        .status(error.status)
        .json({ error: { message: error.message, code: error.code, details: error.details ?? null } });
    }
    if (error instanceof PlanError) return res.status(error.status).json({ error: error.message });
    console.error('picnic route failed:', error);
    res.status(500).json({ error: 'Something went wrong talking to Picnic.' });
  }
};

function picnicNotConnected() {
  throw new PicnicError('not_connected', 'Picnic is not connected.', { status: 409 });
}

/** A product count from a request: a whole number from 1 to 50, or 1. */
const countOf = (value) => {
  const n = Number(value ?? 1);
  return Number.isInteger(n) && n >= 1 && n <= 50 ? n : 1;
};

app.get('/api/picnic/status', (req, res) => res.json(picnic.status()));
app.post('/api/picnic/connect', picnicRoute(() => picnic.connect()));
app.post('/api/picnic/verify', picnicRoute((req) => picnic.verify(req.body?.code ?? '')));
app.post('/api/picnic/disconnect', picnicRoute(() => picnic.disconnect()));

app.get(
  '/api/picnic/search',
  picnicRoute(async (req) => {
    const q = String(req.query.q ?? '').trim();
    if (!q) return [];
    const results = await picnic.search(q);
    recordPrices(db, pricesFromSearch(results, priceDay()));
    return results;
  }),
);
// The details, plus the food they'd make: null when the page has no nutrition
// to read, which is most fresh produce.
app.get(
  '/api/picnic/products/:id',
  picnicRoute(async (req) => {
    const details = await picnic.product(req.params.id);
    return { ...details, food: picnicFood(details, { name: String(req.query.name ?? '') }) };
  }),
);

// Into the food database, shared like any packaged product. Picnic's details
// page comes back without the product's name, so the caller sends the one
// search showed.
app.post(
  '/api/picnic/products/:id/food',
  picnicRoute(async (req) => {
    const details = await picnic.product(req.params.id);
    const food = picnicFood(details, { name: String(req.body?.name ?? '').trim() });
    if (!food) {
      throw new PicnicError('no_nutrition', 'Picnic lists no nutrition for this product.', { status: 422 });
    }
    saveFood({ ...food, ownerId: null });
    return db.prepare('SELECT * FROM foods WHERE id = ?').get(food.id);
  }),
);

const IMAGE_SIZES = new Set(['tiny', 'small', 'medium', 'large', 'extra-large']);
app.get('/api/picnic/images/:id/:size', async (req, res) => {
  const { id, size } = req.params;
  if (!/^[A-Za-z0-9_-]+$/.test(id) || !IMAGE_SIZES.has(size)) return res.status(400).end();
  try {
    const image = await picnic.image(id, size);
    // Product images don't change under an id, so the browser can keep them.
    res.set('Content-Type', 'image/png');
    res.set('Cache-Control', 'private, max-age=604800, immutable');
    res.send(Buffer.from(new Uint8Array(image)));
  } catch (error) {
    res.status(error instanceof PicnicError ? error.status : 502).end();
  }
});

app.get('/api/picnic/cart', picnicRoute(() => picnic.cart()));
app.post(
  '/api/picnic/cart',
  picnicRoute((req) => picnic.addToCart(String(req.body?.productId ?? ''), countOf(req.body?.count))),
);
app.delete(
  '/api/picnic/cart/:productId',
  picnicRoute((req) => picnic.removeFromCart(req.params.productId, countOf(req.query.count))),
);
app.delete('/api/picnic/cart', picnicRoute(() => picnic.clearCart()));

// The week's shopping list with a Picnic product on each line.
app.get(
  '/api/shopping-list/picnic',
  picnicRoute((req) => {
    picnic.status().connected || picnicNotConnected();
    return withProducts(db, shoppingList(db, req.query.from, req.query.to), suggestProduct);
  }),
);

// What the week's packs leave over, smaller or larger packs that leave less,
// and recipes that would use up the rest.
app.get(
  '/api/shopping-list/picnic/less-waste',
  picnicRoute(async (req) => {
    picnic.status().connected || picnicNotConnected();
    const { from, to } = req.query;
    const list = await withProducts(db, shoppingList(db, from, to), suggestProduct);
    const planned = new Set(
      db
        .prepare('SELECT recipeId FROM meal_plan_items WHERE date BETWEEN ? AND ? AND recipeId IS NOT NULL')
        .all(from, to)
        .map((r) => r.recipeId),
    );
    const lines = await lessWaste(db, list, {
      similar: checkSwaps.similar,
      search: async (term) => (await suggestProduct.results(term)).map(productFrom),
      planned,
    });
    return { lines };
  }),
);

// One recipe's ingredients, for some number of servings, with a Picnic product
// on each line: shopping for a recipe without planning it first.
app.get(
  '/api/picnic/recipes/:id/shopping',
  picnicRoute((req) => {
    picnic.status().connected || picnicNotConnected();
    return withProducts(db, recipeShoppingList(db, req.params.id, req.query.servings), suggestProduct);
  }),
);

// What a recipe costs a serving at Picnic's prices, worked out when asked and
// kept for a week. See lib/recipeCost.mjs.
app.get(
  '/api/picnic/recipes/:id/cost',
  picnicRoute(async (req) => {
    picnic.status().connected || picnicNotConnected();
    if (!db.prepare('SELECT 1 FROM recipes WHERE id = ?').get(req.params.id)) throw new PlanError('No such recipe.', 404);
    return (req.query.refresh !== '1' && cachedCost(db, req.params.id)) || costRecipe(db, req.params.id, { suggest: suggestProduct });
  }),
);

// Remembering which product a line is bought as, for the whole household.
app.put(
  '/api/picnic/choices',
  picnicRoute((req) => {
    const { itemKey, product } = req.body ?? {};
    if (!itemKey || !product?.id || !product?.name) throw new PlanError('itemKey and product are required');
    setChoice(db, String(itemKey), productFrom(product), { userId: req.userId });
    return { ok: true };
  }),
);
app.delete(
  '/api/picnic/choices/:itemKey',
  picnicRoute((req) => {
    clearChoice(db, req.params.itemKey);
    return { ok: true };
  }),
);

// Everything on the list that isn't ticked off and has a chosen product, into
// the cart in one request.
app.post(
  '/api/shopping-list/picnic/cart',
  picnicRoute(async (req) => {
    const list = await withProducts(db, shoppingList(db, req.body?.from, req.body?.to), suggestProduct);
    const additions = cartAdditions(list.items);
    if (additions.length === 0) throw new PlanError('Nothing on the list has a product chosen yet.');
    const cart = await picnic.addProducts(additions);
    return { added: additions.reduce((sum, a) => sum + a.quantity, 0), cart };
  }),
);

app.get('/api/picnic/slots', picnicRoute(() => picnic.slots()));
app.put(
  '/api/picnic/slot',
  picnicRoute((req) => {
    const slotId = String(req.body?.slotId ?? '');
    if (!slotId) throw new PlanError('slotId is required');
    return picnic.setSlot(slotId);
  }),
);

// ——— Picnic: a new order ———
//
// Past orders and usuals to build the next one from. The history is brought up
// to date when it's more than a few minutes old; see lib/picnicHistory.mjs.

const HISTORY_FRESH_MS = 10 * 60 * 1000;
let historySyncedAt = 0;
let historySync = null;

app.get(
  '/api/picnic/new-order',
  picnicRoute(async (req) => {
    picnic.status().connected || picnicNotConnected();
    if (req.query.refresh === '1' || Date.now() - historySyncedAt > HISTORY_FRESH_MS) {
      // Two people opening the screen at once share one sync rather than racing.
      historySync ??= syncHistory(db, picnic, { onDelivery: keepDeliveryPrices }).finally(() => (historySync = null));
      await historySync;
      historySyncedAt = Date.now();
    }
    // This week's deals take a request per product the first time; starting
    // them now means the Deals tab is usually ready when it's opened.
    dealFinder.usualDeals(dealUsuals()).catch(() => {});
    return { orders: pastOrders(db), usuals: usuals(db) };
  }),
);

// Usuals on a deal this week.
app.get(
  '/api/picnic/deals',
  picnicRoute(async () => {
    picnic.status().connected || picnicNotConnected();
    return { usuals: await dealFinder.usualDeals(dealUsuals()) };
  }),
);

// Prices, deals and cheaper ways to buy a draft order.
app.post(
  '/api/picnic/price-check',
  picnicRoute(async (req) => {
    picnic.status().connected || picnicNotConnected();
    const items = (Array.isArray(req.body?.items) ? req.body.items : [])
      .map((i) => ({
        productId: String(i?.productId ?? ''),
        name: String(i?.name ?? '').slice(0, 200),
        unitQuantity: i?.unitQuantity ? String(i.unitQuantity).slice(0, 100) : null,
        quantity: countOf(i?.quantity),
      }))
      .filter((i) => /^s?\d+$/.test(i.productId) && i.name)
      .slice(0, 100);
    const regulars = new Set(usuals(db).filter((u) => u.orders >= 2).map((u) => u.productId));
    return { results: await dealFinder.check(items, { regulars }) };
  }),
);

// "Make me an order": due usuals and a few new recipes from the household's
// sites, as a draft. See lib/lazyOrder.mjs. Uses the fast text model, like
// the assistant; ORDER_MODEL moves it.
const lazyOrder = createLazyOrder({
  db,
  model: createVisionProvider({
    model: process.env.ORDER_MODEL ?? 'gemini-3.5-flash-lite',
    thinkingLevel: process.env.ORDER_THINKING_LEVEL ?? 'low',
  }),
  sites: recipeSites,
  search: (term) => suggestProduct.results(term),
  dailyLimit: Number(process.env.ORDER_DAILY_LIMIT ?? 20),
});
const orderRoute = (fn) =>
  picnicRoute(async (req) => {
    try {
      return await fn(req);
    } catch (error) {
      if (error instanceof OrderError) throw new PlanError(error.message, error.status);
      if (error instanceof VisionError) {
        console.error('AI order failed:', error.code, error.message);
        throw new PlanError(
          error.code === 'rate_limited' || error.code === 'provider_error'
            ? 'The AI is busy. Try again in a moment.'
            : error.code === 'timeout'
              ? 'The AI took too long. Try again.'
              : "The AI couldn't put an order together. Try again.",
          502,
        );
      }
      throw error;
    }
  });
app.post(
  '/api/picnic/lazy-order',
  orderRoute(async (req) => {
    picnic.status().connected || picnicNotConnected();
    // History first, so "due" is current.
    if (Date.now() - historySyncedAt > HISTORY_FRESH_MS) {
      historySync ??= syncHistory(db, picnic, { onDelivery: keepDeliveryPrices }).finally(() => (historySync = null));
      await historySync;
      historySyncedAt = Date.now();
    }
    const { dinners, servings, wish } = req.body ?? {};
    return lazyOrder.build({ dinners, servings, wish, userId: req.userId, abTarget: goalFor(db, req.userId) });
  }),
);
app.post(
  '/api/picnic/lazy-order/recipes',
  orderRoute((req) => lazyOrder.keep(req.body?.recipes, { plan: req.body?.plan !== false, userId: req.userId, saveFood })),
);

// A whole draft order into the cart, added to whatever is already there.
app.post(
  '/api/picnic/cart/bulk',
  picnicRoute(async (req) => {
    const items = (Array.isArray(req.body?.items) ? req.body.items : [])
      .map((i) => ({ productId: String(i?.productId ?? ''), quantity: countOf(i?.quantity) }))
      .filter((i) => /^s?\d+$/.test(i.productId));
    if (items.length === 0) throw new PlanError('Nothing to add.');
    return picnic.addProducts(items.slice(0, 200));
  }),
);

// Each product's Nutri-Score, with better-graded swaps for a D or E. The first
// check of an order takes a while; after that it's kept.
app.post(
  '/api/picnic/nutri-check',
  picnicRoute(async (req) => {
    picnic.status().connected || picnicNotConnected();
    const products = (Array.isArray(req.body?.products) ? req.body.products : [])
      .map((p) => ({ productId: String(p?.productId ?? ''), name: String(p?.name ?? '').slice(0, 200) }))
      .filter((p) => /^s?\d+$/.test(p.productId))
      .slice(0, 100);
    // During an A/B month, C items are worth swapping too.
    return { results: await checkSwaps(products, { alsoC: goalFor(db, req.userId) != null }) };
  }),
);

// What's in the cart, graded: each product's Nutri-Score, kept for a month.
app.get(
  '/api/picnic/cart/grades',
  picnicRoute(async () => {
    picnic.status().connected || picnicNotConnected();
    const cart = await picnic.cart();
    const products = (cart.items ?? []).flatMap((line) => (line.items ?? []).map((a) => ({ productId: a.id, name: a.name })));
    const unique = [...new Map(products.map((p) => [p.productId, p])).values()].filter((p) => /^s?\d+$/.test(p.productId));
    const grades = await mapLimited(unique, 3, async (p) => ({ productId: p.productId, grade: await checkSwaps.gradeOf(p) }));
    return { grades };
  }),
);

// ——— Picnic checkout ———
//
// Each step is a request someone makes; see lib/picnicCheckout.mjs.

app.post(
  '/api/picnic/checkout',
  picnicRoute(async (req) => ({
    ...(await startCheckout(db, picnic, { resolveKey: req.body?.resolveKey, userId: req.userId })),
    minimumOrder: (await picnic.minimumOrder())?.minimum_order_value ?? null,
  })),
);
app.post(
  '/api/picnic/checkout/:orderId/pay',
  picnicRoute((req) =>
    payCheckout(db, picnic, {
      orderId: req.params.orderId,
      returnUrl: returnUrlFor(String(req.body?.origin ?? ''), req.get('host'), req.params.orderId),
    }),
  ),
);
app.get('/api/picnic/checkout/:orderId', picnicRoute((req) => checkoutState(db, picnic, req.params.orderId)));
app.post('/api/picnic/checkout/:orderId/cancel', picnicRoute((req) => cancelPayment(db, picnic, req.params.orderId)));
app.post('/api/picnic/checkout/:orderId/confirm', picnicRoute((req) => confirmCheckout(db, picnic, req.params.orderId)));

// Payments from the Picnic wallet, a page of them at a time.
app.get(
  '/api/picnic/wallet',
  picnicRoute((req) => picnic.wallet(Math.max(1, Math.min(50, Number(req.query.page) || 1)))),
);
app.get(
  '/api/picnic/wallet/:id',
  picnicRoute(async (req) => {
    const detail = await picnic.walletTransaction(req.params.id);
    // Order lines carry their price in cents; the articles inside them don't.
    return {
      deliveryId: detail.delivery_id ?? null,
      lines: (detail.shop_items ?? []).map((line) => ({
        name: line.items?.map((a) => a.name).join(', ') ?? '',
        quantity: line.items?.[0]?.decorators?.find((d) => d.type === 'QUANTITY')?.quantity ?? 1,
        price: line.display_price ?? line.price ?? null,
      })),
    };
  }),
);

app.put(
  '/api/picnic/deliveries/:id/rating',
  picnicRoute(async (req) => {
    const rating = Number(req.body?.rating);
    if (!Number.isInteger(rating) || rating < 0 || rating > 10) throw new PlanError('rating must be 0 to 10');
    await picnic.rateDelivery(req.params.id, rating);
    return { ok: true };
  }),
);
app.post(
  '/api/picnic/deliveries/:id/cancel',
  picnicRoute(async (req) => {
    await picnic.cancelDelivery(req.params.id);
    return { ok: true };
  }),
);
app.post(
  '/api/picnic/deliveries/:id/invoice',
  picnicRoute(async (req) => {
    await picnic.emailInvoice(req.params.id);
    return { ok: true };
  }),
);

// Most recent first. There can be hundreds; nobody scrolls past the last few.
app.get('/api/picnic/deliveries', picnicRoute(async () => (await picnic.deliveries()).slice(0, 30)));
// A delivery on its way. See lib/picnicTracking.mjs. The planned route
// barely changes while it's out, so it's asked for every few minutes, and
// only once Picnic gives a position.
const routes = new Map();
async function tracking(id) {
  const position = await picnic.position(id);
  if (!position) return null;
  let route = routes.get(id);
  if (!route || Date.now() - route.at > 5 * 60 * 1000) {
    const scenario = await picnic.scenario(id);
    route = { at: Date.now(), scenario: scenario ?? route?.scenario ?? null };
    routes.set(id, route);
    for (const [key, value] of routes) if (Date.now() - value.at > 6 * 60 * 60 * 1000) routes.delete(key);
  }
  return trackingOf({ position, scenario: route.scenario });
}
app.get(
  '/api/picnic/deliveries/:id/tracking',
  picnicRoute((req) => tracking(req.params.id)),
);
app.get(
  '/api/picnic/deliveries/:id',
  picnicRoute(async (req) => {
    const delivery = await picnic.delivery(req.params.id);
    const live = ['CURRENT', 'IN_PROGRESS'].includes(delivery.status);
    return {
      id: delivery.id ?? delivery.delivery_id,
      status: delivery.status,
      createdAt: delivery.creation_time,
      window: { start: delivery.slot?.window_start ?? null, end: delivery.slot?.window_end ?? null },
      eta: delivery.eta2 ?? null,
      delivered: delivery.delivery_time ?? null,
      tracking: live ? await tracking(delivery.id ?? delivery.delivery_id) : null,
      // Per-item prices on a past delivery aren't in cents, so only names and counts are passed on.
      items: delivery.orders.flatMap((order) =>
        order.items.flatMap((line) =>
          line.items.map((article) => ({
            id: article.id,
            name: article.name,
            unitQuantity: article.unit_quantity,
            imageId: article.image_ids?.[0] ?? null,
            quantity: article.decorators?.find((d) => d.type === 'QUANTITY')?.quantity ?? 1,
          })),
        ),
      ),
    };
  }),
);

// ——— assistant ———
//
// A conversation with the model about the household's food, planning and
// Picnic. Changes it proposes wait for the person to approve them. See
// lib/assistant.mjs.

const assistant = createAssistant({
  db,
  picnic,
  model: createChatModel(),
  dailyLimit: Number(process.env.ASSISTANT_DAILY_LIMIT ?? 300),
  finder: createRecipeFinder({ db, sites: recipeSites, saveFood }),
  planning: PICNIC_ENABLED,
});

const ASSISTANT_STATUS = { unconfigured: 503, quota_exceeded: 429, rate_limited: 429, timeout: 504 };
const ASSISTANT_MESSAGES = {
  quota_exceeded: "That's today's limit for the assistant. Try again tomorrow.",
  timeout: 'The model took too long to answer. Try again.',
  rate_limited: 'The model is busy. Try again in a moment.',
  provider_error: 'The model is busy. Try again in a moment.',
  unconfigured: 'The assistant is not set up on this server.',
  default: 'The assistant could not answer just now.',
};

const assistantRoute = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (error) {
    if (error instanceof ToolError) return res.status(409).json({ error: { message: error.message } });
    if (error?.name === 'VisionError') {
      // Handled, but worth seeing in the logs: a timeout here looked like silence.
      console.error(`assistant model failed: ${error.code} ${error.message}`);
      return res
        .status(ASSISTANT_STATUS[error.code] ?? 502)
        .json({ error: { code: error.code, message: ASSISTANT_MESSAGES[error.code] ?? ASSISTANT_MESSAGES.default } });
    }
    console.error('assistant failed:', error);
    res.status(500).json({ error: { message: 'Something went wrong.' } });
  }
};

app.get('/api/assistant', (req, res) =>
  res.json({ ...assistant.state(req.userId), configured: assistant.model.configured }),
);
app.post(
  '/api/assistant/messages',
  // The person's A/B month comes from here, not from what the page says.
  assistantRoute((req) =>
    assistant.send(req.userId, req.body?.text, {
      ...(req.body?.context ?? {}),
      abTarget: goalFor(db, req.userId, req.body?.context?.today),
    }),
  ),
);
app.post('/api/assistant/decisions', assistantRoute((req) => assistant.decide(req.userId, req.body?.decisions)));
app.delete('/api/assistant', (req, res) => res.json(assistant.reset(req.userId)));

// ——— progress photos ———

const photoPath = (id) => path.join(PHOTOS_DIR, `${id}.jpg`);

app.get('/api/photos', (req, res) => {
  res.json(
    db.prepare('SELECT * FROM photos WHERE userId = ? ORDER BY date, createdAt').all(req.userId),
  );
});

// Raw JPEG body; date in the query string. Client compresses before upload.
app.post('/api/photos', express.raw({ type: 'image/jpeg', limit: '10mb' }), (req, res) => {
  const { date } = req.query;
  if (!isDate(date)) return res.status(400).json({ error: 'bad date' });
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
    return res.status(400).json({ error: 'no image' });
  }
  const photo = { id: newId(), date, createdAt: new Date().toISOString(), userId: req.userId };
  fs.writeFileSync(photoPath(photo.id), req.body);
  db.prepare('INSERT INTO photos (id, date, createdAt, userId) VALUES (@id, @date, @createdAt, @userId)').run(
    photo,
  );
  res.json(photo);
});

// The id must be one we issued — never a path fragment from the client — and it
// must be this user's. A photo of someone is the most private thing here, and
// the id is the only thing standing between it and anyone who guesses one.
function knownPhoto(req, res) {
  const row = db
    .prepare('SELECT * FROM photos WHERE id = ? AND userId = ?')
    .get(req.params.id, req.userId);
  if (!row) res.status(404).json({ error: 'not found' });
  return row;
}

app.get('/api/photos/:id/image', (req, res) => {
  const row = knownPhoto(req, res);
  if (!row) return;
  res.set('Cache-Control', 'private, max-age=31536000, immutable'); // content never changes
  res.sendFile(photoPath(row.id));
});

app.patch('/api/photos/:id', (req, res) => {
  const row = knownPhoto(req, res);
  if (!row) return;
  if (!isDate(req.body?.date)) return res.status(400).json({ error: 'bad date' });
  db.prepare('UPDATE photos SET date = ? WHERE id = ?').run(req.body.date, row.id);
  res.json({ ...row, date: req.body.date });
});

app.delete('/api/photos/:id', (req, res) => {
  const row = knownPhoto(req, res);
  if (!row) return;
  fs.rmSync(photoPath(row.id), { force: true });
  db.prepare('DELETE FROM photos WHERE id = ?').run(row.id);
  res.json({ ok: true });
});

// ——— body measurements ———

app.get('/api/measurements', (req, res) => {
  res.json(
    db.prepare('SELECT * FROM measurements WHERE userId = ? ORDER BY date, site').all(req.userId),
  );
});

app.put('/api/measurements', (req, res) => {
  const { date, site, valueCm } = req.body ?? {};
  if (!isDate(date) || !site || !Number.isFinite(Number(valueCm))) {
    return res.status(400).json({ error: 'date, site and value required' });
  }
  const existing = db
    .prepare('SELECT id FROM measurements WHERE date = ? AND site = ? AND userId = ?')
    .get(date, site, req.userId);
  const id = existing?.id ?? newId();
  db.prepare(
    'INSERT OR REPLACE INTO measurements (id, date, site, valueCm, userId) VALUES (?, ?, ?, ?, ?)',
  ).run(id, date, site, Number(valueCm), req.userId);
  res.json({ id, date, site, valueCm: Number(valueCm) });
});

app.delete('/api/measurements/:id', (req, res) => {
  db.prepare('DELETE FROM measurements WHERE id = ? AND userId = ?').run(req.params.id, req.userId);
  res.json({ ok: true });
});

// ——— evening reminder ———
//
// A push at your chosen hour, only when the day is still empty and unclosed.
// Needs a VAPID key pair (fly secrets set VAPID_PUBLIC_KEY=... VAPID_PRIVATE_KEY=...);
// without one the feature reports itself unavailable instead of half-working.

const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY;
const pushReady = !!(VAPID_PUBLIC && VAPID_PRIVATE);
if (pushReady) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:nobody@example.com',
    VAPID_PUBLIC,
    VAPID_PRIVATE,
  );
} else {
  console.log('Push reminders disabled: set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY to enable.');
}

app.get('/api/push/config', (req, res) => {
  res.json({
    enabled: pushReady,
    publicKey: VAPID_PUBLIC ?? null,
    subscriptions: db
      .prepare('SELECT COUNT(*) AS c FROM push_subscriptions WHERE userId = ?')
      .get(req.userId).c,
  });
});

app.post('/api/push/subscribe', (req, res) => {
  const { endpoint, keys } = req.body ?? {};
  if (!endpoint || !keys?.p256dh || !keys?.auth) {
    return res.status(400).json({ error: 'incomplete subscription' });
  }
  db.prepare(
    `INSERT OR REPLACE INTO push_subscriptions (endpoint, p256dh, auth, createdAt, userId)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(endpoint, keys.p256dh, keys.auth, new Date().toISOString(), req.userId);
  res.json({ ok: true });
});

app.post('/api/push/unsubscribe', (req, res) => {
  if (req.body?.endpoint) {
    db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND userId = ?').run(
      req.body.endpoint,
      req.userId,
    );
  }
  res.json({ ok: true });
});

app.post('/api/push/test', async (req, res) => {
  const sent = await sendReminder(req.userId, 'Bend It!', 'Reminders are working.');
  res.json({ sent });
});

/** Sends to one person's devices — never to everyone's. */
async function sendReminder(userId, title, body, { url, tag } = {}) {
  if (!pushReady) return 0;
  const subs = db.prepare('SELECT * FROM push_subscriptions WHERE userId = ?').all(userId);
  let sent = 0;
  for (const sub of subs) {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        JSON.stringify({ title, body, url, tag }),
      );
      sent++;
    } catch (err) {
      // 404/410 mean the browser threw the subscription away; stop trying.
      if (err?.statusCode === 404 || err?.statusCode === 410) {
        db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(sub.endpoint);
      } else {
        console.error('push failed:', err?.statusCode ?? '', err?.message ?? err);
      }
    }
  }
  return sent;
}

/** The user's own wall-clock date and hour, wherever they are. */
function localNow(timezone, at = new Date()) {
  const zone = timezone || 'UTC';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
  }).formatToParts(at);
  const get = (type) => parts.find((p) => p.type === type)?.value ?? '';
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) % 24 };
}

/** True when the day deserves a nudge: nothing logged and not marked done. */
function dayNeedsNudge(userId, date) {
  const logged = db
    .prepare('SELECT 1 FROM food_log WHERE date = ? AND userId = ? LIMIT 1')
    .get(date, userId);
  const done = db.prepare('SELECT 1 FROM day_done WHERE date = ? AND userId = ?').get(date, userId);
  return !logged && !done;
}

/** The last date each user was nudged, so nobody gets two in a day. */
const lastReminded = new Map();

async function reminderTick() {
  if (!pushReady) return;
  // Everyone who asked for a reminder, each in their own timezone and at their
  // own hour — one person's evening is another's afternoon.
  const profiles = db.prepare('SELECT * FROM profile WHERE reminderHour IS NOT NULL').all();
  for (const profile of profiles) {
    const { date, hour } = localNow(profile.timezone);
    if (hour !== profile.reminderHour || lastReminded.get(profile.userId) === date) continue;
    if (!dayNeedsNudge(profile.userId, date)) continue;
    lastReminded.set(profile.userId, date);
    await sendReminder(profile.userId, "Today isn't logged", 'A minute now beats guessing tomorrow.');
  }
}

// Before Picnic's cutoff for the next delivery. See lib/picnicReminder.mjs.
const picnicReminders = createPicnicReminders({ db, picnic, send: sendReminder });
app.get('/api/picnic/reminder', async (req, res) => {
  res.json({
    hoursBefore: reminderFor(db, req.userId),
    push: pushReady,
    next: picnic.status().connected ? await picnicReminders.next() : null,
  });
});
app.put('/api/picnic/reminder', (req, res) => {
  try {
    res.json({ hoursBefore: setReminder(db, req.userId, req.body?.hoursBefore ?? null) });
  } catch (error) {
    res.status(error.status ?? 500).json({ error: error.message });
  }
});

// What the Picnic screen opens on. See lib/picnicHome.mjs. `from` and `to` are
// the week whose plan to count, in the viewer's own days.
app.get(
  '/api/picnic/home',
  picnicRoute(async (req) => {
    picnic.status().connected || picnicNotConnected();
    const { from, to } = req.query;
    // Only what someone picked a product for: counting needn't search Picnic.
    const plan =
      from && to
        ? (await withProducts(db, shoppingList(db, from, to), async () => null)).items.filter(
            (i) => !i.checked && i.choice,
          ).length
        : 0;
    return picnicHome({
      next: () => picnicReminders.next(),
      deliveries: () => picnic.deliveries(),
      track: (id) => tracking(id),
      usualsDue: usuals(db).filter((u) => u.due).length,
      dealCount: async () => (await dealFinder.usualDeals(dealUsuals())).length,
      planCount: plan,
    });
  }),
);

// Every five minutes: cheap, and fine-grained enough for an hourly trigger.
// The household's Picnic sign-in: renewed where it can be, and everyone told
// when it's about to end or has, as it's shared. See lib/picnic.mjs.
function sessionMessage(warning, expiresAt) {
  if (warning === 'ended') return { title: 'Picnic is signed out', body: 'Tap to sign in again.' };
  const when = new Date(expiresAt).toLocaleString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    ...(warning === 'day' && { hour: '2-digit', minute: '2-digit' }),
    timeZone: 'Europe/Amsterdam',
  });
  return { title: `Picnic sign-in ends ${when.replaceAll(',', '')}`, body: 'Tap to sign in again.' };
}
async function tellEveryone({ title, body }) {
  for (const { userId } of db.prepare('SELECT DISTINCT userId FROM push_subscriptions').all()) {
    await sendReminder(userId, title, body, { url: '/picnic', tag: 'bendit-picnic-session' });
  }
}
picnic.onSessionEnded(() => void tellEveryone(sessionMessage('ended')).catch(() => {}));
async function picnicSessionTick() {
  const due = await picnic.checkSession();
  if (due) await tellEveryone(sessionMessage(due.warning, due.expiresAt));
}
setInterval(() => {
  picnicSessionTick().catch((error) => console.error('picnic session check failed:', error?.message ?? error));
}, 30 * 60_000).unref();
setTimeout(() => void picnicSessionTick().catch(() => {}), 60_000).unref();

if (pushReady) {
  setInterval(() => {
    void reminderTick();
    picnicReminders.tick().catch((error) => console.error('picnic reminder failed:', error?.message ?? error));
  }, 5 * 60_000).unref();
}


// ——— backup & export ———

// RFC 4180: quote every field, double the quotes inside.
const csv = (rows) =>
  rows.map((row) => row.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n') + '\r\n';

function sendCsv(res, filename, rows) {
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(csv(rows));
}

app.get('/api/export/food-log.csv', (req, res) => {
  const rows = db
    .prepare(`SELECT l.date, l.meal, COALESCE(f.name, l.label, '') AS item, f.brand,
                     l.servings, f.servingLabel, l.caloriesCached,
                     COALESCE(l.proteinCached, f.protein * l.servings) AS protein,
                     COALESCE(l.carbsCached, f.carbs * l.servings) AS carbs,
                     COALESCE(l.fatCached, f.fat * l.servings) AS fat,
                     COALESCE(l.fiberCached, f.fiber100 * f.servingGrams / 100 * l.servings) AS fiber
              FROM food_log l LEFT JOIN foods f ON f.id = l.foodId
              WHERE l.userId = ?
              ORDER BY l.date, l.meal, l.rowid`)
    .all(req.userId);
  sendCsv(res, 'bendit-food-log.csv', [
    ['date', 'meal', 'item', 'brand', 'servings', 'serving', 'calories', 'protein_g', 'carbs_g', 'fat_g', 'fiber_g'],
    ...rows.map((r) => [
      r.date,
      r.meal,
      r.item,
      r.brand,
      r.servings,
      r.servingLabel,
      Math.round(r.caloriesCached),
      r.protein == null ? '' : +r.protein.toFixed(1),
      r.carbs == null ? '' : +r.carbs.toFixed(1),
      r.fat == null ? '' : +r.fat.toFixed(1),
      r.fiber == null ? '' : +r.fiber.toFixed(1),
    ]),
  ]);
});

app.get('/api/export/weights.csv', (req, res) => {
  const rows = db
    .prepare('SELECT date, weightKg FROM weights WHERE userId = ? ORDER BY date')
    .all(req.userId);
  sendCsv(res, 'bendit-weights.csv', [
    ['date', 'weight_kg', 'weight_lb'],
    ...rows.map((r) => [r.date, r.weightKg, +(r.weightKg / 0.45359237).toFixed(2)]),
  ]);
});

app.get('/api/export/exercise.csv', (req, res) => {
  const rows = db
    .prepare(
      'SELECT date, name, minutes, caloriesBurned FROM exercise_log WHERE userId = ? ORDER BY date',
    )
    .all(req.userId);
  sendCsv(res, 'bendit-exercise.csv', [
    ['date', 'activity', 'minutes', 'calories_burned'],
    ...rows.map((r) => [r.date, r.name, r.minutes, Math.round(r.caloriesBurned)]),
  ]);
});

app.get('/api/export/measurements.csv', (req, res) => {
  const rows = db
    .prepare('SELECT date, site, valueCm FROM measurements WHERE userId = ? ORDER BY date, site')
    .all(req.userId);
  sendCsv(res, 'bendit-measurements.csv', [
    ['date', 'site', 'cm', 'inches'],
    ...rows.map((r) => [r.date, r.site, r.valueCm, +(r.valueCm / 2.54).toFixed(2)]),
  ]);
});

app.get('/api/export/fasts.csv', (req, res) => {
  const rows = db
    .prepare('SELECT startedAt, endedAt, goalHours FROM fasts WHERE userId = ? ORDER BY startedAt')
    .all(req.userId);
  sendCsv(res, 'bendit-fasts.csv', [
    ['started_at', 'ended_at', 'hours', 'goal_hours'],
    ...rows.map((r) => [
      r.startedAt,
      r.endedAt ?? '',
      r.endedAt ? +((Date.parse(r.endedAt) - Date.parse(r.startedAt)) / HOUR_MS).toFixed(2) : '',
      r.goalHours ?? '',
    ]),
  ]);
});

// Everything, in one file: a consistent copy of the database plus the photos.
// db.backup() rather than reading the file directly — with WAL on, a plain copy
// can catch a write half-finished.
//
// This is the whole database, everyone's rows included, so it is not something
// to hand to one user of a shared server. It stays available because it is the
// only real backup, and the app is a household's rather than a stranger's — but
// the photos in it are only ever the requester's.
app.get('/api/backup', async (req, res) => {
  const stamp = new Date().toISOString().slice(0, 10);
  const tmp = path.join(os.tmpdir(), `bendit-backup-${Date.now()}.db`);
  try {
    await db.backup(tmp);
    // The Picnic session is a sign-in to a shop, not data; it stays on the server.
    const copy = new Database(tmp);
    copy.exec('DELETE FROM picnic_session');
    copy.close();
  } catch (err) {
    console.error('backup failed:', err?.message ?? err);
    return res.status(500).json({ error: 'Could not copy the database.' });
  }

  res.set('Content-Type', 'application/zip');
  res.set('Content-Disposition', `attachment; filename="bendit-backup-${stamp}.zip"`);

  const archive = new ZipArchive({ zlib: { level: 9 } });
  const cleanup = () => fs.rmSync(tmp, { force: true });
  archive.on('error', (err) => {
    console.error('backup archive failed:', err?.message ?? err);
    cleanup();
    res.destroy();
  });
  archive.on('close', cleanup);
  req.on('close', cleanup);

  archive.pipe(res);
  archive.file(tmp, { name: 'bendit.db' });
  for (const row of db.prepare('SELECT id, date FROM photos WHERE userId = ? ORDER BY date').all(req.userId)) {
    const file = photoPath(row.id);
    if (fs.existsSync(file)) archive.file(file, { name: `photos/${row.date}-${row.id}.jpg` });
  }
  archive.append(
    `Bend It! backup — ${new Date().toISOString()}\n\n` +
      `bendit.db   SQLite database (open with any SQLite tool)\n` +
      `photos/     progress photos, named by date\n\n` +
      `To restore: stop the app, put bendit.db where SQLITE_PATH points,\n` +
      `and the photos into the "photos" folder beside it.\n`,
    { name: 'README.txt' },
  );
  await archive.finalize();
});

app.delete('/api/all', (req, res) => {
  // Read the photo ids before the rows go, or the files are left on the volume
  // with nothing pointing at them.
  const photos = db.prepare('SELECT id FROM photos WHERE userId = ?').all(req.userId);
  db.transaction(() => {
    // Keep anonymous usage rows so deleting data cannot reset the model quota,
    // but remove every field that can describe or link this person's meal.
    scrubVisionRequestsForUser(db, req.userId);
    db.prepare(
      'DELETE FROM meal_template_items WHERE templateId IN (SELECT id FROM meal_templates WHERE userId = ?)',
    ).run(req.userId);
    for (const table of USER_TABLES) {
      db.prepare(`DELETE FROM ${table} WHERE userId = ?`).run(req.userId);
    }
    for (const row of photos) fs.rmSync(photoPath(row.id), { force: true });
    // Your own foods go with you. The shared reference data — 300,000 products
    // and everything with a barcode — is the app's, not yours to erase.
    db.prepare('DELETE FROM foods WHERE ownerId = ?').run(req.userId);
  })();
  res.json({ ok: true });
});

// ——— static files (built client) ———

const PUBLIC_DIR = path.join(__dirname, 'public');
if (fs.existsSync(PUBLIC_DIR)) {
  app.use(
    express.static(PUBLIC_DIR, {
      setHeaders(res, filePath) {
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.set('Cache-Control', 'public, max-age=31536000, immutable');
        }
      },
    }),
  );
  // SPA fallback for React Router paths.
  app.use((req, res) => {
    if (req.method === 'GET' && !req.path.startsWith('/api/')) {
      return res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
    }
    res.status(404).json({ error: 'not found' });
  });
}

app.listen(PORT, () => {
  console.log(`bendit server on :${PORT}, db at ${DB_PATH}`);
});
