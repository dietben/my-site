import { firebaseConfig } from './firebase-config.js';
const V = 'https://www.gstatic.com/firebasejs/11.10.0/firebase-';
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const day = (n = 0) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toLocaleDateString('en-CA'); };
const md = s => s ? `${+s.slice(5, 7)}/${+s.slice(8)}` : '';
const money = n => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const sum = a => a.reduce((t, x) => t + Number(x.amount), 0);
const COLS = ['habits', 'checks', 'homework', 'workouts', 'workoutPlans', 'todos', 'goals', 'budget', 'limits', 'budgetDrafts', 'budgetPlans', 'budgetActive'];
const data = Object.fromEntries(COLS.map(c => [c, []]));
const pending = {};
let fs, db, uid, stops = [], restWorkouts = [], week = 0, editing = null, editingPlan = null, editingGoal = null, selectedMuscle = '', selectedExercise = '', budgetEditing = false, budgetDraftTimer = null, localBudgetDraft = null, todoPurgeTimer = null;

const MUSCLE_EXERCISES = {
  Chest: ['Bench press', 'Incline dumbbell press', 'Push-up', 'Cable fly', 'Chest dip'],
  Back: ['Pull-up', 'Lat pulldown', 'Barbell row', 'Seated cable row', 'Deadlift'],
  Shoulders: ['Overhead press', 'Dumbbell shoulder press', 'Lateral raise', 'Rear delt fly', 'Face pull'],
  Biceps: ['Barbell curl', 'Dumbbell curl', 'Hammer curl', 'Preacher curl'],
  Triceps: ['Triceps pushdown', 'Skull crusher', 'Overhead triceps extension', 'Close-grip bench press'],
  Legs: ['Squat', 'Leg press', 'Romanian deadlift', 'Leg extension', 'Leg curl', 'Calf raise'],
  Glutes: ['Hip thrust', 'Glute bridge', 'Bulgarian split squat', 'Cable kickback'],
  Core: ['Plank', 'Cable crunch', 'Hanging leg raise', 'Ab wheel rollout']
};

function say(t) { $('#toast').textContent = t; $('#toast').hidden = false; clearTimeout(say.t); say.t = setTimeout(() => $('#toast').hidden = true, 3000); }
const fail = e => say(`Couldn’t save or load: ${e.code || e.message}`);
// Writes are not awaited: offline they apply locally at once and upload later.
const ref = (c, id) => id ? fs.doc(db, 'users', uid, c, id) : fs.doc(fs.collection(db, 'users', uid, c));
const save = (c, obj, id) => fs.setDoc(ref(c, id), obj, { merge: true }).catch(fail);
const remove = (c, id) => fs.deleteDoc(ref(c, id)).catch(fail);

function decodeFirestoreValue(value) {
  if ('stringValue' in value) return value.stringValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return value.doubleValue;
  if ('booleanValue' in value) return value.booleanValue;
  if ('nullValue' in value) return null;
  if ('arrayValue' in value) return (value.arrayValue.values || []).map(decodeFirestoreValue);
  if ('mapValue' in value) return Object.fromEntries(Object.entries(value.mapValue.fields || {}).map(([key, item]) => [key, decodeFirestoreValue(item)]));
  return undefined;
}

async function refreshWorkoutHistory(user) {
  try {
    const token = await user.getIdToken();
    let pageToken = '';
    const records = [];
    do {
      const endpoint = new URL(`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(firebaseConfig.projectId)}/databases/(default)/documents/users/${encodeURIComponent(user.uid)}/workouts`);
      endpoint.searchParams.set('pageSize', '500');
      endpoint.searchParams.set('key', firebaseConfig.apiKey);
      if (pageToken) endpoint.searchParams.set('pageToken', pageToken);
      const response = await fetch(endpoint, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error?.message || `Firestore HTTP ${response.status}`);
      records.push(...(body.documents || []).map(document => ({
        ...Object.fromEntries(Object.entries(document.fields || {}).map(([key, value]) => [key, decodeFirestoreValue(value)])),
        id: document.name.split('/').pop(),
        _localPending: false
      })));
      pageToken = body.nextPageToken || '';
    } while (pageToken);
    if (uid !== user.uid) return;
    restWorkouts = records;
    const key = `life-tracker-pending-workouts-${uid}`;
    try {
      const confirmed = new Set(records.map(record => record.id));
      const local = JSON.parse(sessionStorage.getItem(key) || '[]').filter(record => !confirmed.has(record.id));
      sessionStorage.setItem(key, JSON.stringify(local));
    } catch {}
    const merged = new Map(data.workouts.map(record => [record.id, record]));
    records.forEach(record => merged.set(record.id, record));
    data.workouts = [...merged.values()];
    refresh();
  } catch (error) {
    console.warn('Could not refresh workouts through Firestore REST:', error);
  }
}

/* ---------- Login and sync ---------- */
async function start() {
  if (firebaseConfig.apiKey.startsWith('PASTE')) return say('Add your Firebase values to firebase-config.js first.');
  const [A, au, F] = await Promise.all(['app', 'auth', 'firestore'].map(n => import(V + n + '.js')));
  fs = F;
  const app = A.initializeApp(firebaseConfig), auth = au.getAuth(app);
  db = F.initializeFirestore(app, {
    localCache: F.persistentLocalCache({ tabManager: F.persistentMultipleTabManager() }),
    experimentalForceLongPolling: true,
    experimentalAutoDetectLongPolling: false
  });
  $('#signin').onclick = () => au.signInWithPopup(auth, new au.GoogleAuthProvider()).catch(e => say(`Sign-in failed: ${e.code}`));
  $('#signout').onclick = () => au.signOut(auth);
  au.onAuthStateChanged(auth, user => {
    stops.forEach(s => s()); stops = []; restWorkouts = []; localBudgetDraft = null; budgetEditing = false; clearTimeout(budgetDraftTimer); clearInterval(todoPurgeTimer); COLS.forEach(c => data[c] = []);
    uid = user?.uid;
    $('#login').hidden = !!user; $('#app').hidden = !user;
    if (!user) return;
    todoPurgeTimer = setInterval(purgeCompletedTodos, 60_000);
    purgeCompletedTodos();
    try {
      const cachedPlans = JSON.parse(sessionStorage.getItem(`life-tracker-workoutPlans-${uid}`) || '[]');
      if (Array.isArray(cachedPlans)) data.workoutPlans = cachedPlans;
    } catch {}
    try {
      const pendingWorkouts = JSON.parse(sessionStorage.getItem(`life-tracker-pending-workouts-${uid}`) || '[]');
      if (Array.isArray(pendingWorkouts)) data.workouts = pendingWorkouts;
    } catch {}
    stops = COLS.map(c => F.onSnapshot(F.collection(db, 'users', uid, c), { includeMetadataChanges: true }, snap => {
      if (c === 'workouts') {
        const docs = snap.docs.map(d => ({ ...d.data(), id: d.id, _localPending: d.metadata.hasPendingWrites }));
        let local = [];
        const key = `life-tracker-pending-workouts-${uid}`;
        try { local = JSON.parse(sessionStorage.getItem(key) || '[]'); } catch {}
        if (!snap.metadata.fromCache && !snap.metadata.hasPendingWrites) {
          const confirmed = new Set([...docs, ...restWorkouts].map(d => d.id));
          local = local.filter(d => !confirmed.has(d.id));
          try { sessionStorage.setItem(key, JSON.stringify(local)); } catch {}
        }
        const byId = new Map(docs.map(d => [d.id, d]));
        restWorkouts.forEach(d => byId.set(d.id, d));
        local.forEach(d => { if (!byId.has(d.id)) byId.set(d.id, d); });
        data[c] = [...byId.values()];
      } else if (c === 'budgetDrafts') {
        const remoteDrafts = snap.docs.map(d => ({ ...d.data(), id: d.id }));
        let hasLocalDraft = false;
        try { hasLocalDraft = Boolean(localStorage.getItem(`life-tracker-budget-draft-${uid}`)); } catch {}
        data[c] = hasLocalDraft ? remoteDrafts.filter(d => d.id !== 'current') : remoteDrafts;
      } else data[c] = snap.docs.map(d => ({ ...d.data(), id: d.id })).filter(item => c !== 'goals' || !item._seedMarker);
      if (c === 'workoutPlans') {
        try { sessionStorage.setItem(`life-tracker-workoutPlans-${uid}`, JSON.stringify(data[c])); } catch {}
      }
      pending[c] = snap.metadata.hasPendingWrites;
      $('#sync').textContent = Object.values(pending).some(Boolean) ? 'Waiting to sync' : navigator.onLine ? 'Synced' : 'Offline';
      if (!(page() === 'budget' && budgetEditing)) refresh();
    }, fail));
    show();
    refreshWorkoutHistory(user);
  });
}

/* ---------- Forms ---------- */
const FIELDS = {
  homework: [['name', 'Assignment'], ['class', 'Class'], ['due', 'Due date', 'date'], ['priority', 'Priority', ['Medium', 'High', 'Low']], ['status', 'Status', ['To do', 'In progress', 'Done']], ['notes', 'Notes', 'area']],
  workouts: [['exercise', 'Exercise'], ['weight', 'Weight', 'number'], ['reps', 'Reps', 'number'], ['sets', 'Sets', 'number'], ['date', 'Date', 'date'], ['notes', 'Notes', 'area']],
  budget: [['type', 'Type', ['Expense', 'Income']], ['amount', 'Amount', 'number'], ['category', 'Category'], ['date', 'Date', 'date'], ['note', 'Note', 'area']]
};
const field = ([k, label, t = 'text']) => `<label class="${t === 'area' ? 'wide' : ''}">${label}${
  Array.isArray(t) ? `<select name="${k}">${t.map(o => `<option>${o}</option>`).join('')}</select>`
  : t === 'area' ? `<input name="${k}">`
  : `<input name="${k}" type="${t}" required ${t === 'number' ? 'min="0" step="any" inputmode="decimal"' : ''} ${k === 'exercise' || k === 'category' ? `list="dl-${k}" autocomplete="off"` : ''}>`}</label>`;
const form = c => `<form id="f" data-c="${c}">${FIELDS[c].map(field).join('')}<button>Save</button><button type="button" data-a="cancel" class="quiet">Clear</button></form>`;
const options = (k, list) => `<datalist id="dl-${k}">${uniq(list).map(x => `<option value="${esc(x)}">`).join('')}</datalist>`;
const uniq = a => [...new Set(a.filter(Boolean))].sort();

/* ---------- Pages ---------- */
const page = () => location.hash.slice(1) || 'home';
const PAGES = {
  home: () => `<h1>Home page</h1><div id="grid"></div>
    <h2>2027 Goals</h2><div id="goals"></div>
    <h2>To Do</h2><div id="todo-list" class="todo-list"></div>
    <h2>Daily brief</h2><ul id="brief" class="ruled"></ul><h2>Homework due soon</h2><div id="list"></div>`,
  settings: () => `<h1>Settings</h1><section aria-labelledby="habits-title"><h2 id="habits-title">Habits</h2><p class="muted">Add, rename, or remove the habits shown on Home.</p>
    <form id="habit"><label class="wide">New habit<input name="name" placeholder="e.g. Read for 20 minutes" required maxlength="80"></label><button>Add habit</button></form><div id="habit-list"></div></section>
    <section aria-labelledby="goals-settings-title"><h2 id="goals-settings-title">2027 Goals</h2><p class="muted">Add and edit the goals shown on Home.</p>
    <form id="goal"><label>Goal name<input name="title" placeholder="Enter a goal name" required maxlength="100"></label><label class="wide">Plan items, one per line<textarea name="plan" rows="4" placeholder="Add one step per line"></textarea></label><button id="goal-submit">Add goal</button><button type="button" data-a="goal-cancel" class="quiet" hidden>Cancel</button></form><div id="goal-list"></div></section>`,
  homework: () => `<h1>Homework</h1>${form('homework')}<div class="bar"><select id="fclass"></select><select id="fstatus"><option value="">All statuses</option><option>To do</option><option>In progress</option><option>Done</option></select></div><div id="list"></div>`,
  workouts: () => `<h1>Workout log</h1>
    <section class="workout-card"><h2>New workout</h2><div class="start-controls"><select id="new-plan-select" aria-label="Workout plan"><option value="">Choose a plan</option></select><button type="button" data-a="start-workout">Start workout</button></div>
    </section>
    <section class="workout-card"><h2>Recent workouts</h2><div id="recent-workouts"></div></section>
    <section class="workout-card"><h2>Exercise progress</h2><div id="muscle-list" class="bar muscle-list"></div><div id="muscle-exercises" class="bar muscle-exercises"></div><div id="exercise-progress"></div></section>
    <section class="workout-card"><div class="card-heading"><div><h2>Workout plans</h2></div></div>
      <div class="plan-controls"><select id="plan-select" aria-label="Select workout plan"><option value="">Choose a plan</option></select><button type="button" data-a="plan-new">Add plan</button><button type="button" data-a="plan-edit" class="quiet">Edit selected</button></div>
      <div id="plan-preview" class="muted"></div>
      <form id="plan-editor" class="plan-editor" novalidate hidden><label class="wide">Plan name<input name="planName" required maxlength="80" placeholder="e.g. Upper body"></label><div id="plan-exercises" class="plan-exercises wide"></div>
        <div class="plan-actions wide"><button type="button" data-a="plan-add-exercise" class="quiet">Add exercise</button><button type="button" data-a="plan-save">Save plan</button><button type="button" data-a="plan-cancel" class="quiet">Cancel</button><button type="button" data-a="plan-delete" class="danger" hidden>Delete plan</button></div><p id="plan-save-status" class="wide" role="status" aria-live="polite"></p></form>
    </section>`,
  budget: () => `<h1>Budget</h1>
    <section class="workout-card budget-card"><h2>Paycheck</h2><div class="budget-pay-fields"><label>Paycheck amount<input data-budget-field="paycheckAmount" type="number" min="0" step="any" inputmode="decimal" placeholder="0.00"></label></div></section>
    <section class="workout-card budget-card"><h2>Fixed categories</h2><p class="muted">Percentages apply to the full paycheck and are deducted before bills and other categories.</p><div class="budget-sheet-wrap"><table class="budget-sheet budget-categories"><thead><tr><th scope="col">Category</th><th scope="col">Percent of paycheck</th><th scope="col">Dollars deducted</th><th scope="col"><span class="sr-only">Remove</span></th></tr></thead><tbody id="budget-fixed-category-rows"></tbody></table></div><button type="button" class="quiet" data-a="budget-add-fixed-category">+ Add fixed category</button><p id="budget-fixed-category-warning" class="budget-warning" hidden></p></section>
    <section class="workout-card budget-card"><h2>Fixed bills</h2><div class="budget-sheet-wrap"><table class="budget-sheet"><thead><tr><th scope="col">Bill</th><th scope="col">Amount from this paycheck</th><th scope="col"><span class="sr-only">Remove</span></th></tr></thead><tbody id="budget-bill-rows"></tbody></table></div><button type="button" class="quiet" data-a="budget-add-bill">+ Add bill</button></section>
    <section class="workout-card budget-card"><h2>Additional Expenses</h2><div class="budget-sheet-wrap"><table class="budget-sheet budget-categories"><thead><tr><th scope="col">Category</th><th scope="col">Percent of remaining</th><th scope="col">Dollars per paycheck</th><th scope="col"><span class="sr-only">Remove</span></th></tr></thead><tbody id="budget-category-rows"></tbody></table></div><button type="button" class="quiet" data-a="budget-add-category">+ Add category</button><p id="budget-category-warning" class="budget-warning" hidden></p></section>
    <section class="workout-card budget-card"><h2>Totals</h2><div class="budget-totals"><div><small>Paycheck</small><b id="budget-total-paycheck">$0.00</b></div><div><small>Fixed categories</small><b id="budget-total-fixed-categories">$0.00</b></div><div><small>Total bills</small><b id="budget-total-bills">$0.00</b></div><div><small>Amount left</small><b id="budget-total-left">$0.00</b></div><div><small>Unallocated amount</small><b id="budget-total-unallocated">$0.00</b></div></div><p id="budget-bill-warning" class="budget-warning" hidden></p></section>
    <section class="workout-card budget-card"><div class="budget-saved-heading"><h2>Saved plans</h2><button type="button" data-a="budget-save-plan">Save plan</button></div><div id="budget-plan-list"></div></section>`
};

function show() {
  const p = PAGES[page()] ? page() : 'home';
  editing = null; editingGoal = null;
  $('main').innerHTML = PAGES[p]();
  $('main').classList.toggle('home-background', p === 'home');
  $('main').classList.toggle('workouts-background', p === 'workouts');
  $('main').classList.toggle('budget-background', p === 'budget');
  $('main').classList.toggle('homework-background', p === 'homework');
  document.querySelectorAll('nav a').forEach(a => a.classList.toggle('on', a.hash === '#' + p));
  $('#settings-button').classList.toggle('on', p === 'settings');
  if ($('#f')) resetForm();
  refresh();
}
function resetForm() {
  const f = $('#f'); f.reset(); editing = null;
  if (f.elements.date) f.elements.date.value = day();
  if (f.elements.sets) f.elements.sets.value = 1;
}

const row = (c, x, title, sub, late) => `<article class="${late ? 'late' : ''}"><div><b>${esc(title)}</b><small>${esc(sub)}</small></div><button data-a="edit" data-c="${c}" data-id="${x.id}">Edit</button><button data-a="del" data-c="${c}" data-id="${x.id}">Delete</button></article>`;
const hw = x => row('homework', x, x.name, `${x.class}, ${x.due < day() && x.status !== 'Done' ? 'overdue ' : 'due '}${md(x.due)}, ${x.priority}, ${x.status}${x.notes ? '. ' + x.notes : ''}`, x.due < day() && x.status !== 'Done');

const done = (h, d) => data.checks.some(c => c.id === `${h}_${d}`);
function streak(h) {
  let i = done(h, day()) ? 0 : -1, n = 0;
  while (done(h, day(i))) { n++; i--; }
  return n;
}
function weekStart(date) {
  const monday = new Date(`${date}T12:00:00`);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  return monday.toLocaleDateString('en-CA');
}
function weeklyStreak(h) {
  const weeks = new Set(data.checks.filter(check => check.habit === h && check.date).map(check => weekStart(check.date)));
  let cursor = weekStart(day());
  if (!weeks.has(cursor)) {
    const previous = new Date(`${cursor}T12:00:00`);
    previous.setDate(previous.getDate() - 7);
    cursor = previous.toLocaleDateString('en-CA');
  }
  let count = 0;
  while (weeks.has(cursor)) {
    count++;
    const previous = new Date(`${cursor}T12:00:00`);
    previous.setDate(previous.getDate() - 7);
    cursor = previous.toLocaleDateString('en-CA');
  }
  return count;
}

const muscleOptions = chosen => Object.keys(MUSCLE_EXERCISES).map(m => `<option value="${m}" ${m === chosen ? 'selected' : ''}>${m}</option>`).join('');
const planExerciseRow = (x = {}) => `<div class="plan-exercise-row"><label>Exercise<input data-plan-field="exercise" value="${esc(x.exercise || '')}" required maxlength="80" placeholder="Exercise name"></label><label>Muscle<select data-plan-field="muscle">${muscleOptions(x.muscle || 'Chest')}</select></label><label>Sets<input data-plan-field="sets" type="number" min="1" step="1" value="${esc(x.sets || 3)}" required></label><label>Reps<input data-plan-field="reps" type="number" min="1" step="1" value="${esc(x.reps || 8)}" required></label><button type="button" data-a="toggle-bodyweight" data-plan-field="bodyweight" aria-pressed="${Boolean(x.bodyweight)}" class="quiet bodyweight-toggle">Bodyweight: ${x.bodyweight ? 'On' : 'Off'}</button><button type="button" data-a="plan-remove-exercise" class="quiet">Remove</button></div>`;

function saveWorkoutPlan(f) {
  const status = $('#plan-save-status');
  const name = f.elements.planName.value.trim();
  const exercises = [...$('#plan-exercises').querySelectorAll('.plan-exercise-row')].map(r => ({
    exercise: r.querySelector('[data-plan-field="exercise"]').value.trim(),
    muscle: r.querySelector('[data-plan-field="muscle"]').value,
    sets: Number(r.querySelector('[data-plan-field="sets"]').value),
    reps: Number(r.querySelector('[data-plan-field="reps"]').value),
    bodyweight: r.querySelector('[data-plan-field="bodyweight"]').getAttribute('aria-pressed') === 'true'
  }));
  if (!f.reportValidity()) { status.textContent = 'Fill in the plan name, exercise, sets, and reps.'; return; }
  if (!name || !exercises.some(x => x.exercise)) { status.textContent = 'Add a plan name and at least one exercise.'; return; }
  save('workoutPlans', { name, exercises, updatedAt: Date.now(), ...(editingPlan ? {} : { at: Date.now() }) }, editingPlan);
  f.hidden = true; f.reset(); editingPlan = null;
  say(navigator.onLine ? 'Workout plan saved; syncing' : 'Workout plan saved offline');
}

const budgetDraftDefault = () => ({ id: 'current', paycheckAmount: 0, fixedCategories: [], bills: [], categories: [] });
const roundMoney = value => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
const inputNumber = value => Number.isFinite(Number(value)) ? String(roundMoney(value)) : '0';
function budgetDraft() {
  if (localBudgetDraft) return localBudgetDraft;
  try {
    const stored = localStorage.getItem(`life-tracker-budget-draft-${uid}`);
    if (stored) {
      localBudgetDraft = JSON.parse(stored);
      return localBudgetDraft;
    }
  } catch {}
  const source = data.budgetDrafts.find(x => x.id === 'current') || budgetDraftDefault();
  const { payFrequency, ...draft } = source;
  localBudgetDraft = { ...draft, fixedCategories: source.fixedCategories || [], bills: (source.bills || []).map(bill => ({
    id: bill.id,
    name: bill.name,
    amount: bill.amount ?? Number(bill.monthlyAmount || 0)
  })) };
  if (data.budgetDrafts.some(x => x.id === 'current')) {
    try { localStorage.setItem(`life-tracker-budget-draft-${uid}`, JSON.stringify(localBudgetDraft)); } catch {}
  }
  return localBudgetDraft;
}

function budgetTotals(draft) {
  const fixedCategories = (draft.fixedCategories || []).reduce((total, category) => total + Number(category.amount || 0), 0);
  const bills = (draft.bills || []).reduce((total, bill) => total + Number(bill.amount || 0), 0);
  const paycheck = Number(draft.paycheckAmount || 0);
  const left = paycheck - fixedCategories - bills;
  const allocated = (draft.categories || []).reduce((total, category) => total + Number(category.amount || 0), 0);
  return { paycheck, fixedCategories, bills, left, allocated, unallocated: left - allocated };
}

function budgetDraftFromPage() {
  if (!$('#budget-bill-rows')) return budgetDraft();
  return {
    id: 'current',
    paycheckAmount: Number($('[data-budget-field="paycheckAmount"]').value || 0),
    fixedCategories: [...$('#budget-fixed-category-rows').querySelectorAll('tr[data-id]')].map(row => ({
      id: row.dataset.id,
      name: row.querySelector('[data-budget-fixed-category-field="name"]').value,
      percent: Number(row.querySelector('[data-budget-fixed-category-field="percent"]').value || 0),
      amount: Number(row.querySelector('[data-budget-fixed-category-field="amount"]').value || 0)
    })),
    bills: [...$('#budget-bill-rows').querySelectorAll('tr[data-id]')].map(row => ({
      id: row.dataset.id,
      name: row.querySelector('[data-budget-bill-field="name"]').value,
      amount: Number(row.querySelector('[data-budget-bill-field="amount"]').value || 0)
    })),
    categories: [...$('#budget-category-rows').querySelectorAll('tr[data-id]')].map(row => ({
      id: row.dataset.id,
      name: row.querySelector('[data-budget-category-field="name"]').value,
      percent: Number(row.querySelector('[data-budget-category-field="percent"]').value || 0),
      amount: Number(row.querySelector('[data-budget-category-field="amount"]').value || 0)
    }))
  };
}

function persistBudgetDraft(draft = budgetDraftFromPage()) {
  const storedUpdatedAt = Number(localBudgetDraft?.updatedAt || data.budgetDrafts.find(x => x.id === 'current')?.updatedAt || 0);
  const localUpdatedAt = Number(localBudgetDraft?.updatedAt || 0);
  const priorUpdatedAt = Math.max(storedUpdatedAt, localUpdatedAt);
  localBudgetDraft = { ...draft, id: 'current', updatedAt: Math.max(Date.now(), priorUpdatedAt + 1) };
  try { localStorage.setItem(`life-tracker-budget-draft-${uid}`, JSON.stringify(localBudgetDraft)); } catch {}
}

function renderBudgetPage() {
  const draft = budgetDraft();
  $('[data-budget-field="paycheckAmount"]').value = draft.paycheckAmount ?? '';
  $('#budget-fixed-category-rows').innerHTML = (draft.fixedCategories || []).map(category => `<tr data-id="${esc(category.id)}"><td><input aria-label="Fixed category name" data-budget-fixed-category-field="name" value="${esc(category.name)}" placeholder="e.g. Savings"></td><td><div class="budget-input-suffix"><input aria-label="Fixed category percentage of paycheck" data-budget-fixed-category-field="percent" type="number" min="0" step="any" inputmode="decimal" value="${esc(category.percent ?? 0)}"><span>%</span></div></td><td><div class="budget-input-suffix"><span>$</span><input aria-label="Fixed category dollar deduction" data-budget-fixed-category-field="amount" type="number" min="0" step="any" inputmode="decimal" value="${esc(category.amount ?? 0)}"></div></td><td><button type="button" class="quiet budget-remove" data-a="budget-delete-fixed-category" data-id="${esc(category.id)}" aria-label="Delete ${esc(category.name || 'fixed category')}">×</button></td></tr>`).join('') || '<tr class="budget-empty"><td colspan="4">Add fixed percentage allocations such as savings.</td></tr>';
  $('#budget-bill-rows').innerHTML = (draft.bills || []).map(bill => `<tr data-id="${esc(bill.id)}"><td><input aria-label="Bill name" data-budget-bill-field="name" value="${esc(bill.name)}" placeholder="e.g. Rent"></td><td><input aria-label="Bill amount from this paycheck" data-budget-bill-field="amount" type="number" min="0" step="any" inputmode="decimal" value="${esc(bill.amount ?? 0)}"></td><td><button type="button" class="quiet budget-remove" data-a="budget-delete-bill" data-id="${esc(bill.id)}" aria-label="Delete ${esc(bill.name || 'bill')}">×</button></td></tr>`).join('') || '<tr class="budget-empty"><td colspan="3">Add bills to subtract them from this paycheck.</td></tr>';
  $('#budget-category-rows').innerHTML = (draft.categories || []).map(category => `<tr data-id="${esc(category.id)}"><td><input aria-label="Category name" data-budget-category-field="name" value="${esc(category.name)}" placeholder="e.g. Groceries"></td><td><div class="budget-input-suffix"><input aria-label="Category percentage" data-budget-category-field="percent" type="number" min="0" step="any" inputmode="decimal" value="${esc(category.percent ?? 0)}"><span>%</span></div></td><td><div class="budget-input-suffix"><span>$</span><input aria-label="Category dollars per paycheck" data-budget-category-field="amount" type="number" min="0" step="any" inputmode="decimal" value="${esc(category.amount ?? 0)}"></div></td><td><button type="button" class="quiet budget-remove" data-a="budget-delete-category" data-id="${esc(category.id)}" aria-label="Delete ${esc(category.name || 'category')}">×</button></td></tr>`).join('') || '<tr class="budget-empty"><td colspan="4">Add categories to allocate the money left after bills.</td></tr>';
  const activePlanId = data.budgetActive.find(x => x.id === 'current')?.planId || '';
  $('#budget-plan-list').innerHTML = [...data.budgetPlans].sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0)).map(plan => {
    const fixedCategories = plan.fixedCategories || [], bills = plan.bills || [], categories = plan.categories || [];
    const detailId = `budget-plan-details-${plan.id}`;
    const detail = `<div><b>Paycheck:</b> ${money(Number(plan.paycheckAmount || 0))}<br><b>Fixed categories:</b> ${fixedCategories.length ? fixedCategories.map(c => `${esc(c.name)} — ${Number(c.percent || 0)}% (${money(Number(c.amount || 0))})`).join('; ') : 'None'}<br><b>Fixed bills:</b> ${bills.length ? bills.map(b => `${esc(b.name)} — ${money(Number(b.amount ?? b.monthlyAmount ?? 0))} from paycheck`).join('; ') : 'None'}<br><b>Categories:</b> ${categories.length ? categories.map(c => `${esc(c.name)} — ${Number(c.percent || 0)}% (${money(Number(c.amount || 0))})`).join('; ') : 'None'}</div>`;
    return `<article class="budget-plan-row"><div><b>${esc(plan.name)}</b><small>${new Date(Number(plan.createdAt || 0)).toLocaleString()}${activePlanId === plan.id ? ' · Active' : ''}</small><div id="${detailId}" class="budget-plan-details" hidden>${detail}</div></div><div class="budget-plan-actions"><button type="button" class="quiet" data-a="budget-view-plan" data-id="${esc(plan.id)}" aria-controls="${detailId}" aria-expanded="false">View</button><button type="button" class="quiet" data-a="budget-duplicate-plan" data-id="${esc(plan.id)}">Duplicate</button><button type="button" class="quiet" data-a="budget-activate-plan" data-id="${esc(plan.id)}"${activePlanId === plan.id ? ' disabled' : ''}>${activePlanId === plan.id ? 'Active' : 'Set active'}</button><button type="button" class="danger" data-a="budget-delete-plan" data-id="${esc(plan.id)}">Delete</button></div></article>`;
  }).join('') || '<p class="muted">No saved plans yet.</p>';
  updateBudgetDisplay();
  const rawDraft = data.budgetDrafts.find(x => x.id === 'current');
  if (rawDraft && (rawDraft.payFrequency !== undefined || (rawDraft.bills || []).some(bill => bill.monthlyAmount !== undefined || bill.dueDay !== undefined))) persistBudgetDraft(draft);
}

function updateBudgetDisplay() {
  const draft = budgetDraftFromPage();
  const totals = budgetTotals(draft);
  [...$('#budget-fixed-category-rows').querySelectorAll('tr[data-id]')].forEach(row => {
    const amount = Number(row.querySelector('[data-budget-fixed-category-field="amount"]').value || 0);
    row.querySelector('[data-budget-fixed-category-field="amount"]').setAttribute('aria-label', `Fixed category deduction, ${money(amount)}`);
  });
  [...$('#budget-bill-rows').querySelectorAll('tr[data-id]')].forEach(row => {
    const amount = Number(row.querySelector('[data-budget-bill-field="amount"]').value || 0);
    row.querySelector('[data-budget-bill-field="amount"]').setAttribute('aria-label', `Bill amount from this paycheck, ${money(amount)}`);
  });
  $('#budget-total-paycheck').textContent = money(totals.paycheck);
  $('#budget-total-fixed-categories').textContent = money(totals.fixedCategories);
  $('#budget-total-bills').textContent = money(totals.bills);
  $('#budget-total-left').textContent = money(totals.left);
  $('#budget-total-unallocated').textContent = money(totals.unallocated);
  const billsOver = totals.fixedCategories + totals.bills > totals.paycheck;
  $('#budget-bill-warning').hidden = !billsOver;
  $('#budget-bill-warning').textContent = billsOver ? 'Fixed categories and bills exceed this paycheck.' : '';
  const fixedPercent = (draft.fixedCategories || []).reduce((total, category) => total + Number(category.percent || 0), 0);
  $('#budget-fixed-category-warning').hidden = fixedPercent <= 100;
  $('#budget-fixed-category-warning').textContent = fixedPercent > 100 ? `Fixed categories total ${fixedPercent.toFixed(1)}%. They exceed the full paycheck.` : '';
  const totalPercent = draft.categories.reduce((total, category) => total + Number(category.percent || 0), 0);
  $('#budget-category-warning').hidden = totalPercent <= 100;
  $('#budget-category-warning').textContent = totalPercent > 100 ? `Categories total ${totalPercent.toFixed(1)}%. They exceed the 100% available.` : '';
}

function updateBudgetFromInput(input) {
  const row = input.closest('tr');
  const paycheck = Number($('[data-budget-field="paycheckAmount"]').value || 0);
  if (input.dataset.budgetFixedCategoryField === 'percent' && row) {
    row.querySelector('[data-budget-fixed-category-field="amount"]').value = inputNumber(paycheck * Number(input.value || 0) / 100);
  } else if (input.dataset.budgetFixedCategoryField === 'amount' && row) {
    row.querySelector('[data-budget-fixed-category-field="percent"]').value = inputNumber(paycheck > 0 ? Number(input.value || 0) / paycheck * 100 : 0);
  } else if (!input.dataset.budgetCategoryField) {
    [...$('#budget-fixed-category-rows').querySelectorAll('tr[data-id]')].forEach(fixedRow => {
      const percent = Number(fixedRow.querySelector('[data-budget-fixed-category-field="percent"]').value || 0);
      fixedRow.querySelector('[data-budget-fixed-category-field="amount"]').value = inputNumber(paycheck * percent / 100);
    });
  }
  const draft = budgetDraftFromPage();
  const available = Math.max(0, budgetTotals(draft).left);
  if (input.dataset.budgetCategoryField === 'percent' && row) {
    row.querySelector('[data-budget-category-field="amount"]').value = inputNumber(available * Number(input.value || 0) / 100);
  } else if (input.dataset.budgetCategoryField === 'amount' && row) {
    row.querySelector('[data-budget-category-field="percent"]').value = inputNumber(available > 0 ? Number(input.value || 0) / available * 100 : 0);
  } else {
    draft.categories.forEach(category => {
      const categoryRow = [...$('#budget-category-rows').querySelectorAll('tr[data-id]')].find(candidate => candidate.dataset.id === category.id);
      if (categoryRow) categoryRow.querySelector('[data-budget-category-field="amount"]').value = inputNumber(available * Number(category.percent || 0) / 100);
    });
  }
  updateBudgetDisplay();
  budgetEditing = true;
  clearTimeout(budgetDraftTimer);
  budgetDraftTimer = setTimeout(() => persistBudgetDraft(), 350);
}

function refresh() {
  if (!uid) return;
  const p = page(), list = $('#list'), empty = '<p>Nothing here yet.</p>';
  const by = (k, dir = 1) => (a, b) => dir * String(a[k]).localeCompare(String(b[k]));
  if (p === 'settings') {
    const target = $('#habit-list');
    const habits = orderedItems('habits');
    target.innerHTML = habits.length ? habits.map((h, index) =>
      `<article><div><b>${esc(h.name)}</b></div><button type="button" class="track-week-toggle ${h.trackByWeek ? 'on' : ''}" data-a="toggle-track-week" data-id="${esc(h.id)}" aria-pressed="${Boolean(h.trackByWeek)}" title="Counts consecutive calendar weeks with at least one check-off">Track by week? ${h.trackByWeek ? 'On' : 'Off'}</button><div class="order-actions"><button data-a="move-item" data-c="habits" data-id="${esc(h.id)}" data-direction="up" aria-label="Move ${esc(h.name)} up" ${index === 0 ? 'disabled' : ''}>↑</button><button data-a="move-item" data-c="habits" data-id="${esc(h.id)}" data-direction="down" aria-label="Move ${esc(h.name)} down" ${index === habits.length - 1 ? 'disabled' : ''}>↓</button></div><button data-a="renamehabit" data-id="${esc(h.id)}">Rename</button><button data-a="delhabit" data-id="${esc(h.id)}" class="danger">Delete</button></article>`).join('') : '<p>No habits yet. Add one above.</p>';
    const goalTarget = $('#goal-list');
    const goals = orderedItems('goals');
    goalTarget.innerHTML = goals.length ? goals.map((goal, index) =>
      `<article><div><b>${esc(goal.title)}</b><small>${(goal.plan || []).length} plan items</small></div><div class="order-actions"><button data-a="move-item" data-c="goals" data-id="${esc(goal.id)}" data-direction="up" aria-label="Move ${esc(goal.title)} up" ${index === 0 ? 'disabled' : ''}>↑</button><button data-a="move-item" data-c="goals" data-id="${esc(goal.id)}" data-direction="down" aria-label="Move ${esc(goal.title)} down" ${index === goals.length - 1 ? 'disabled' : ''}>↓</button></div><button data-a="editgoal" data-id="${esc(goal.id)}">Edit</button><button data-a="delgoal" data-id="${esc(goal.id)}" class="danger">Delete</button></article>`).join('') : '<p>No goals yet. Add one above.</p>';
  } else if (p === 'homework') {
    const sel = $('#fclass'), cur = sel.value;
    sel.innerHTML = '<option value="">All classes</option>' + uniq(data.homework.map(x => x.class)).map(c => `<option>${esc(c)}</option>`).join('');
    sel.value = cur;
    list.innerHTML = data.homework.filter(x => (!sel.value || x.class === sel.value) && (!$('#fstatus').value || x.status === $('#fstatus').value)).sort(by('due')).map(hw).join('') || empty;
  } else if (p === 'workouts') {
    const plans = [...data.workoutPlans].sort((a, b) => a.name.localeCompare(b.name));
    const planOptions = '<option value="">Choose a plan</option>' + plans.map(x => `<option value="${x.id}">${esc(x.name)}</option>`).join('');
    const planSelect = $('#plan-select'), selectedPlan = planSelect.value;
    planSelect.innerHTML = planOptions;
    if (plans.some(x => x.id === selectedPlan)) planSelect.value = selectedPlan;
    const newSelect = $('#new-plan-select'), newSelectedPlan = newSelect.value;
    newSelect.innerHTML = planOptions;
    if (plans.some(x => x.id === newSelectedPlan)) newSelect.value = newSelectedPlan;
    const chosenPlan = plans.find(x => x.id === planSelect.value);
    $('#plan-preview').innerHTML = chosenPlan ? `<p>${chosenPlan.exercises.length} exercises: ${chosenPlan.exercises.map(x => esc(x.exercise)).join(', ')}</p>` : plans.length ? '' : '<p>No plans yet. Add a workout plan to get started.</p>';
    const groups = Object.values(data.workouts.reduce((out, x) => {
      const key = x.sessionId || `legacy-${x.date}`;
      const group = out[key] ||= { id: key, date: x.date || '', at: 0, planName: x.planName || 'Workout', exercises: [] };
      group.at = Math.max(group.at, Number(x.at || 0));
      group.exercises.push(x);
      return out;
    }, {})).sort((a, b) => b.date.localeCompare(a.date) || b.at - a.at);
    $('#recent-workouts').innerHTML = groups.slice(0, 5).map(g => {
      const volume = g.exercises.reduce((t, x) => t + Number(x.sets || 0) * Number(x.weight || 0), 0);
      const bodyweightSets = g.exercises.filter(x => x.bodyweight).reduce((t, x) => t + Number(x.sets || 1), 0);
      const exerciseCount = new Set(g.exercises.map(x => x.exercise)).size;
      const waiting = g.exercises.some(x => x._localPending);
      const summary = [volume ? `${volume.toLocaleString()} weighted volume` : '', bodyweightSets ? `${bodyweightSets} bodyweight ${bodyweightSets === 1 ? 'set' : 'sets'}` : ''].filter(Boolean).join(' · ') || 'No sets logged';
      const setsByExerciseAndWeight = Object.values(g.exercises.reduce((out, x) => {
        const weight = Number(x.weight || 0);
        const bodyweight = Boolean(x.bodyweight);
        const reps = Number(x.reps || 0);
        const key = bodyweight ? `${x.exercise}\u0000bodyweight\u0000${reps}` : `${x.exercise}\u0000weighted\u0000${weight}`;
        const item = out[key] ||= { exercise: x.exercise, weight, reps, bodyweight, sets: 0 };
        item.sets += Number(x.sets || 1);
        return out;
      }, {}));
      const details = setsByExerciseAndWeight.map(x => x.bodyweight
        ? `<li>${esc(x.exercise)} — ${x.sets} ${x.sets === 1 ? 'set' : 'sets'} — ${x.reps} reps each (bodyweight)</li>`
        : `<li>${esc(x.exercise)} — ${x.sets} ${x.sets === 1 ? 'set' : 'sets'} — ${x.weight.toLocaleString()} lbs</li>`).join('');
      return `<article class="recent-workout"><div class="recent-workout-summary"><b>${esc(g.planName)}</b><small>${esc(g.date)} · ${exerciseCount} ${exerciseCount === 1 ? 'exercise' : 'exercises'} · ${summary}${waiting ? ' · waiting to sync' : ''}</small></div><button type="button" class="quiet recent-workout-toggle" data-a="toggle-workout" aria-expanded="false" aria-label="Show sets for ${esc(g.planName)}">+</button><div class="recent-workout-details" hidden><ul>${details}</ul></div></article>`;
    }).join('') || empty;
    if (!selectedMuscle || !MUSCLE_EXERCISES[selectedMuscle]) selectedMuscle = Object.keys(MUSCLE_EXERCISES)[0];
    $('#muscle-list').innerHTML = Object.keys(MUSCLE_EXERCISES).map(m => `<button type="button" data-a="muscle" data-id="${m}" class="${selectedMuscle === m ? 'selected' : ''}">${m}</button>`).join('');
    const exerciseNames = uniq([...data.workoutPlans.flatMap(plan => (plan.exercises || [])
      .filter(exercise => exercise.muscle === selectedMuscle)
      .map(exercise => exercise.exercise?.trim())
      .filter(Boolean)), ...data.workouts.filter(exercise => exercise.muscle === selectedMuscle).map(exercise => exercise.exercise?.trim())]).sort((a, b) => a.localeCompare(b));
    if (!exerciseNames.includes(selectedExercise)) selectedExercise = '';
    $('#muscle-exercises').innerHTML = exerciseNames.length
      ? exerciseNames.map(n => `<button type="button" data-a="exercise" data-id="${esc(n)}" class="${selectedExercise === n ? 'selected' : ''}">${esc(n)}</button>`).join('')
      : '<p class="muted">No exercises listed for this muscle in your workout plans yet.</p>';
    if (!selectedExercise) $('#exercise-progress').innerHTML = '<p class="muted">Select an exercise to view its recent volume.</p>';
    else {
      const history = data.workouts.filter(x => x.exercise === selectedExercise).reduce((out, x) => {
        const key = x.sessionId || `legacy-${x.date}-${x.exercise}`;
        const session = out[key] ||= { ...x, volume: 0, setCount: 0, bodyweight: false };
        session.volume += Number(x.sets || 0) * Number(x.weight || 0);
        session.setCount += Number(x.sets || 0);
        session.bodyweight ||= Boolean(x.bodyweight);
        session.at = Math.max(Number(session.at || 0), Number(x.at || 0));
        return out;
      }, {});
      const volumes = Object.values(history).sort((a, b) => a.date.localeCompare(b.date) || Number(a.at || 0) - Number(b.at || 0)).slice(-10);
      const progressValue = x => x.bodyweight ? x.setCount : x.volume;
      const max = Math.max(1, ...volumes.map(progressValue));
      const points = volumes.map((x, i) => `${volumes.length > 1 ? i * 300 / (volumes.length - 1) : 150},${100 - progressValue(x) / max * 90}`).join(' ');
      const allBodyweight = volumes.length > 0 && volumes.every(x => x.bodyweight);
      const mixedModes = volumes.some(x => x.bodyweight) && !allBodyweight;
      const metricLabel = allBodyweight ? 'sets (bodyweight)' : mixedModes ? 'sets for bodyweight · volume for weighted' : 'volume (sets × weight)';
      $('#exercise-progress').innerHTML = volumes.length ? `<h3>${esc(selectedExercise)} · ${metricLabel}</h3><svg class="volume-chart" viewBox="-8 -8 316 116" role="img" aria-label="Recent progress for ${esc(selectedExercise)}: ${metricLabel}"><polyline points="${points}"/>${volumes.map((x, i) => `<circle cx="${volumes.length > 1 ? i * 300 / (volumes.length - 1) : 150}" cy="${100 - progressValue(x) / max * 90}" r="3"/>`).join('')}</svg><div class="volume-history">${[...volumes].reverse().map(x => `<article><div><b>${esc(x.date)}</b><small>${x.bodyweight ? `${x.setCount} sets · bodyweight` : `${x.setCount} sets · ${x.volume.toLocaleString()} total volume (sets × weight)`}</small></div></article>`).join('')}</div>` : `<p>No logged data for ${esc(selectedExercise)} yet.</p>`;
    }
  } else if (p === 'budget') {
    renderBudgetPage();
  } else home();
}

function home() {
  const habits = orderedItems('habits');
  const n = innerWidth < 600 ? 7 : 10;
  const days = Array.from({ length: n }, (_, i) => day(i - n + 1 - week * 7));
  const cls = d => d === day() ? 'today' : '';
  const weekdays = ['Su', 'M', 'T', 'W', 'Th', 'F', 'S'];
  const streaks = new Map(habits.map(h => [h.id, {
    count: h.trackByWeek ? weeklyStreak(h.id) : streak(h.id),
    unit: h.trackByWeek ? 'week' : 'day'
  }]));
  $('#grid').innerHTML = habits.length ? `<table><tr><th class="habit-heading" scope="col" aria-label="Habit names"></th><th class="week-nav"><button data-a="older" aria-label="Earlier dates" title="Earlier">&lt;</button></th>${days.map(d => `<th class="date-heading ${cls(d)}"><span class="weekday-indicator">${weekdays[new Date(`${d}T12:00:00`).getDay()]}</span>${d === day() ? '<em>Today</em>' : ''}${md(d)}</th>`).join('')}<th class="week-nav"><button data-a="newer" aria-label="Later dates" title="Later">&gt;</button></th></tr>${habits.map(h => {
    const currentStreak = streaks.get(h.id);
    return `<tr><th class="habit-cell" scope="row"><div class="habit-label"><button data-a="habit" data-id="${h.id}" title="Rename habit">${esc(h.name)}</button><span class="streak-badge" title="${currentStreak.count} ${currentStreak.unit} streak" aria-label="${currentStreak.count} ${currentStreak.unit} streak"><svg class="streak-star" viewBox="0 0 40 40" aria-hidden="true" focusable="false"><path d="M20 1 23.8 7.5 31 4.5 32.5 12 39 15 34 20 39 25 32.5 28 31 35.5 23.8 32.5 20 39 16.2 32.5 9 35.5 7.5 28 1 25 6 20 1 15 7.5 12 9 4.5 16.2 7.5Z"/><text x="20" y="25" text-anchor="middle">${currentStreak.count}</text></svg></span></div></th><td class="week-spacer"></td>${days.map(d =>
      `<td class="${cls(d)}"><button data-a="check" data-id="${h.id}" data-d="${d}" aria-label="${esc(h.name)} ${md(d)}" aria-pressed="${done(h.id, d)}">${done(h.id, d) ? '✕' : ''}</button></td>`).join('')}<td class="week-spacer"></td></tr>`;
  }).join('')}</table>` : '<p>No habits yet. Add one from Settings.</p>';
  const open = data.homework.filter(x => x.status !== 'Done').sort((a, b) => a.due.localeCompare(b.due));
  const today = day();
  const weekEnd = day(7);
  const soon = open.filter(x => x.due >= today && x.due <= weekEnd);
  $('#list').innerHTML = soon.map(hw).join('') || '<p>Nothing due in the next 7 days.</p>';
  const left = habits.filter(h => !done(h.id, day())).map(h => h.name);
  const late = open.filter(x => x.due < day()).length;
  const last = [...data.workouts].sort((a, b) =>
    String(b.date || '').localeCompare(String(a.date || '')) || Number(b.at || 0) - Number(a.at || 0)
  )[0];
  const activeBudgetId = data.budgetActive.find(x => x.id === 'current')?.planId;
  const activeBudget = data.budgetPlans.find(x => x.id === activeBudgetId);
  const workoutDate = last?.date ? new Date(`${last.date}T12:00:00`).toLocaleDateString() : '';
  $('#brief').innerHTML = [
    !habits.length ? 'No habits yet' : left.length ? `Still to do today: ${left.join(', ')}` : 'All habits done today',
    `Homework: ${soon.length} due in the next 7 days, ${late} overdue`,
    last ? `Most Recent workout: ${workoutDate} — ${last.planName || 'Workout'}` : 'No workouts logged yet',
    `Active budget: ${activeBudget?.name || 'None'}`
  ].map(t => `<li>${esc(t)}</li>`).join('');
  renderGoals();
  renderTodos();
}

function renderGoals() {
  const host = $('#goals');
  if (!host) return;
  const goals = orderedItems('goals');
  host.innerHTML = goals.length ? goals.map(goal => `<section class="goal-card">
    <button type="button" class="goal-toggle" data-a="toggle-goal" data-id="${esc(goal.id)}" aria-expanded="false">
      <span>${esc(goal.title)}</span><span class="goal-toggle-mark" aria-hidden="true">+</span>
    </button>
    <div class="goal-details" data-goal-details="${esc(goal.id)}" hidden><ul>${(goal.plan || []).map(item => `<li>${esc(item)}</li>`).join('')}</ul></div>
  </section>`).join('') : '<p>No goals yet. Add one in Settings.</p>';
}

function orderedItems(collection) {
  return [...data[collection]].sort((a, b) => {
    const order = item => item.order !== undefined ? Number(item.order) : Number(item.at || 0);
    return order(a) - order(b) || String(a.name || a.title || '').localeCompare(String(b.name || b.title || ''));
  });
}

function moveItem(collection, id, direction) {
  if (!['habits', 'goals'].includes(collection)) return;
  const items = orderedItems(collection);
  const index = items.findIndex(item => item.id === id);
  const next = index + (direction === 'up' ? -1 : 1);
  if (index < 0 || next < 0 || next >= items.length) return;
  [items[index], items[next]] = [items[next], items[index]];
  data[collection] = items.map((item, order) => ({ ...item, order }));
  data[collection].forEach(item => save(collection, { order: item.order }, item.id));
  refresh();
}

function renderTodos() {
  const host = $('#todo-list');
  if (!host) return;
  const renderItem = item => `<div class="todo-row ${item.done ? 'is-done' : ''}">
    <input type="checkbox" data-todo-check="${esc(item.id)}" aria-label="Mark ${esc(item.text)} ${item.done ? 'not done' : 'done'}" ${item.done ? 'checked' : ''}>
    ${item.done ? `<span class="todo-text">${esc(item.text)}</span>` : `<input class="todo-text" type="text" data-todo-text="${esc(item.id)}" value="${esc(item.text)}" aria-label="To Do item" maxlength="240">`}
  </div>`;
  const sortCreated = (a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0);
  const active = data.todos.filter(item => !item.done).sort(sortCreated);
  const completed = data.todos.filter(item => item.done).sort(sortCreated);
  host.innerHTML = `${active.map(renderItem).join('')}
  <div class="todo-row"><input type="checkbox" data-todo-empty-check aria-label="New To Do item checkbox"><input class="todo-text" type="text" data-todo-new aria-label="New To Do item" placeholder="Add a To Do item" maxlength="240"></div>`;
  host.insertAdjacentHTML('beforeend', completed.map(renderItem).join(''));
}

function purgeCompletedTodos() {
  if (!uid) return;
  const now = new Date();
  const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 1, 0, 0, 0).getTime();
  if (now.getTime() < cutoff) return;
  data.todos.filter(item => item.done && Number(item.completedAt || 0) < cutoff).forEach(item => remove('todos', item.id));
}

/* ---------- Events ---------- */
document.addEventListener('change', e => {
  const checkbox = e.target;
  if (checkbox.matches('[data-todo-check]')) {
    const id = checkbox.dataset.todoCheck;
    const item = data.todos.find(todo => todo.id === id);
    if (!item) return;
    const updated = { ...item, done: checkbox.checked, completedAt: checkbox.checked ? Date.now() : 0 };
    data.todos = data.todos.map(todo => todo.id === id ? updated : todo);
    save('todos', updated, id);
    renderTodos();
  } else if (checkbox.matches('[data-todo-empty-check]')) {
    checkbox.nextElementSibling?.focus();
  }
});

document.addEventListener('focusout', e => {
  const input = e.target;
  if (!input.matches('[data-todo-new], [data-todo-text]')) return;
  const text = input.value.trim();
  if (!text) return;
  if (input.matches('[data-todo-new]')) {
    const id = crypto.randomUUID?.() || `todo-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const completed = input.previousElementSibling?.checked || false;
    const item = { text, done: completed, completedAt: completed ? Date.now() : 0, createdAt: Date.now() };
    data.todos = [...data.todos, { ...item, id }];
    save('todos', item, id);
  } else {
    const id = input.dataset.todoText;
    const item = data.todos.find(todo => todo.id === id);
    if (!item || item.text === text) return;
    const updated = { ...item, text };
    data.todos = data.todos.map(todo => todo.id === id ? updated : todo);
    save('todos', updated, id);
  }
  renderTodos();
});

document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.matches('[data-todo-new], [data-todo-text]')) {
    e.preventDefault();
    e.target.blur();
  }
});

document.addEventListener('submit', e => {
  e.preventDefault();
  const f = e.target;
  if (f.id === 'plan-editor') { saveWorkoutPlan(f); return; }
  if (f.id === 'goal') {
    const formData = new FormData(f);
    const title = String(formData.get('title') || '').trim();
    const plan = String(formData.get('plan') || '').split(/\r?\n/).map(item => item.trim()).filter(Boolean);
    if (!title) return;
    save('goals', { title, plan, at: editingGoal ? (data.goals.find(item => item.id === editingGoal)?.at || Date.now()) : Date.now() }, editingGoal);
    const wasEditing = Boolean(editingGoal);
    editingGoal = null; f.reset(); $('#goal-submit').textContent = 'Add goal'; f.querySelector('[data-a="goal-cancel"]').hidden = true;
    say(wasEditing ? 'Goal updated' : 'Goal added');
    return;
  }
  const v = Object.fromEntries(new FormData(f));
  for (const k in v) v[k] = v[k].trim();
  if (f.id === 'habit') { save('habits', { name: v.name, at: Date.now() }); f.reset(); }
  else if (f.id === 'limit') {
    const id = encodeURIComponent(v.category);
    +v.amount ? save('limits', { category: v.category, amount: +v.amount }, id) : remove('limits', id);
    f.reset();
  } else {
    const c = f.dataset.c;
    save(c, editing ? v : { ...v, at: Date.now() }, editing);
    say('Saved');
    resetForm();
  }
});

document.addEventListener('change', e => {
  if (e.target.id === 'plan-select') refresh();
  else if (['fclass', 'fstatus', 'month'].includes(e.target.id)) refresh();
  if (e.target.matches('[data-budget-field], [data-budget-bill-field], [data-budget-category-field], [data-budget-fixed-category-field]')) {
    clearTimeout(budgetDraftTimer);
    persistBudgetDraft();
  }
});

document.addEventListener('input', e => {
  if (e.target.matches('[data-budget-field], [data-budget-bill-field], [data-budget-category-field], [data-budget-fixed-category-field]')) updateBudgetFromInput(e.target);
});

document.addEventListener('focusin', e => {
  if (e.target.matches('[data-budget-field], [data-budget-bill-field], [data-budget-category-field], [data-budget-fixed-category-field]')) budgetEditing = true;
});

document.addEventListener('focusout', e => {
  if (!e.target.matches('[data-budget-field], [data-budget-bill-field], [data-budget-category-field], [data-budget-fixed-category-field]')) return;
  setTimeout(() => {
    const active = document.activeElement;
    if (!active?.matches('[data-budget-field], [data-budget-bill-field], [data-budget-category-field], [data-budget-fixed-category-field]')) budgetEditing = false;
  }, 180);
});

document.addEventListener('click', e => {
  const b = e.target.closest('[data-a]');
  if (!b) return;
  const { a, c, id, d } = b.dataset;
  if (a === 'toggle-workout') {
    const card = b.closest('.recent-workout');
    const details = card.querySelector('.recent-workout-details');
    const expanded = b.getAttribute('aria-expanded') !== 'true';
    details.hidden = !expanded;
    b.setAttribute('aria-expanded', String(expanded));
    b.setAttribute('aria-label', `${expanded ? 'Hide' : 'Show'} sets for ${card.querySelector('.recent-workout-summary b').textContent}`);
    b.textContent = expanded ? '−' : '+';
    return;
  }
  if (a === 'toggle-goal') {
    const details = b.parentElement.querySelector('.goal-details');
    const expanded = b.getAttribute('aria-expanded') !== 'true';
    details.hidden = !expanded;
    b.setAttribute('aria-expanded', String(expanded));
    b.querySelector('.goal-toggle-mark').textContent = expanded ? '−' : '+';
    return;
  }
  if (a === 'move-item') {
    moveItem(c, id, b.dataset.direction);
    return;
  }
  if (a === 'toggle-track-week') {
    const habit = data.habits.find(item => item.id === id);
    if (!habit) return;
    const updated = { ...habit, trackByWeek: !habit.trackByWeek };
    data.habits = data.habits.map(item => item.id === id ? updated : item);
    save('habits', { trackByWeek: updated.trackByWeek }, id);
    refresh();
    return;
  }
  if (a === 'toggle-bodyweight') {
    const enabled = b.getAttribute('aria-pressed') !== 'true';
    b.setAttribute('aria-pressed', String(enabled));
    b.textContent = `Bodyweight: ${enabled ? 'On' : 'Off'}`;
    b.classList.toggle('bodyweight-on', enabled);
    return;
  }
  if (a === 'budget-add-bill' || a === 'budget-add-category' || a === 'budget-add-fixed-category') {
    clearTimeout(budgetDraftTimer);
    const draft = budgetDraftFromPage();
    const makeId = () => crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    if (a === 'budget-add-bill') draft.bills.push({ id: makeId(), name: '', amount: 0 });
    else if (a === 'budget-add-fixed-category') draft.fixedCategories.push({ id: makeId(), name: '', percent: 0, amount: 0 });
    else draft.categories.push({ id: makeId(), name: '', percent: 0, amount: 0 });
    persistBudgetDraft(draft); budgetEditing = false; renderBudgetPage();
    return;
  }
  if (a === 'budget-delete-bill' || a === 'budget-delete-category' || a === 'budget-delete-fixed-category') {
    clearTimeout(budgetDraftTimer);
    const draft = budgetDraftFromPage();
    if (a === 'budget-delete-bill') draft.bills = draft.bills.filter(item => item.id !== id);
    else if (a === 'budget-delete-fixed-category') draft.fixedCategories = draft.fixedCategories.filter(item => item.id !== id);
    else draft.categories = draft.categories.filter(item => item.id !== id);
    persistBudgetDraft(draft); budgetEditing = false; renderBudgetPage();
    return;
  }
  if (a === 'budget-save-plan') {
    clearTimeout(budgetDraftTimer);
    const draft = budgetDraftFromPage();
    persistBudgetDraft(draft);
    budgetEditing = false;
    const name = prompt('Name this budget plan:')?.trim();
    if (!name) return;
    const plan = { ...draft, name, createdAt: Date.now() };
    delete plan.id;
    const planRef = fs.doc(fs.collection(db, 'users', uid, 'budgetPlans'));
    save('budgetPlans', plan, planRef.id);
    data.budgetPlans = [...data.budgetPlans, { ...plan, id: planRef.id }];
    budgetEditing = false; renderBudgetPage(); say('Budget plan saved');
    return;
  }
  if (a === 'budget-view-plan') {
    const details = document.getElementById(`budget-plan-details-${id}`);
    const expanded = b.getAttribute('aria-expanded') !== 'true';
    details.hidden = !expanded; b.setAttribute('aria-expanded', String(expanded)); b.textContent = expanded ? 'Hide' : 'View';
    return;
  }
  if (a === 'budget-duplicate-plan') {
    const source = data.budgetPlans.find(plan => plan.id === id);
    if (!source) return;
    const makeId = () => crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const draft = { id: 'current', paycheckAmount: source.paycheckAmount,
      fixedCategories: (source.fixedCategories || []).map(item => ({ ...item, id: makeId() })),
      bills: (source.bills || []).map(item => ({ id: makeId(), name: item.name, amount: item.amount ?? Number(item.monthlyAmount || 0) })),
      categories: (source.categories || []).map(item => ({ ...item, id: makeId() })) };
    persistBudgetDraft(draft); budgetEditing = false; renderBudgetPage(); say('Plan copied into your draft');
    return;
  }
  if (a === 'budget-activate-plan') {
    if (!data.budgetPlans.some(plan => plan.id === id)) return;
    const active = { id: 'current', planId: id, activatedAt: Date.now() };
    data.budgetActive = [active]; save('budgetActive', active, 'current'); renderBudgetPage();
    return;
  }
  if (a === 'budget-delete-plan' && confirm('Delete this saved plan? This cannot be undone.')) {
    remove('budgetPlans', id); data.budgetPlans = data.budgetPlans.filter(plan => plan.id !== id);
    if (data.budgetActive.find(plan => plan.id === 'current')?.planId === id) {
      const active = { id: 'current', planId: '', activatedAt: Date.now() };
      data.budgetActive = [active]; save('budgetActive', active, 'current');
    }
    renderBudgetPage();
    return;
  }
  if (a === 'older' || a === 'newer') { week = Math.max(0, week + (a === 'older' ? 1 : -1)); refresh(); }
  if (a === 'check') done(id, d) ? remove('checks', `${id}_${d}`) : save('checks', { habit: id, date: d }, `${id}_${d}`);
  if (a === 'habit') {
    const name = prompt('Rename this habit, or clear the box to delete it.', data.habits.find(h => h.id === id).name);
    if (name === null) return;
    if (name.trim()) save('habits', { name: name.trim() }, id);
    else if (confirm('Delete this habit and its history?')) {
      data.checks.filter(x => x.habit === id).forEach(x => remove('checks', x.id));
      remove('habits', id);
    }
  }
  if (a === 'renamehabit') {
    const habit = data.habits.find(h => h.id === id);
    if (!habit) return;
    const name = prompt('Rename this habit.', habit.name);
    if (name?.trim()) save('habits', { name: name.trim() }, id);
  }
  if (a === 'delhabit' && confirm('Delete this habit and all its check-off history?')) {
    data.checks.filter(x => x.habit === id).forEach(x => remove('checks', x.id));
    remove('habits', id);
  }
  if (a === 'editgoal') {
    const goal = data.goals.find(item => item.id === id);
    if (!goal) return;
    editingGoal = id;
    $('#goal [name="title"]').value = goal.title || '';
    $('#goal [name="plan"]').value = (goal.plan || []).join('\n');
    $('#goal-submit').textContent = 'Save goal';
    $('#goal [data-a="goal-cancel"]').hidden = false;
    $('#goal').scrollIntoView({ behavior: 'smooth', block: 'center' });
    $('#goal [name="title"]').focus({ preventScroll: true });
  }
  if (a === 'goal-cancel') {
    editingGoal = null;
    $('#goal').reset(); $('#goal-submit').textContent = 'Add goal'; b.hidden = true;
  }
  if (a === 'delgoal' && confirm('Delete this goal?')) remove('goals', id);
  if (a === 'del' && confirm('Delete this entry?')) remove(c, id);
  if (a === 'edit') {
    if (page() === 'home') { history.replaceState(null, '', '#' + c); show(); }
    const x = data[c].find(x => x.id === id);
    resetForm(); editing = id;
    FIELDS[c].forEach(([k]) => $('#f').elements[k].value = x[k] ?? '');
    $('#f').scrollIntoView();
  }
  if (a === 'cancel') resetForm();
  if (a === 'plan-new') {
    editingPlan = null; $('#plan-editor').reset(); $('#plan-exercises').innerHTML = planExerciseRow();
    $('#plan-save-status').textContent = '';
    $('#plan-editor [data-a="plan-delete"]').hidden = true;
    $('#plan-editor').hidden = false; $('#plan-editor [name="planName"]').focus();
  }
  if (a === 'plan-edit') {
    const plan = data.workoutPlans.find(x => x.id === $('#plan-select').value);
    if (!plan) return say('Choose a plan to edit first.');
    editingPlan = plan.id; $('#plan-editor').reset(); $('#plan-editor [name="planName"]').value = plan.name;
    $('#plan-save-status').textContent = '';
    $('#plan-exercises').innerHTML = plan.exercises.map(planExerciseRow).join('');
    $('#plan-editor [data-a="plan-delete"]').hidden = false; $('#plan-editor').hidden = false;
  }
  if (a === 'plan-add-exercise') $('#plan-exercises').insertAdjacentHTML('beforeend', planExerciseRow());
  if (a === 'plan-save') saveWorkoutPlan($('#plan-editor'));
  if (a === 'plan-remove-exercise') b.closest('.plan-exercise-row').remove();
  if (a === 'plan-cancel') { $('#plan-editor').hidden = true; $('#plan-editor').reset(); editingPlan = null; }
  if (a === 'plan-delete' && editingPlan && confirm('Delete this workout plan? Existing workout history will remain.')) {
    remove('workoutPlans', editingPlan); $('#plan-editor').hidden = true; editingPlan = null; say('Workout plan deleted');
  }
  if (a === 'start-workout') {
    const planId = $('#new-plan-select').value;
    if (!planId) return say('Choose a workout plan first.');
    const plan = data.workoutPlans.find(x => x.id === planId);
    if (!plan) return say('That workout plan is still loading. Try again in a moment.');
    sessionStorage.setItem(`life-tracker-plan-${uid}-${planId}`, JSON.stringify(plan));
    location.href = `workout.html?plan=${encodeURIComponent(planId)}`;
  }
  if (a === 'muscle') { selectedMuscle = id; selectedExercise = ''; refresh(); }
  if (a === 'exercise') { selectedExercise = id; refresh(); }
});

$('#export').onclick = () => {
  const url = URL.createObjectURL(new Blob([JSON.stringify({ exported: new Date(), ...data, budgetDraft: budgetDraft() }, null, 2)], { type: 'application/json' }));
  Object.assign(document.createElement('a'), { href: url, download: `life-tracker-backup-${day()}.json` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};
addEventListener('hashchange', () => {
  if (uid && budgetEditing) { clearTimeout(budgetDraftTimer); persistBudgetDraft(); budgetEditing = false; }
  if (uid) show();
});
addEventListener('pagehide', () => {
  if (uid && budgetEditing) { clearTimeout(budgetDraftTimer); persistBudgetDraft(); budgetEditing = false; }
});
addEventListener('online', () => $('#sync').textContent = 'Online');
addEventListener('offline', () => $('#sync').textContent = 'Offline');
document.addEventListener('visibilitychange', () => !document.hidden && !(page() === 'budget' && budgetEditing) && refresh());
if ('serviceWorker' in navigator) {
  if (['localhost', '127.0.0.1'].includes(location.hostname)) navigator.serviceWorker.getRegistrations().then(regs => regs.forEach(r => r.unregister()));
  else navigator.serviceWorker.register('sw.js');
}
start().catch(() => say('Couldn’t load Firebase. Connect to the internet and reload.'));
