import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUser, createUsersTable } from './lib/users.mjs';

// The whole server, started the way it starts in production, with a stand-in
// for the model.
//
// Every other server test exercises a handler on its own, and one of them —
// the photo upload — passed for weeks while the real endpoint was broken: an
// app-wide JSON parser ran first and rejected anything over 100kb, which no
// stubbed 8kb image ever tripped. Middleware order, auth, and route mounting
// only exist in the assembled app, so this test assembles it.
//
// No network and no key: VISION_ENDPOINT points at a stub in this process.

const here = path.dirname(fileURLToPath(import.meta.url));

/** A photo-sized payload — the thing that used to be rejected. */
const A_REAL_PHOTO = Buffer.alloc(300 * 1024, 7).toString('base64');

const LABEL_ANSWER = {
  name: 'Havermout',
  brand: 'Albert Heijn',
  basis: 'g',
  servingLabel: '1 portie (40 g)',
  servingGrams: 40,
  servingsPerContainer: 12,
  per100: { calories: 375, protein: 12.5, carbs: 67.5, fat: 7.5, fiber: 10 },
  perServing: null,
  confidence: 'high',
};

const MEAL_ANSWER = {
  mealType: 'simple_plate',
  items: [
    {
      id: 'item_1',
      name: 'white rice',
      portionG: { low: 150, median: 200, high: 280 },
      energyKcal: { low: 195, median: 260, high: 365 },
      macrosG: { protein: 5.4, carbs: 56.4, fat: 0.6 },
      confidence: { identity: 0.9, portion: 0.5 },
      hiddenIngredientRisks: [],
      uncertainties: [],
    },
    {
      id: 'item_2',
      name: 'grilled chicken breast',
      portionG: { low: 130, median: 150, high: 180 },
      energyKcal: { low: 215, median: 248, high: 300 },
      macrosG: { protein: 46.5, carbs: 0, fat: 5.4 },
      confidence: { identity: 0.85, portion: 0.7 },
      hiddenIngredientRisks: [],
      uncertainties: [],
    },
  ],
  uncertainties: ['Portions are inferred from one photograph.'],
};

let server;
let stub;
let base;
let dbPath;
let modelCalls = 0;
let mealEstimate;

const freePort = () =>
  new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

/** Answers like the model does, choosing its reply from the schema it was sent. */
function startStub(port) {
  return new Promise((resolve) => {
    stub = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        modelCalls++;
        const sent = JSON.parse(body);
        const properties = sent.generationConfig.responseSchema.properties;
        const answer =
          'items' in properties ? MEAL_ANSWER : LABEL_ANSWER;
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            candidates: [
              { content: { parts: [{ text: JSON.stringify(answer) }] } },
            ],
            usageMetadata: { promptTokenCount: 1300, candidatesTokenCount: 180, totalTokenCount: 1480 },
          }),
        );
      });
    });
    stub.listen(port, resolve);
  });
}

beforeAll(async () => {
  const [appPort, stubPort] = [await freePort(), await freePort()];
  await startStub(stubPort);

  dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bendit-test-')), 'test.db');
  base = `http://127.0.0.1:${appPort}`;

  // An account to call as: photo endpoints are behind the same guard as
  // everything else.
  const seed = new Database(dbPath);
  createUsersTable(seed);
  createUser(seed, 'tester', 'test-password');
  // Start with the pre-feedback request schema. Server startup must add
  // ownership/run linkage without requiring an operator migration.
  seed.exec(`CREATE TABLE vision_requests (
    id TEXT PRIMARY KEY, createdAt TEXT NOT NULL, task TEXT NOT NULL,
    promptVersion TEXT NOT NULL, model TEXT NOT NULL, imageHash TEXT NOT NULL,
    imageBytes INTEGER NOT NULL, status TEXT NOT NULL, errorCode TEXT,
    latencyMs INTEGER, inputTokens INTEGER, outputTokens INTEGER, totalTokens INTEGER,
    responseJson TEXT
  )`);
  seed.prepare(`INSERT INTO vision_requests
    (id, createdAt, task, promptVersion, model, imageHash, imageBytes, status, responseJson)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'legacy-request', '2020-01-01T00:00:00.000Z', 'meal', 'v1', 'old-model',
    'legacy-private-hash', 123, 'ok', '{"meal":"legacy private output"}',
  );
  seed.close();

  server = spawn('node', [path.join(here, 'index.mjs')], {
    env: {
      ...process.env,
      PORT: String(appPort),
      SQLITE_PATH: dbPath,
      GEMINI_API_KEY: 'test-key',
      VISION_ENDPOINT: `http://127.0.0.1:${stubPort}/models`,
      // The generic provider can be overridden without silently moving either
      // pinned meal role onto that model.
      VISION_MODEL: 'gemini-3.1-flash-lite',
      VISION_DAILY_LIMIT: '4',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start')), 25_000);
    server.stdout.on('data', (chunk) => {
      if (String(chunk).includes('bendit server on')) {
        clearTimeout(timer);
        resolve();
      }
    });
    server.stderr.on('data', (chunk) => process.stderr.write(chunk));
  });
}, 30_000);

afterAll(async () => {
  server?.kill();
  await new Promise((resolve) => stub.close(resolve));
  fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
});

const post = async (path, body, { auth = true } = {}) => {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(auth ? { authorization: 'Bearer tester:test-password' } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Left null: an HTML body is itself the thing worth asserting about.
  }
  return { status: response.status, body: parsed, text };
};

const get = async (path, { auth = true } = {}) => {
  const response = await fetch(`${base}${path}`, {
    headers: auth ? { authorization: 'Bearer tester:test-password' } : {},
  });
  return { status: response.status, body: await response.json().catch(() => null) };
};

const patch = async (path, body) => {
  const response = await fetch(`${base}${path}`, {
    method: 'PATCH',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer tester:test-password',
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
};

const put = async (path, body) => {
  const response = await fetch(`${base}${path}`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer tester:test-password',
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
};

describe('the assembled server', () => {
  it('scrubs private fields from legacy model rows that have no trustworthy owner', () => {
    const inspect = new Database(dbPath, { readonly: true });
    const legacy = inspect.prepare("SELECT * FROM vision_requests WHERE id = 'legacy-request'").get();
    inspect.close();
    expect(legacy).toMatchObject({ userId: null, imageHash: '', responseJson: null });
  });

  it('reads a photographed label sent at the size a phone sends', async () => {
    const { status, body, text } = await post('/api/labels/extract', { image: A_REAL_PHOTO });
    expect(text.startsWith('<!DOCTYPE'), 'got an HTML error page, not JSON').toBe(false);
    expect(status).toBe(200);
    expect(body.food.name).toBe('Havermout');
    expect(body.food.kcal100).toBe(375);
    expect(body.confidence).toBe('high');
    expect(body.issues).toEqual([]);
  });

  it('estimates a photographed meal without answering it with a food record', async () => {
    const { status, body } = await post('/api/meals/estimate', { image: A_REAL_PHOTO });
    expect(status).toBe(200);
    expect(body.items).toHaveLength(2);
    expect(body.items[0].name).toMatch(/rice/i);
    // Nothing was looked up, so nothing carries a record it was never asked for.
    expect(body.items.every((i) => i.food === null)).toBe(true);
    expect(body.total.calories).toBe(508);
    expect(body.total.low).toBeLessThan(body.total.calories);
    expect(body.total.high).toBeGreaterThan(body.total.calories);
    expect(body.estimateId).toMatch(/^[0-9a-f-]{36}$/);
    mealEstimate = body;
  });

  it('links logged corrections and explicit feedback without retaining the photo', async () => {
    const first = mealEstimate.items.find((item) => item.nutrition);
    const log = await post('/api/food-log', {
      id: 'photo-log-entry',
      date: '2026-08-16',
      meal: 'dinner',
      foodId: first.food?.id ?? null,
      label: first.food ? null : first.name,
      servings: first.food ? first.grams / (first.food.servingGrams ?? 100) : 1,
      caloriesCached: first.nutrition.calories,
      estimated: true,
      mealPhotoRunId: mealEstimate.estimateId,
      mealPhotoItemId: first.id,
    });
    expect(log.status).toBe(200);

    const finalItems = mealEstimate.items.map((item) => ({
      id: item.id,
      kind: item.kind === 'adjustment' ? 'adjustment' : 'food',
      foodId: item.food?.id ?? null,
      name: item.food?.name ?? item.name,
      grams: item.grams,
      calories: item.nutrition?.calories ?? null,
      protein: item.nutrition?.protein ?? null,
      carbs: item.nutrition?.carbs ?? null,
      fat: item.nutrition?.fat ?? null,
      low: item.range?.low ?? null,
      high: item.range?.high ?? null,
    }));
    const result = await put(`/api/meals/estimate/${mealEstimate.estimateId}/feedback`, {
      outcome: 'logged',
      rating: 'close',
      issues: [],
      note: null,
      actions: [],
      final: { meal: 'dinner', total: mealEstimate.total, items: finalItems },
    });
    expect(result.status).toBe(200);

    const inspect = new Database(dbPath, { readonly: true });
    const run = inspect.prepare('SELECT * FROM meal_photo_runs WHERE id = ?').get(mealEstimate.estimateId);
    const entry = inspect.prepare("SELECT * FROM food_log WHERE id = 'photo-log-entry'").get();
    inspect.close();
    expect(run.status).toBe('logged');
    expect(run.finalJson).not.toContain(A_REAL_PHOTO);
    expect(entry).toMatchObject({
      mealPhotoRunId: mealEstimate.estimateId,
      mealPhotoItemId: first.id,
    });
  });

  it('refuses an unauthenticated photo without calling the model', async () => {
    const before = modelCalls;
    const { status } = await post('/api/labels/extract', { image: A_REAL_PHOTO }, { auth: false });
    expect(status).toBe(401);
    expect(modelCalls).toBe(before);
  });

  it('stops at the daily ceiling', async () => {
    // A label and one meal read are already spent; the limit is four.
    await post('/api/meals/estimate', { image: A_REAL_PHOTO });
    await post('/api/meals/estimate', { image: A_REAL_PHOTO });
    const { status, body } = await post('/api/meals/estimate', { image: A_REAL_PHOTO });
    expect(status).toBe(429);
    expect(body.error.code).toBe('quota_exceeded');
  });

  it('reports what the model has been used for, and what it came to', async () => {
    const { status, body } = await get('/api/vision/usage');
    expect(status).toBe(200);
    // Four calls were made above, which is also the limit this server runs on.
    expect(body.usedToday).toBe(4);
    expect(body.dailyLimit).toBe(4);
    expect(body.remainingToday).toBe(0);
    expect(body.windows.today.calls).toBe(4);
    expect(body.windows.all.inputTokens).toBe(4 * 1300);
    expect(body.windows.all.costUsd).toBeGreaterThan(0);
    expect(body.byTask.map((t) => t.task).sort()).toEqual(['label', 'meal']);
    // Recent is all-time, so it also includes the scrubbed legacy audit row.
    expect(body.recent).toHaveLength(5);
    // The quota rejection never reached the model, so it was never logged.
    expect(body.byError).toEqual([]);
  });

  it('keeps the usage figures behind the same guard as everything else', async () => {
    const { status } = await get('/api/vision/usage', { auth: false });
    expect(status).toBe(401);
  });

  it('recorded every call, with what it cost', async () => {
    const db = new Database(dbPath, { readonly: true });
    const rows = db
      .prepare("SELECT task, status, model, totalTokens FROM vision_requests WHERE id != 'legacy-request'")
      .all();
    db.close();
    expect(rows.length).toBeGreaterThanOrEqual(4);
    expect(rows.every((r) => r.totalTokens === 1480 || r.status === 'error')).toBe(true);
    expect(new Set(rows.map((r) => r.task))).toEqual(new Set(['label', 'meal']));
    expect(new Set(rows.filter((r) => r.task === 'meal').map((r) => r.model))).toEqual(
      new Set(['gemini-3.5-flash-lite']),
    );
  });
});

// A quick add has no food behind it, so anything it knows about its macros has
// to be carried on the entry — through the day, the report, the chips it is
// offered back on, and any saved meal it ends up in.
describe('macros typed onto a quick add', () => {
  const DAY = '2026-04-02';

  const day = async (date) => (await get(`/api/day?date=${date}&yesterday=${date}`)).body;

  it('comes back on the day it was logged to', async () => {
    await post('/api/food-log', {
      id: 'qa-yoghurt',
      date: DAY,
      meal: 'breakfast',
      label: 'Yoghurt from the canteen',
      servings: 1,
      caloriesCached: 220,
      proteinCached: 18,
      carbsCached: 24.5,
      fatCached: 5,
    });
    const [entry] = (await day(DAY)).entries;
    expect(entry.proteinCached).toBe(18);
    expect(entry.carbsCached).toBe(24.5);
    expect(entry.fatCached).toBe(5);
  });

  it('leaves a quick add typed without them unknown, not zero', async () => {
    await post('/api/food-log', {
      id: 'qa-pastry',
      date: DAY,
      meal: 'snacks',
      label: 'Pastry',
      servings: 1,
      caloriesCached: 300,
    });
    const entry = (await day(DAY)).entries.find((e) => e.id === 'qa-pastry');
    expect(entry.proteinCached).toBeNull();
    expect(entry.carbsCached).toBeNull();
    expect(entry.fatCached).toBeNull();
  });

  it("counts towards the day's protein in the report", async () => {
    const { body } = await get(`/api/report?from=${DAY}&to=${DAY}`);
    expect(body.days.find((d) => d.date === DAY).protein).toBe(18);
  });

  it('can be edited, and cleared back to unknown', async () => {
    await patch('/api/food-log/qa-yoghurt', { proteinCached: 20 });
    expect((await day(DAY)).entries.find((e) => e.id === 'qa-yoghurt').proteinCached).toBe(20);

    await patch('/api/food-log/qa-yoghurt', { proteinCached: null });
    const entry = (await day(DAY)).entries.find((e) => e.id === 'qa-yoghurt');
    expect(entry.proteinCached).toBeNull();
    // Only what was sent changed: the other two are as they were typed.
    expect(entry.carbsCached).toBe(24.5);
    expect(entry.fatCached).toBe(5);
  });

  it('is offered back with the label on the quick-add chips', async () => {
    const { body } = await get('/api/recent-quick-adds');
    const suggestion = body.find((r) => r.label === 'Yoghurt from the canteen');
    expect(suggestion.calories).toBe(220);
    expect(suggestion.carbs).toBe(24.5);
    expect(suggestion.fat).toBe(5);
  });

  it('survives being saved as a meal and logged again', async () => {
    await post('/api/meal-templates/from-day', {
      name: 'Canteen breakfast',
      date: DAY,
      meal: 'breakfast',
    });
    const templates = (await get('/api/meal-templates')).body;
    const template = templates.find((t) => t.name === 'Canteen breakfast');
    expect(template.items[0].carbsCached).toBe(24.5);

    const later = '2026-04-09';
    await post(`/api/meal-templates/${template.id}/log`, { date: later, meal: 'breakfast' });
    const [logged] = (await day(later)).entries;
    expect(logged.carbsCached).toBe(24.5);
    expect(logged.fatCached).toBe(5);
  });
});

// Fiber is tracked like the other macros: typed onto a quick add, or worked
// out per serving from a food's per-100 g figure.
describe('fiber', () => {
  const DAY = '2026-04-03';
  const day = async (date) => (await get(`/api/day?date=${date}&yesterday=${date}`)).body;

  it('is kept on a quick add, and can be edited', async () => {
    await post('/api/food-log', {
      id: 'qa-lentils',
      date: DAY,
      meal: 'lunch',
      label: 'Lentil soup',
      servings: 1,
      caloriesCached: 250,
      fiberCached: 8,
    });
    expect((await day(DAY)).entries.find((e) => e.id === 'qa-lentils').fiberCached).toBe(8);
    await patch('/api/food-log/qa-lentils', { fiberCached: 9.5 });
    expect((await day(DAY)).entries.find((e) => e.id === 'qa-lentils').fiberCached).toBe(9.5);
  });

  it("comes per serving from the food's per-100 g figure", async () => {
    await post('/api/foods', {
      id: 'custom-rye-bread',
      name: 'Rye bread',
      servingLabel: '1 slice (40g)',
      servingGrams: 40,
      caloriesPerServing: 90,
      fiber100: 6,
      kcal100: 225,
      source: 'custom',
    });
    await post('/api/food-log', {
      id: 'rye-1',
      date: DAY,
      meal: 'breakfast',
      foodId: 'custom-rye-bread',
      servings: 2,
      caloriesCached: 180,
    });
    const entry = (await day(DAY)).entries.find((e) => e.id === 'rye-1');
    expect(entry.food.fiber).toBe(2.4);
    expect(entry.fiberCached).toBeNull();
  });
});

describe('macro targets on the profile', () => {
  const profile = {
    sex: 'male',
    birthDate: '1990-01-01',
    heightCm: 180,
    startWeightKg: 90,
    goalWeightKg: 80,
    activityLevel: 'light',
    weeklyRateKg: 0.5,
    units: 'metric',
    createdAt: '2026-01-01T00:00:00.000Z',
  };

  it('keeps carbohydrate and fat targets beside the protein one', async () => {
    const { status } = await put('/api/profile', {
      ...profile,
      proteinTargetG: 130,
      carbsTargetG: 200,
      fatTargetG: 55,
    });
    expect(status).toBe(200);
    const { body } = await get('/api/profile');
    expect(body.proteinTargetG).toBe(130);
    expect(body.carbsTargetG).toBe(200);
    expect(body.fatTargetG).toBe(55);
  });

  it('keeps a fiber target too', async () => {
    await put('/api/profile', { ...profile, fiberTargetG: 30 });
    expect((await get('/api/profile')).body.fiberTargetG).toBe(30);
  });

  it('leaves a target that was never set unknown, not zero', async () => {
    // An existing profile saved before there were such targets: protein only.
    await put('/api/profile', { ...profile, proteinTargetG: 130 });
    const { body } = await get('/api/profile');
    expect(body.proteinTargetG).toBe(130);
    expect(body.carbsTargetG).toBeNull();
    expect(body.fatTargetG).toBeNull();
  });

  it('can be cleared back to just calories', async () => {
    await put('/api/profile', {
      ...profile,
      proteinTargetG: null,
      carbsTargetG: null,
      fatTargetG: null,
    });
    const { body } = await get('/api/profile');
    expect(body.proteinTargetG).toBeNull();
    expect(body.carbsTargetG).toBeNull();
    expect(body.fatTargetG).toBeNull();
  });
});

describe('browsing the food database by Nutri-Score', () => {
  it('keeps only the grades asked for, together with the search', async () => {
    const all = await get('/api/foods/browse?q=chicken');
    expect(all.status).toBe(200);
    const shown = new Set(all.body.map((f) => f.grade));
    // The curated chicken dishes span more than the two grades asked for, so
    // the filter has something to remove.
    expect([...shown].some((g) => g !== 'A' && g !== 'B')).toBe(true);

    const { status, body } = await get('/api/foods/browse?q=chicken&grades=a,B');
    expect(status).toBe(200);
    expect(body.length).toBeGreaterThan(0);
    expect(body.length).toBeLessThan(all.body.length);
    for (const food of body) {
      expect(['A', 'B']).toContain(food.grade);
      expect(food.name.toLowerCase()).toContain('chicken');
    }
  });

  it('sorts by grade either way, with ungraded foods last', async () => {
    const rank = (g) => (g ? 'ABCDE'.indexOf(g) : 99);
    const best = (await get('/api/foods/browse?q=chicken&sort=grade')).body.map((f) => rank(f.grade));
    expect(best).toEqual([...best].sort((a, b) => a - b));

    const worst = (await get('/api/foods/browse?q=chicken&sort=grade-desc')).body.map((f) =>
      rank(f.grade),
    );
    const graded = worst.filter((r) => r !== 99);
    expect(graded).toEqual([...graded].sort((a, b) => b - a));
    expect(worst.slice(graded.length).every((r) => r === 99)).toBe(true);
  });

  it('ignores a grade that is not one', async () => {
    const plain = await get('/api/foods/browse?q=chicken');
    const junk = await get('/api/foods/browse?q=chicken&grades=Z,1');
    expect(junk.body.length).toBe(plain.body.length);
  });
});

describe('food counts', () => {
  it('reports every source, including one with no foods yet', async () => {
    const { body } = await get('/api/foods/counts');
    expect(body).toMatchObject({ custom: expect.any(Number), openfoodfacts: expect.any(Number), usda: 0, seed: expect.any(Number) });
  });
});

describe('the Nutri-Score guide', () => {
  it('lists the reference foods in one grade, with a count for each', async () => {
    const { status, body } = await get('/api/nutri-score?grade=b');
    expect(status).toBe(200);
    expect(body.grade).toBe('B');
    expect(body.foods.length).toBe(body.counts.B);
    expect(body.counts.A + body.counts.C + body.counts.D + body.counts.E).toBeGreaterThan(0);
    for (const food of body.foods) {
      expect(food.grade).toBe('B');
      expect(food.breakdown).toBeTruthy();
    }
  });

  it('grades the built-in bacon from bacon, not from meatless bacon bits', async () => {
    const { body } = await get('/api/nutri-score?grade=E&q=bacon');
    const bacon = body.foods.find((f) => f.name === 'Bacon');
    expect(bacon.fiber100).toBe(0);
    expect(bacon.grade).toBe('E');
  });

  it('narrows by name, counts included', async () => {
    const all = (await get('/api/nutri-score?grade=A')).body;
    const { body } = await get('/api/nutri-score?grade=A&q=chicken');
    const total = (c) => Object.values(c).reduce((a, b) => a + b, 0);
    expect(total(body.counts)).toBeLessThan(total(all.counts));
    for (const food of body.foods) expect(food.name.toLowerCase()).toContain('chicken');
  });
});

describe('Picnic on a server without an account', () => {
  it('reports that it is not set up, and refuses calls with a code', async () => {
    expect((await get('/api/picnic/status')).body).toMatchObject({ configured: false, connected: false });
    const search = await get('/api/picnic/search?q=melk');
    expect(search.status).toBe(409);
    expect(search.body.error.code).toBe('not_configured');
  });
});
