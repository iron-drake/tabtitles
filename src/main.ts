import '@fontsource-variable/atkinson-hyperlegible-next';
import './style.css';
import { LANGUAGES, isPair, type Language, type Pair } from '../shared/languages.ts';
import type { Caption, OwnCaption, Person } from '../shared/protocol.ts';
import { canTellApart, languageName, preferredLanguage } from './languages.ts';
import { Player, asFile } from './playback.ts';
import { RoomClient, ask } from './room-client.ts';
import { Captioner, type Status } from './speech/captioner.ts';
import { noticeCrash, nowUsing } from './speech/crashes.ts';
import {
  MODELS,
  describeSlowness,
  isPhone,
  onDevice,
  planOf,
  plansFor,
  thisDevice,
  type Device,
  type ModelChoice,
  type Plan,
} from './speech/plans.ts';
import { MAX_PLAYABLE, Transcript, speakerColor } from './transcript.ts';
import { LiveTranslator, translatorSize } from './translate/live-translator.ts';
import { openTranslator } from './translate/translator.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const lobby = $('lobby');
const startPage = $('start');
const pairSelects = [$<HTMLSelectElement>('first-language'), $<HTMLSelectElement>('second-language')] as const;
const codeInput = $<HTMLInputElement>('room-code');
const joinPage = $<HTMLFormElement>('join');
const nameInput = $<HTMLInputElement>('name');
const modelSelect = $<HTMLSelectElement>('model');
const roomView = $('room');
const microphoneSelect = $<HTMLSelectElement>('microphone');
const micButton = $<HTMLButtonElement>('mic');
const download = $<HTMLProgressElement>('download');

/** The room in the address, or nothing on the start page. */
let room = '';
/** Its two languages. Everyone can speak both. */
let pair: Pair = ['en', 'ja'];
let device: Device = { gpu: false, phone: isPhone(), crashed: [], tooSlow: {} }; // until the browser has said whether there is a GPU

let client: RoomClient | null = null;
let me: Person | undefined;
let micOn = false;
const translator = new LiveTranslator(openTranslator, publish, showTranslationStatus);
const captioner = new Captioner({
  status: showStatus,
  level: (level) => micButton.style.setProperty('--level', level.toFixed(2)),
});
/** What the speech model was given for the last captions of this person. It never leaves this page. */
const sounds = new Map<string, Blob>();
const player = new Player((playing) => (captioner.paused = playing)); // or this would be captioned as well

/** What someone chose, for this tab and as a suggestion for the next one. Two windows can be two people. */
const recall = (key: string) => sessionStorage.getItem(key) ?? localStorage.getItem(key);
function remember(key: string, value: string): void {
  sessionStorage.setItem(key, value);
  localStorage.setItem(key, value);
}

const names = (languages: readonly Language[]) => languages.map(languageName).join(' or ');
const modelChoice = () => modelSelect.value as ModelChoice;

// ---- Start page ----

const suggested = readLink(`+${localStorage.getItem('pair')}`).languages ?? pair;
const byName = [...LANGUAGES].sort((a, b) => languageName(a).localeCompare(languageName(b)));
for (const [i, select] of pairSelects.entries()) {
  select.append(...byName.map((code) => new Option(languageName(code), code)));
  select.value = suggested[i]!;
  select.onchange = () => {
    const same = pairSelects[0].value === pairSelects[1].value;
    pairSelects[1].setCustomValidity(same ? 'Choose two different languages.' : '');
  };
}

/** The room that this person has just created. */
let created = '';

$<HTMLFormElement>('create').onsubmit = async (event) => {
  event.preventDefault();
  const languages = pairSelects.map((select) => select.value);
  if (!isPair(languages)) return; // the browser has already said why
  localStorage.setItem('pair', languages.join('+'));
  const opened = await waitFor(event.target as HTMLFormElement, ask({ type: 'create', languages }));
  if (!opened) return;
  created = opened.code;
  goTo(opened);
};

$<HTMLFormElement>('find').onsubmit = async (event) => {
  event.preventDefault();
  const form = event.target as HTMLFormElement;
  const text = codeInput.value;
  const { code, languages } = text.includes('#') ? readLink(text) : { code: tidyCode(text) };
  if (!isCode(code)) return complain(form, `A room code has 12 digits, but this has ${code.replace(/\D/g, '').length}.`);
  if (languages) return goTo({ code, languages });
  const unknown = 'There is no room with this code. Check it, or ask for the invite link.';
  const found = await waitFor(form, ask({ type: 'find', room: code }), unknown);
  if (!found) return;
  // The server can be newer than this page, which would then ask again and again.
  if (isPair(found.languages)) goTo(found);
  else complain(form, 'This page does not know the languages of this room. Try reloading it.');
};

function goTo({ code, languages }: { code: string; languages: Pair }): void {
  location.hash = [code, ...languages].join('+');
}

/** Undefined if there was a problem, which it shows, or if they have followed a link to a room in the meantime. */
async function waitFor<T>(form: HTMLFormElement, answer: Promise<T>, ifNothing = ''): Promise<T | undefined> {
  const button = form.querySelector('button')!;
  button.disabled = true;
  complain(form, '');
  try {
    const result = await answer;
    if (startPage.hidden) return undefined;
    if (!result) complain(form, ifNothing);
    return result;
  } catch (error) {
    complain(form, (error as Error).message);
  } finally {
    button.disabled = false;
  }
}

function complain(form: HTMLFormElement, problem: string): void {
  const notice = form.querySelector<HTMLElement>('.notice')!;
  notice.textContent = problem;
  notice.hidden = !problem;
  if (problem) notice.scrollIntoView({ block: 'nearest' }); // on a phone, "Join a room" is below the screen
}

// ---- Join page ----

modelSelect.append(new Option('Automatic', 'auto'), ...MODELS.map((model) => new Option('', model)));
void thisDevice().then((found) => {
  device = found;
  describeModel();
});
// Only until the tab is closed. A reload would otherwise lose it, and with it the reason for the choice.
modelSelect.value = sessionStorage.getItem('model') ?? 'auto';
if (!modelSelect.value) modelSelect.value = 'auto'; // it was one that no longer exists
modelSelect.onchange = () => {
  sessionStorage.setItem('model', modelSelect.value);
  describeModel();
};
nameInput.value = recall('name') ?? '';

joinPage.onsubmit = (event) => {
  event.preventDefault();
  remember('name', nameInput.value);
  history.pushState({ inside: true }, '');
  enterRoom();
  if ((event.submitter as HTMLButtonElement | null)?.value !== 'read') startCaptions();
};

for (const button of document.querySelectorAll<HTMLButtonElement>('.copy-link')) {
  button.onclick = async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      button.textContent = 'Copied';
      setTimeout(() => (button.textContent = 'Copy invite link'), 2000);
    } catch {
      prompt('Copy this link:', location.href);
    }
  };
}

/** People who know that there is a better model should not have to wonder why they do not get it. */
function whyNotBest(plan: Plan): string {
  const choice = modelChoice();
  if (choice === plan.id) return ' You picked this model yourself.';
  if (choice === 'auto' && device.phone) return '';
  const { name, languages, usesGpu } = planOf(choice === 'auto' ? 'nanoCpu' : choice, pair);
  const unknown = pair.filter((language) => languages && !languages.includes(language));
  if (unknown.length) return ` ${name} does not know ${names(unknown)}.`;
  if (!canTellApart(pair)) return ` ${name} cannot tell these languages apart.`;
  const [crashed] = device.crashed;
  if (crashed) return ` This page crashed while using ${onDevice(planOf(crashed, pair))}.`;
  if (usesGpu && !device.gpu) return ' The model that you picked needs a GPU.';
  return MODELS.slice(0, MODELS.indexOf(plan.id))
    .map((better) => device.tooSlow[better] && ` ${describeSlowness(planOf(better, pair), device.tooSlow[better])}`)
    .join('');
}

function describeModel(): void {
  for (const [i, model] of MODELS.entries()) {
    const { name, languages = LANGUAGES, megabytes, usesGpu } = planOf(model, pair);
    const option = modelSelect.options[i + 1]!; // after "Automatic"
    option.text = `${name} (${languages.length} languages), on ${usesGpu ? 'GPU' : 'CPU'}, ${megabytes} MB`;
    option.disabled = usesGpu && !device.gpu;
  }
  const best = (device: Device) => plansFor(pair, modelChoice(), device)[0]!;
  const plan = best(device);
  let hint = `If you speak: ${onDevice(plan)}. Downloads ${plan.megabytes}\u00a0MB the first time.`;
  if (!('Translator' in self)) hint += ` The translator is about ${2 * translatorSize(pair)}\u00a0MB more.`;
  if (device.noGpu && plan !== best({ ...device, gpu: true })) hint += ` ${device.noGpu}`;
  if (plan.id !== modelSelect.value) hint += whyNotBest(plan);
  $('model-hint').textContent = hint;
}

// ---- Which page ----

/** An invite link ends in "#", the room and its two languages: "#4829-3710-5620+en+ja". */
function readLink(link: string): { code: string; languages?: Pair } {
  const [code = '', ...rest] = linkIn(link).split('+');
  const languages = rest.map((part) => part.toLowerCase());
  return { code: tidyCode(code), languages: isPair(languages) ? languages : undefined };
}

/** The part of a pasted text that says which room it is. In Japanese, the next word can follow without a space. */
function linkIn(text: string): string {
  const end = text.split('#').pop()!.trim().replace(/%2B/gi, '+'); // some apps write it like that
  return /^[a-z0-9+-]*/i.exec(end)![0];
}

/** Accepts what people type on a phone or a Japanese keyboard: "４８２９ ３７１０ ５６２０". */
function tidyCode(text: string): string {
  const latin = text.replace(/[٠-٩۰-۹]/g, (digit) => String(digit.charCodeAt(0) & 15)); // from Arabic and Persian
  const plain = latin.normalize('NFKC').trim().toLowerCase();
  const digits = plain.replace(/\D/g, '');
  return digits.length === 12 ? digits.replace(/(....)(?=.)/g, '$1-') : plain;
}

const isCode = (code: string) => /^\d{4}-\d{4}-\d{4}$/.test(code);

/**
 * The address says which room it is, and the browser's history whether somebody has entered it. So "Back" leaves a
 * room, and a reload does not.
 */
function route(notice = ''): void {
  const link = readLink(location.hash);
  const inside = history.state?.inside === true;
  if (client && inside && link.code === room) return;
  const left = client && room;
  if (client) closeRoom();
  // A room without its languages is like a code that somebody has typed, so the server has to know the rest.
  const isWhole = isCode(link.code) && link.languages;
  if (link.code && !isWhole) history.replaceState(null, '', location.pathname);
  room = isWhole ? link.code : '';
  if (link.languages) pair = link.languages;
  describeModel();
  if (room && inside) return enterRoom();

  roomView.hidden = true;
  lobby.hidden = false;
  startPage.hidden = !!room;
  joinPage.hidden = !room;
  if (link.code && !isCode(link.code)) notice = 'This invite link is not complete. Ask for it again, or type the room code.';
  else if (link.code && !isWhole) {
    codeInput.value = link.code;
    $<HTMLFormElement>('find').requestSubmit();
  }
  if (room && !isSecureContext) {
    $<HTMLButtonElement>('speak').disabled = true;
    notice ||= 'Browsers only allow the microphone on https:// pages. On this address you can only read along.';
  }
  $('lobby-notice').textContent = notice;
  $('lobby-notice').hidden = !notice;
  document.title = room ? `Room ${room} – Tabtitles` : 'Tabtitles';
  $('join-title').textContent =
    room === left && !notice ? `You left room ${room}`
    : room === created ? `Room ${room} is ready`
    : `Room ${room}`;
  $('join-languages').textContent = `You can speak ${names(pair)}. Every caption appears in both.`;
}
addEventListener('popstate', () => changePage()); // also when a link changes the part after "#"

/** Also tells people who use a screen reader where they are now. */
function changePage(notice?: string): void {
  route(notice);
  if (!lobby.hidden) (room ? $('join-title') : lobby).focus({ focusVisible: false });
}

// ---- Room ----

const panes = [...document.querySelectorAll<HTMLElement>('.pane')].map((pane) => new Transcript(pane));
/** What a screen reader reads out: the half in their language, or the one that they move to. */
let reading = panes[0]!;
/** Only from the first new caption on, or it would repeat everything that was said before. */
let announcing = false;
for (const pane of panes) pane.onfocus = () => read(pane);

function read(pane: Transcript): void {
  reading = pane;
  for (const each of panes) each.announce(announcing && each === reading);
}

function enterRoom(): void {
  document.title = `${room} – Tabtitles`;
  lobby.hidden = true;
  roomView.hidden = false;
  $('room-name').textContent = room;
  openPanes();
  showStatus({ state: 'off' });
  void keepScreenOn();

  client = new RoomClient(room, nameInput.value, pair, {
    welcome({ you, languages, people, captions }) {
      $('connection').hidden = true;
      showPeople(people, you);
      followRoom(languages);
      for (const pane of panes) pane.dropUnfinished(); // sentences cut off by an outage
      for (const caption of captions) show(caption, true);
    },
    people: (people) => showPeople(people, me?.id),
    caption(caption) {
      announcing = true;
      read(reading);
      // Ours are already shown, unless we said them before the first connection.
      if (caption.speaker !== me?.id || caption.final) show(caption);
    },
    offline(ended) {
      if (ended) return leave(ended);
      $('connection').hidden = false;
    },
  });
}

/** The languages are a matter of the room, whatever somebody has made of the link. */
function followRoom(languages: Pair): void {
  if (languages.join() === pair.join()) return;
  pair = languages;
  translator.forget();
  history.replaceState(history.state, '', `#${[room, ...pair].join('+')}`); // so that copying it is an invitation
  openPanes();
  if (micOn) startCaptions();
}

function openPanes(): void {
  panes.forEach((pane, i) => pane.open(pair[i]!));
  announcing = false;
  const mine = panes[pair.indexOf(preferredLanguage(pair))]!;
  read(mine);
  mine.focus();
}

function show(caption: Caption, isOld?: boolean): void {
  // Next to the original, which is what the app thinks it heard.
  const sound = caption.speaker === me?.id ? sounds.get(caption.id) : undefined;
  const play = sound && (() => player.play(sound));
  panes.forEach((pane, i) => pane.show(caption, isOld, pair[i] === caption.lang ? play : undefined));
}

function leave(notice: string): void {
  history.replaceState(null, '');
  changePage(notice);
}

function closeRoom(): void {
  captioner.stop();
  player.stop();
  sounds.clear();
  translator.forget();
  client?.leave();
  client = null;
  me = undefined;
  void wakeLock?.release();
}

function showPeople(people: Person[], myId: string | undefined): void {
  me = people.find((person) => person.id === myId) ?? me;
  $('people').replaceChildren(
    ...people.map((person) => {
      const item = document.createElement('li');
      item.className = person.mic;
      item.style.setProperty('--color', speakerColor(person.color));
      const name = document.createElement('bdi');
      name.textContent = person.name;
      const state = document.createElement('span');
      state.className = 'visually-hidden';
      state.textContent = { off: ', microphone off', loading: ', getting ready', listening: '', speaking: ', speaking' }[
        person.mic
      ];
      item.append(name, person.id === myId ? ' (you)' : '', state);
      return item;
    }),
  );
}

// ---- Microphone ----

function startCaptions(): void {
  const here = client;
  prepareTranslator();
  void captioner.start({
    pair,
    choice: modelChoice(),
    microphone: recall('microphone') ?? undefined,
    onSound(id, samples) {
      if (here !== client) return;
      sounds.set(id, asFile(samples));
      const [oldest] = sounds.keys();
      if (sounds.size > MAX_PLAYABLE) sounds.delete(oldest!);
    },
    // The last words may only be ready after leaving. They must not turn up in the next room.
    onCaption(caption) {
      if (here !== client) return;
      publish(caption);
      translator.add(caption, pair);
    },
  });
}

let microphoneInUse = '';

/** Only if there is a choice. Browsers tell the names once people have allowed the microphone. */
async function listMicrophones(): Promise<void> {
  const devices = (await navigator.mediaDevices?.enumerateDevices().catch(() => [])) ?? [];
  const microphones = devices.filter(({ kind, label }) => kind === 'audioinput' && label);
  microphoneSelect.replaceChildren(...microphones.map(({ label, deviceId }) => new Option(label, deviceId)));
  microphoneSelect.value = microphoneInUse;
  // Chrome lists these a second time, as "Default - Microphone".
  const real = microphones.filter(({ deviceId }) => !['default', 'communications'].includes(deviceId));
  $('microphones').hidden = real.length < 2;
}
microphoneSelect.onchange = () => {
  microphoneInUse = microphoneSelect.value; // or will be. If it does not work, choosing the old one again is a change.
  remember('microphone', microphoneInUse);
  if (micOn) startCaptions();
};
navigator.mediaDevices?.addEventListener('devicechange', () => void listMicrophones());

function publish(caption: OwnCaption): void {
  client?.caption(caption);
  // Shown right away, without waiting for the server to send it back.
  if (me) show({ ...caption, speaker: me.id, name: me.name, color: me.color });
}

function prepareTranslator(): void {
  // Phones have little memory and often a weak connection, so there it is one large download after the other.
  if (device.phone && !micButton.classList.contains('on')) return;
  // Chrome wants a click for each direction, and there was only one. So begin with the more likely one.
  const [one, other] = pair;
  translator.prepare(preferredLanguage(pair) === other ? [other, one] : pair);
  showTranslationStatus();
}

addEventListener('online', () => micOn && prepareTranslator()); // in case it could not be loaded before

function showTranslationStatus(): void {
  const text = micOn ? translator.message(pair) : '';
  if ($('translation-status').textContent !== text) $('translation-status').textContent = text;
}

function showStatus(status: Status): void {
  const wasOn = micButton.classList.contains('on');
  micOn = status.state !== 'off';
  micButton.textContent = micOn ? 'Turn microphone off' : 'Turn microphone on';
  micButton.classList.toggle('on', status.state === 'on');
  download.hidden = true;
  let text = '';
  let detail = '';
  switch (status.state) {
    case 'off':
      text = status.problem ?? 'Your microphone is off.';
      if (status.problem) void listMicrophones(); // another one may work
      client?.mic('off');
      break;
    case 'starting': {
      const { plan, loaded = 0, total = 0 } = status;
      text = status.step === 'microphone' ? 'Allow the microphone to start.' : 'Getting the speech model ready…';
      if (status.trouble) detail = 'The connection broke off. Trying again…';
      else if (plan && loaded < total) {
        detail = `Loading ${plan.name}: ${megabytes(loaded)} of ${megabytes(total)} MB${howFast(plan, loaded)}`;
        download.value = loaded / total;
        download.hidden = false;
      } else if (plan && total) detail = `Starting ${plan.name}…`;
      client?.mic('loading');
      break;
    }
    case 'on':
      text =
        status.paused ? 'Playing what the app heard. It does not listen meanwhile.'
        : status.silent ? 'Listening, but there is no sound at all. Is your microphone muted?'
        : status.behind ? 'This device is falling behind. Captions will be late.'
        : status.unclear ? `Listening, but recognising no words. Are you speaking ${names(pair)}?`
        : status.telephone ? 'Listening, but this microphone sounds like a telephone. Another one gives better captions.'
        : 'Listening. Just talk.';
      detail = `${onDevice(status.plan)}, ${(status.milliseconds / 1000).toFixed(1)} s per phrase.`;
      microphoneInUse = status.microphone;
      if (!wasOn) void listMicrophones();
      detail += status.problem ? ` ${status.problem}` : whyNotBest(status.plan);
      client?.mic(status.speaking ? 'speaking' : 'listening');
      break;
  }
  $('status').classList.toggle('problem', status.state === 'off' && !!status.problem);
  if ($('status-text').textContent !== text) $('status-text').textContent = text; // do not re-announce
  $('status-detail').textContent = detail;
  if (device.phone && !wasOn && status.state === 'on') prepareTranslator();
  showTranslationStatus();
  modelInUse = status.state === 'off' ? undefined : status.plan?.id;
  nowUsing(modelInUse);
}
let modelInUse: string | undefined;

const megabytes = (bytes: number) => Math.round(bytes / 1e6);

/** Over the last seconds, so that people can tell a slow connection from a slow device. */
function howFast(plan: Plan, loaded: number): string {
  const now = performance.now();
  if (recent.plan !== plan || loaded < recent.steps.at(-1)!.loaded) recent = { plan, steps: [{ at: now, loaded }] };
  recent.steps.push({ at: now, loaded });
  while (now - recent.steps[0]!.at > 5000) recent.steps.shift();
  const [first] = recent.steps;
  const seconds = (now - first!.at) / 1000;
  return seconds < 2 ? '' : `, ${((loaded - first!.loaded) / 1e6 / seconds).toFixed(1)} MB per second`;
}
let recent: { plan?: Plan; steps: { at: number; loaded: number }[] } = { steps: [] };

micButton.onclick = () => {
  if (micOn) captioner.stop();
  else if (nameInput.value.trim() || !isSecureContext) startCaptions(); // which says what the problem is
  else leave('Enter your name to speak.'); // reading along does not need one
};
$('leave').onclick = () => history.back(); // to the join page, which is always the step before a room
/** Someone reading along may not touch the screen for a long time. Browsers undo this when the page is hidden. */
let wakeLock: WakeLockSentinel | undefined;
async function keepScreenOn(): Promise<void> {
  wakeLock = await navigator.wakeLock?.request('screen').catch(() => undefined);
}
document.addEventListener('visibilitychange', () => {
  nowUsing(modelInUse);
  if (client && !document.hidden) void keepScreenOn();
});
addEventListener('pagehide', () => nowUsing());

// A reload goes back into the room, but not a copy of this tab, which would throw this one out of it.
const [visit] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
const isReload = visit?.type === 'reload' || !!(document as { wasDiscarded?: boolean }).wasDiscarded;
const before = noticeCrash();
const crashed = MODELS.find((model) => model === before);
if (!isReload && !crashed) history.replaceState(null, '');
route(); // at the end, when everything that it uses is there
if (crashed && client) {
  const model = onDevice(planOf(crashed, pair));
  showStatus({ state: 'off', problem: `This page crashed while using ${model}. Your microphone is off.` });
}
