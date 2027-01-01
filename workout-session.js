import { firebaseConfig } from './firebase-config.js';

const $ = selector => document.querySelector(selector);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const day = () => new Date().toLocaleDateString('en-CA');
const planId = new URLSearchParams(location.search).get('plan');
const firebaseBase = 'https://www.gstatic.com/firebasejs/11.10.0/firebase-';
let fs, db, auth, currentUser, plan, uid, stopPlan = null, rendered = false, planLoadTimer = null, syncWarningTimer = null;

function fail(message) {
  clearTimeout(planLoadTimer);
  $('#session-loading').hidden = true;
  $('#workout-session-form').hidden = true;
  $('#session-unavailable').hidden = false;
  $('#session-error').textContent = message;
}

function setRow(targetReps, value = {}, bodyweight = false) {
  const reps = value.reps ?? targetReps ?? '';
  return `<div class="set-row"><span class="set-number"></span><label>Reps<input data-field="reps" type="number" min="1" step="1" value="${esc(reps)}" required inputmode="numeric"></label><label class="weight-field"${bodyweight ? ' hidden' : ''}>Weight<input data-field="weight" type="number" min="0" step="any" value="${esc(value.weight ?? '')}"${bodyweight ? '' : ' required'} inputmode="decimal"></label><button type="button" data-action="remove-set" class="quiet">Remove</button></div>`;
}

function updateSetNumbers(card) {
  card.querySelectorAll('.set-row').forEach((row, i) => row.querySelector('.set-number').textContent = `Set ${i + 1}`);
}

function renderExerciseCard(exercise, custom = false) {
  const targetSets = Math.max(1, Number(exercise.sets) || 1);
  const targetReps = Math.max(1, Number(exercise.reps) || 8);
  const muscle = exercise.muscle || 'Chest';
  const bodyweight = Boolean(exercise.bodyweight);
  const title = custom
    ? `<div class="session-new-exercise-fields"><label>Exercise<input data-field="exercise-name" maxlength="80" placeholder="Exercise name" required></label><label>Muscle<select data-field="muscle">${['Chest', 'Back', 'Shoulders', 'Biceps', 'Triceps', 'Legs', 'Glutes', 'Core'].map(name => `<option${name === muscle ? ' selected' : ''}>${name}</option>`).join('')}</select></label></div>`
    : `<div><h2>${esc(exercise.exercise)}</h2><p class="muted">${esc(muscle)} · Plan: ${targetSets} sets × ${targetReps} reps</p></div>`;
  return `<section class="session-exercise" data-exercise="${custom ? '' : esc(exercise.exercise)}" data-muscle="${esc(muscle)}" data-target-reps="${targetReps}" data-bodyweight="${bodyweight}"><div class="session-exercise-heading">${title}<div class="session-exercise-actions"><button type="button" data-action="toggle-bodyweight" aria-pressed="${bodyweight}" class="quiet bodyweight-toggle">Bodyweight: ${bodyweight ? 'On' : 'Off'}</button><button type="button" data-action="add-set">Add set</button><button type="button" data-action="remove-exercise" class="quiet">Remove exercise</button></div></div><div class="set-list">${Array.from({ length: targetSets }, () => setRow(targetReps, {}, bodyweight)).join('')}</div></section>`;
}

function setBodyweight(card, enabled) {
  card.dataset.bodyweight = String(enabled);
  const toggle = card.querySelector('[data-action="toggle-bodyweight"]');
  toggle.setAttribute('aria-pressed', String(enabled));
  toggle.textContent = `Bodyweight: ${enabled ? 'On' : 'Off'}`;
  toggle.classList.toggle('bodyweight-on', enabled);
  card.querySelectorAll('.weight-field').forEach(label => {
    label.hidden = enabled;
    label.querySelector('input').required = !enabled;
  });
}

async function diagnoseFirestore(user) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const token = await user.getIdToken();
    const endpoint = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(firebaseConfig.projectId)}/databases/(default)/documents/users/${encodeURIComponent(uid)}/workouts?pageSize=1&key=${encodeURIComponent(firebaseConfig.apiKey)}`;
    const response = await fetch(endpoint, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal, cache: 'no-store' });
    const body = await response.json().catch(() => ({}));
    if (response.ok) $('#session-sync').textContent = 'Firestore REST read succeeded';
    else $('#session-sync').textContent = `Firestore HTTP ${response.status}: ${body.error?.status || body.error?.message || 'request rejected'}`;
  } catch (error) {
    $('#session-sync').textContent = error.name === 'AbortError'
      ? 'Firestore REST check timed out after 12 seconds.'
      : `Firestore REST check failed: ${error.name}: ${error.message}`;
  } finally {
    clearTimeout(timeout);
  }
}

function restValue(value) {
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') return Number.isInteger(value)
    ? { integerValue: String(value) }
    : { doubleValue: value };
  return { stringValue: String(value ?? '') };
}

async function writeWorkoutDirectly(user, id, record) {
  const token = await user.getIdToken();
  const endpoint = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(firebaseConfig.projectId)}/databases/(default)/documents/users/${encodeURIComponent(uid)}/workouts?documentId=${encodeURIComponent(id)}&key=${encodeURIComponent(firebaseConfig.apiKey)}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: Object.fromEntries(Object.entries(record).map(([key, value]) => [key, restValue(value)])) }),
      signal: controller.signal,
      cache: 'no-store'
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`${body.error?.status || `HTTP ${response.status}`}: ${body.error?.message || 'Firestore rejected the write.'}`);
  } finally {
    clearTimeout(timeout);
  }
}

function renderWorkout() {
  $('#session-loading').hidden = true;
  $('#workout-session-form').hidden = false;
  $('#session-plan-name').textContent = plan.name;
  $('#workout-session-form').elements.date.value = day();
  $('#session-exercises').innerHTML = plan.exercises.map(exercise => renderExerciseCard(exercise)).join('');
  document.querySelectorAll('.session-exercise').forEach(updateSetNumbers);
}

document.addEventListener('click', event => {
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const exerciseCard = button.closest('.session-exercise');
  if (button.dataset.action === 'add-exercise') {
    $('#session-exercises').insertAdjacentHTML('beforeend', renderExerciseCard({ sets: 1, reps: 8 }, true));
    const cards = $('#session-exercises').querySelectorAll('.session-exercise');
    cards[cards.length - 1].querySelector('[data-field="exercise-name"]').focus();
    updateSetNumbers(cards[cards.length - 1]);
  } else if (button.dataset.action === 'add-set') {
    exerciseCard.querySelector('.set-list').insertAdjacentHTML('beforeend', setRow(exerciseCard.dataset.targetReps, {}, exerciseCard.dataset.bodyweight === 'true'));
    updateSetNumbers(exerciseCard);
  } else if (button.dataset.action === 'toggle-bodyweight') {
    setBodyweight(exerciseCard, exerciseCard.dataset.bodyweight !== 'true');
  } else if (button.dataset.action === 'remove-set') {
    button.closest('.set-row').remove();
    updateSetNumbers(exerciseCard);
  } else if (button.dataset.action === 'remove-exercise') {
    exerciseCard.remove();
  }
});

$('#workout-session-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const entries = [...$('#session-exercises').querySelectorAll('.session-exercise')].flatMap(card =>
    [...card.querySelectorAll('.set-row')].map((row, index) => {
      const bodyweight = card.dataset.bodyweight === 'true';
      return {
        exercise: card.querySelector('[data-field="exercise-name"]')?.value.trim() || card.dataset.exercise,
        muscle: card.querySelector('[data-field="muscle"]')?.value || card.dataset.muscle,
        bodyweight,
        setNumber: index + 1,
        reps: Number(row.querySelector('[data-field="reps"]').value),
        ...(bodyweight ? {} : { weight: Number(row.querySelector('[data-field="weight"]').value) })
      };
    })
  );
  if (!entries.length) {
    $('#session-status').textContent = 'Add at least one set before saving.';
    return;
  }
  const button = $('#save-session');
  button.disabled = true;
  $('#session-status').textContent = 'Saving workout…';
  const sessionId = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const date = form.elements.date.value;
  const notes = form.elements.sessionNotes.value.trim();
  try {
    const pendingKey = `life-tracker-pending-workouts-${uid}`;
    const writes = entries.map(x => {
      const ref = fs.doc(fs.collection(db, 'users', uid, 'workouts'));
      const record = { ...x, sets: 1, date, planId: plan.id, planName: plan.name, sessionId, notes, at: Date.now() };
      return { ref, record };
    });
    try {
      const pending = JSON.parse(sessionStorage.getItem(pendingKey) || '[]');
      sessionStorage.setItem(pendingKey, JSON.stringify([...pending, ...writes.map(x => ({ ...x.record, id: x.ref.id, _localPending: true }))]));
    } catch {}
    if (navigator.onLine && currentUser) {
      $('#session-status').textContent = 'Sending workout directly to Firestore…';
      await Promise.all(writes.map(x => writeWorkoutDirectly(currentUser, x.ref.id, x.record)));
      try {
        const pending = JSON.parse(sessionStorage.getItem(pendingKey) || '[]');
        const savedIds = new Set(writes.map(x => x.ref.id));
        sessionStorage.setItem(pendingKey, JSON.stringify(pending.map(x => savedIds.has(x.id) ? { ...x, _localPending: false } : x)));
      } catch {}
      $('#session-status').textContent = 'Workout synced to Firebase.';
    } else {
      await Promise.all(writes.map(x => fs.setDoc(x.ref, x.record)));
      $('#session-status').textContent = 'Workout saved offline; it will sync when you reconnect.';
    }
    button.textContent = 'Saved';
    setTimeout(() => { location.href = './index.html#workouts'; }, 900);
  } catch (error) {
      $('#session-status').textContent = `Firebase write failed: ${error.name === 'AbortError' ? 'timed out after 15 seconds' : error.code || error.message}. Your workout is still saved in this tab.`;
      button.disabled = false;
      button.textContent = 'Save workout';
  }
});

async function start() {
  if (!planId) return fail('No workout plan was selected. Return to the workout page and start again.');
  if (firebaseConfig.apiKey.startsWith('PASTE')) return fail('Add your Firebase values to firebase-config.js first.');
  const [appModule, authModule, firestore] = await Promise.all(['app', 'auth', 'firestore'].map(name => import(firebaseBase + name + '.js')));
  const app = appModule.initializeApp(firebaseConfig);
  auth = authModule.getAuth(app);
  fs = firestore;
  db = firestore.initializeFirestore(app, {
    localCache: firestore.persistentLocalCache({ tabManager: firestore.persistentMultipleTabManager() }),
    experimentalForceLongPolling: true,
    experimentalAutoDetectLongPolling: false
  });
  authModule.onAuthStateChanged(auth, async user => {
    currentUser = user;
    if (!user) return fail('You are signed out. Sign in on the main page, then start the workout again.');
    uid = user.uid;
    $('#session-sync').textContent = navigator.onLine ? 'Checking Firestore…' : 'Offline';
    try {
    $('#session-sync').textContent = 'Checking Firestore directly…';
    diagnoseFirestore(user);
      const stored = sessionStorage.getItem(`life-tracker-plan-${uid}-${planId}`);
      if (stored) {
        const cachedPlan = JSON.parse(stored);
        if (cachedPlan.id === planId && Array.isArray(cachedPlan.exercises) && cachedPlan.exercises.length) {
          plan = cachedPlan;
          rendered = true;
          clearTimeout(planLoadTimer);
          renderWorkout();
          return;
        }
      }
      const planRef = firestore.doc(db, 'users', user.uid, 'workoutPlans', planId);
      planLoadTimer = setTimeout(() => {
        if (!rendered) fail('The workout plan is taking too long to load. Check your connection and return to the workout log.');
      }, 15000);
      stopPlan = firestore.onSnapshot(planRef, { includeMetadataChanges: true }, snapshot => {
        $('#session-sync').textContent = snapshot.metadata.fromCache ? 'Loaded from device cache' : 'Connected';
        if (!snapshot.exists()) {
          if (!snapshot.metadata.fromCache) fail('This workout plan could not be found.');
          return;
        }
        plan = { ...snapshot.data(), id: snapshot.id };
        if (!Array.isArray(plan.exercises) || !plan.exercises.length) return fail('This workout plan has no exercises. Edit the plan and add an exercise first.');
        if (!rendered) {
          rendered = true;
          clearTimeout(planLoadTimer);
          renderWorkout();
        }
      }, error => fail(`Couldn’t load the workout plan: ${error.code || error.message}`));
    } catch (error) {
      fail(`Couldn’t load the workout plan: ${error.code || error.message}`);
    }
  });
}

addEventListener('online', () => $('#session-sync').textContent = 'Online');
addEventListener('offline', () => $('#session-sync').textContent = 'Offline');
addEventListener('pagehide', () => { stopPlan?.(); clearTimeout(syncWarningTimer); });
start().catch(error => fail(`Couldn’t load Firebase: ${error.code || error.message}`));
