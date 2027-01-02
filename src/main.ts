import '@fontsource-variable/atkinson-hyperlegible-next';
import { renderSVG } from 'uqr';
import './style.css';
import { LANGUAGES, isPair, type Language, type Pair } from '../shared/languages.ts';
import { nameOfSound, nameOfVoice, type Caption, type MicState, type Origin, type OwnCaption, type Person } from '../shared/protocol.ts';
import { canShareSound, chooseSound, type ComputerSound } from './computer-sound.ts';
import { Conversation } from './conversation.ts';
import { Correction } from './correction.ts';
import { isWrittenIn, languageName, preferredLanguage } from './languages.ts';
import { Player, asFile, samplesOf } from './playback.ts';
import { RoomClient, createRoom, findRoom } from './room-client.ts';
import { problemWith, roomKeys, tidyCode } from './room-keys.ts';
import { SmallWindow } from './small-window.ts';
import { Captioner, type StartOptions, type Status } from './speech/captioner.ts';
import { unchanged, type Span } from './speech/changes.ts';
import { noticeCrash, nowUsing } from './speech/crashes.ts';
import { Detector } from './speech/detector.ts';
import { Models } from './speech/models.ts';
import {
  MODELS,
  PLANS,
  describeSlowness,
  forgetSpeeds,
  isPhone,
  onDevice,
  planOf,
  plansFor,
  thisDevice,
  type Device,
  type Plan,
  type Wish,
} from './speech/plans.ts';
import { Speakers, VoiceModel } from './speech/speakers.ts';
import { merge, namesAdded, namesOf, standsIn, termsIn } from './term-list.ts';
import { MAX_RECORDED, Transcript, speakerColor } from './transcript.ts';
import { LiveTranslator, translatorSize } from './translate/live-translator.ts';
import { PLAMO, closeTranslators, hasBuiltIn, openTranslator, plamo, type Context } from './translate/translator.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const lobby = $('lobby');
const startPage = $('start');
const pairSelects = [$<HTMLSelectElement>('first-language'), $<HTMLSelectElement>('second-language')] as const;
const ownTermsInput = $<HTMLTextAreaElement>('own-terms');
const codeInput = $<HTMLInputElement>('room-code');
const joinPage = $<HTMLFormElement>('join');
const nameInput = $<HTMLInputElement>('name');
const modelSelect = $<HTMLSelectElement>('model');
const gpuBox = $<HTMLInputElement>('gpu');
const betterBox = $<HTMLInputElement>('better');
const roomView = $('room');
const microphoneSelect = $<HTMLSelectElement>('microphone');
const micButton = $<HTMLButtonElement>('mic');
const soundButton = $<HTMLButtonElement>('sound');
const termsPanel = $<HTMLDetailsElement>('expect');
const termsInput = $<HTMLTextAreaElement>('terms');
const download = $<HTMLProgressElement>('download');
const invite = $('invite');
const saveButtons = document.querySelectorAll<HTMLButtonElement>('.save-text');

const START_TITLE = document.title;
/** The room in the address, or nothing on the start page. */
let room = '';
/** Its two languages. Everyone can speak both. */
let pair: Pair = ['en', 'ja'];
let device: Device = { gpu: false, gpuForCohere: false, phone: isPhone(), crashed: [], tooSlow: {} }; // until the browser has said whether there is a GPU

let isDeviceKnown = false;

let client: RoomClient | null = null;
let me: Person | undefined;
let micOn = false;
let micStatus: Status = { state: 'off' };
const translator = new LiveTranslator(
  (from, to, tell) => openTranslator(from, to, tell, wantsBetter()),
  publish,
  showTranslationStatus,
  contextOf,
);
const models = new Models();
const shared = { models, detector: new Detector() };
const captioner = new Captioner(shared, {
  status: showStatus,
  level: (level) => micButton.style.setProperty('--level', level.toFixed(2)),
});
/** What another tab or an app plays. In the room, it is somebody of its own: "Ben's tab". */
const sound = {
  captioner: new Captioner(shared, {
    status: showSound,
    level: (level) => soundButton.style.setProperty('--level', level.toFixed(2)),
  }),
  client: null as RoomClient | null,
  person: undefined as Person | undefined,
  speakers: undefined as Speakers | undefined,
  from: 'tab' as Origin,
  status: { state: 'off' } as Status,
};
/** What the ids of its captions begin with. */
const SOUND = 'sound-';
const isListening = () => micOn || sound.status.state !== 'off';
/** As whom this page has written a caption. */
const writerOf = (id: string) => (id.startsWith(SOUND) ? { client: sound.client, person: sound.person } : { client, person: me });
const isOurs = (speaker: string) => speaker === me?.id || speaker === sound.person?.id;
/** What the speech model was given for the last captions of this person, and what it was not sure of. Nobody else gets that. */
const recordings = new Map<string, { sound: Blob; doubts: readonly Span[] }>();
/** What it plays would be captioned as well. */
const player = new Player((playing) => {
  captioner.paused = playing;
  sound.captioner.paused = playing && sound.from === 'computer';
});
/** Tell apart the people at this microphone. On a phone, there is usually only one. */
let speakers: Speakers | undefined;
let voiceModel: VoiceModel | undefined;
/** The speech model needs one processor for itself, and so do the page and the translator. */
const canTellVoices = () => !device.phone && navigator.hardwareConcurrency >= 4;
/** Who of them has said each caption. */
const voices = new Map<string, number | undefined>();

/** What someone chose, for this tab and as a suggestion for the next one. Two windows can be two people. */
const recall = (key: string) => sessionStorage.getItem(key) ?? localStorage.getItem(key);
function remember(key: string, value: string): void {
  sessionStorage.setItem(key, value);
  localStorage.setItem(key, value);
}

const names = (languages: readonly Language[]) => languages.map(languageName).join(' or ');
const wish = () => ({ model: modelSelect.value, gpu: gpuBox.checked }) as Wish;
/** Phones have too little memory. */
const offersBetter = () => PLAMO.knows(pair) && !device.phone && device.gpuForCohere && gpuBox.checked;
const wantsBetter = () => offersBetter() && betterBox.checked;

// ---- Start page ----

const suggested = readPair(localStorage.getItem('pair')) ?? pair;
const byName = [...LANGUAGES].sort((a, b) => languageName(a).localeCompare(languageName(b)));
for (const [i, select] of pairSelects.entries()) {
  select.append(...byName.map((code) => new Option(languageName(code), code)));
  select.value = suggested[i]!;
  select.onchange = () => {
    const same = pairSelects[0].value === pairSelects[1].value;
    pairSelects[1].setCustomValidity(same ? 'Choose two different languages.' : '');
  };
}

const UNKNOWN_ROOM = 'There is no room with this code. Check it, or ask for the invite link.';

/** The room that this person has just created. */
let created = '';

/** The names and terms for the next room. They become more with every room that somebody creates here. */
const ownTerms = {
  get: () => termsIn(localStorage.getItem('terms') ?? ''),
  set: (terms: string[]) => localStorage.setItem('terms', terms.join('\n')),
};
/** The ids of the last rooms that were created here. Nobody can find the code of a room from its id. */
const ownRooms = () => localStorage.getItem('own-rooms')?.split(' ') ?? [];

/** What was in each of the two fields the last time. Meanwhile, the list can have changed elsewhere. */
const inField = new Map<HTMLTextAreaElement, string[]>();
function fill(input: HTMLTextAreaElement, terms: string[]): void {
  input.value = terms.join('\n');
  inField.set(input, terms);
  count(input, terms);
}
/** Makes the changes in a list that somebody has made in a field. */
function withChanges(input: HTMLTextAreaElement, list: string[]): string[] {
  const now = termsIn(input.value);
  const terms = merge(inField.get(input)!, now, list);
  inField.set(input, now);
  count(input, terms);
  return terms;
}
function count(input: HTMLTextAreaElement, { length }: string[]): void {
  input.closest('details')!.querySelector('.count')!.textContent = length ? ` (${length})` : '';
}
ownTermsInput.oninput = () => ownTerms.set(withChanges(ownTermsInput, ownTerms.get()));

$<HTMLFormElement>('create').onsubmit = async (event) => {
  event.preventDefault();
  const languages = pairSelects.map((select) => select.value);
  if (!isPair(languages)) return; // the browser has already said why
  localStorage.setItem('pair', languages.join('+'));
  const opened = await waitFor(event.target as HTMLFormElement, createRoom(languages, ownTerms.get()));
  if (!opened) return;
  created = opened.code;
  const { id } = await roomKeys(created);
  localStorage.setItem('own-rooms', [...ownRooms(), id].slice(-50).join(' '));
  goTo(opened);
};

$<HTMLFormElement>('find').onsubmit = async (event) => {
  event.preventDefault();
  const form = event.target as HTMLFormElement;
  const text = codeInput.value;
  const code = text.includes('#') ? codeIn(text) : tidyCode(text);
  const problem = problemWith(code);
  if (problem) return complain(form, problem);
  const found = await waitFor(form, findRoom(code), UNKNOWN_ROOM);
  if (found) goTo(found);
};

function goTo({ code, languages }: { code: string; languages: Pair }): void {
  rememberLanguages(code, languages);
  location.hash = code;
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
const deviceKnown = thisDevice().then((found) => {
  device = found;
  isDeviceKnown = true;
  describeModel();
});
modelSelect.value = recall('model')?.replace(/^nano.+/, 'cohere') ?? 'auto'; // there used to be one for each processor
if (!modelSelect.value) modelSelect.value = 'auto'; // it was one that no longer exists
gpuBox.checked = recall('gpu') !== 'off';
modelSelect.onchange = gpuBox.onchange = () => {
  remember('model', modelSelect.value);
  remember('gpu', gpuBox.checked ? 'on' : 'off');
  const { model } = wish();
  if (model !== 'auto') forgetSpeeds(model); // picked on purpose, so try again
  freeTranslators(); // without the GPU, it is another one
  describeModel();
};
// There used to be another one behind this switch, with another licence. Nobody needs its files any more.
if (localStorage.getItem('better-translation')) {
  localStorage.removeItem('better-translation');
  void caches.delete('better-translation');
}
betterBox.checked = recall('plamo') === 'on';
betterBox.onchange = () => {
  remember('plamo', betterBox.checked ? 'on' : 'off');
  plamo.problem = undefined; // try again
  freeTranslators();
  describeModel();
};
/** They are loaded again when somebody needs them, and then those that are wanted by now. */
function freeTranslators(): void {
  closeTranslators();
  translator.startOver();
}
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
      say(button, 'Copied');
    } catch {
      prompt('Copy this link:', location.href);
    }
  };
}
invite.addEventListener('beforetoggle', (event) => {
  // Readers need a white edge as wide as four of its squares.
  if (event.newState === 'open') $('qr').innerHTML = renderSVG(location.href, { ecc: 'M', border: 4 });
});

/** What has just happened, for a moment, on the button that did it. */
function say(button: HTMLElement, text: string, milliseconds = 2000): void {
  button.dataset.usual ??= button.textContent!;
  button.textContent = text;
  setTimeout(() => (button.textContent = button.dataset.usual!), milliseconds);
}

/** People who know that there is a better model should not have to wonder why they do not get it. */
function whyNotBest(plan: Plan): string {
  const { model } = wish();
  if (model === plan.model) return ' You picked this model yourself.';
  if (model === 'auto' && device.phone) return '';
  const { name, languages } = planOf('nanoCpu', pair);
  const unknown = pair.filter((language) => languages && !languages.includes(language));
  if (unknown.length) return ` ${name} does not know ${names(unknown)}.`;
  const [crashed] = device.crashed;
  if (crashed) return ` This page crashed while using ${onDevice(planOf(crashed, pair))}.`;
  return PLANS.slice(0, PLANS.indexOf(plan.id))
    .map((better) => device.tooSlow[better] && ` ${describeSlowness(planOf(better, pair), device.tooSlow[better])}`)
    .join('');
}

/** Easily forgotten, because the browser remembers it. */
function whyNoGpu(plan: Plan): string {
  const [better] = plansFor(pair, { ...wish(), gpu: true }, device);
  return !wish().gpu && better!.usesGpu && !plan.usesGpu ? ' You have turned the GPU off.' : '';
}

function describeModel(): void {
  for (const [i, model] of MODELS.entries()) {
    const { name, languages = LANGUAGES, megabytes } = planOf(model === 'cohere' ? 'nanoCpu' : 'tiny', pair);
    modelSelect.options[i + 1]!.text = `${name} (${languages.length} languages), ${megabytes} MB`; // after "Automatic"
  }
  const best = (device: Device) => plansFor(pair, wish(), device)[0]!;
  const plan = best(device);
  let hint = `If you speak: ${onDevice(plan)}. Downloads ${plan.megabytes}\u00a0MB the first time.`;
  if (wantsBetter()) hint += ` The better translator is ${PLAMO.megabytes}\u00a0MB more.`;
  else if (!hasBuiltIn()) hint += ` The translator is about ${2 * translatorSize(pair)}\u00a0MB more.`;
  $('better-choice').hidden = !offersBetter();
  // TinyASR writes the same without one, only a little later.
  const withGpu = best({ ...device, gpu: true, gpuForCohere: true });
  if (device.noGpu && plan !== withGpu && !withGpu.packs) hint += ` ${device.noGpu}`;
  if (plan.model !== wish().model) hint += whyNotBest(plan);
  hint += whyNoGpu(plan);
  $('model-hint').textContent = hint;
}

// ---- Which page ----

/** The code in an invite link, which ends in "#k7mq-x2fp-9rtd". In Japanese, the next word can follow without a space. */
const codeIn = (link: string) => tidyCode(/#([a-z0-9-]*)[^#]*$/i.exec(link)?.[1] ?? '');

/** Links do not contain the languages, so this tab remembers them. A reload then need not ask the server. */
const languagesOf = (code: string) => readPair(sessionStorage.getItem(`languages:${code}`));
const rememberLanguages = (code: string, languages: Pair) => sessionStorage.setItem(`languages:${code}`, languages.join('+'));

function readPair(text: string | null): Pair | undefined {
  const languages = text?.split('+');
  return isPair(languages) ? languages : undefined;
}

/** Asks the server about the room in the address. */
async function lookUp(code: string): Promise<void> {
  let problem = '';
  try {
    const found = await findRoom(code);
    if (found) rememberLanguages(code, found.languages);
    else problem = UNKNOWN_ROOM;
  } catch (error) {
    problem = (error as Error).message;
  }
  if (codeIn(location.hash) !== code || room === code) return; // they have gone somewhere else, or it was asked twice
  if (!problem) return changePage();
  history.replaceState(null, '', location.pathname);
  changePage();
  codeInput.value = code;
  complain($<HTMLFormElement>('find'), problem);
}

/**
 * The address says which room it is, and the browser's history whether somebody has entered it. So "Back" leaves a
 * room, and a reload does not.
 */
function route(notice = ''): void {
  const code = codeIn(location.hash);
  const isWrong = !!location.hash && !!problemWith(code);
  const languages = isWrong ? undefined : languagesOf(code);
  const inside = history.state?.inside === true;
  if (client && inside && code === room) return;
  const left = client && room;
  if (client) closeRoom();
  invite.hidePopover();
  if (isWrong) history.replaceState(null, '', location.pathname);
  room = languages ? code : '';
  if (languages) pair = languages;
  if (room) history.replaceState(history.state, '', `#${room}`); // tidy, so that copying it is an invitation
  describeModel();
  offerText();
  if (room && inside) return enterRoom();

  roomView.hidden = true;
  lobby.hidden = false;
  const isOpening = !!code && !isWrong && !room && isSecureContext;
  if (isOpening) void lookUp(code);
  $('opening').hidden = !isOpening;
  startPage.hidden = isOpening || !!room;
  fill(ownTermsInput, ownTerms.get());
  $('promise').hidden = startPage.hidden; // the join page says it in a few words
  joinPage.hidden = !room;
  if (isWrong) notice = 'This invite link is not complete. Ask for it again, or type the room code.';
  if (!isSecureContext) {
    for (const button of lobby.querySelectorAll('button')) button.disabled = true;
    notice = 'Browsers only allow encryption and the microphone on https:// pages, so rooms do not open on this address.';
  }
  $('lobby-notice').textContent = notice;
  $('lobby-notice').hidden = !notice;
  document.title = room ? `Room ${room} – Tabtitles` : START_TITLE;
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
  if (conversation.room !== room) conversation = { room, said: new Conversation() };
  showStatus({ state: 'off' });
  showSound({ state: 'off' });
  terms = [];
  addedByOthers.clear();
  met.clear();
  voiceModel = canTellVoices() ? new VoiceModel() : undefined;
  speakers = voiceModel && new Speakers(voiceModel);
  sound.speakers = voiceModel && new Speakers(voiceModel);
  if (speakers && sound.speakers) speakers.onchange = sound.speakers.onchange = itWas;
  fill(termsInput, terms);
  termsPanel.open = false;
  void keepScreenOn();

  client = new RoomClient(room, nameInput.value, pair, {
    welcome({ you, languages, people, captions }) {
      $('connection').hidden = true;
      showPeople(people, you);
      followRoom(languages);
      for (const pane of [...panes, small]) pane.dropUnfinished(); // sentences cut off by an outage
      for (const caption of captions) show(caption, true);
    },
    people: (people) => showPeople(people, me?.id),
    terms: followTerms,
    caption(caption) {
      announcing = true;
      read(reading);
      // Ours are already shown, unless we said them before the first connection.
      if (!isOurs(caption.speaker) || caption.final) show(caption);
    },
    offline(ended) {
      if (ended) return leave(ended);
      $('connection').hidden = false;
    },
  });
}

/** The languages are a matter of the room, whatever this tab remembers. */
function followRoom(languages: Pair): void {
  if (languages.join() === pair.join()) return;
  pair = languages;
  translator.forget();
  rememberLanguages(room, pair);
  openPanes();
  sound.captioner.stop();
  if (micOn) startCaptions();
}

function openPanes(): void {
  panes.forEach((pane, i) => pane.open(pair[i]!));
  small.refresh();
  announcing = false;
  const mine = panes[pair.indexOf(preferredLanguage(pair))]!;
  read(mine);
  mine.focus();
}

function show(caption: Caption, isOld?: boolean): void {
  // Next to the original, which is what the app thinks it heard.
  const recording = isOurs(caption.speaker) ? recordings.get(caption.id) : undefined;
  const recorded = recording && {
    play: () => player.play(recording.sound),
    doubts: recording.doubts,
    correct(doubt?: Span) {
      $('correction-title').textContent = `What did ${caption.id.startsWith(SOUND) ? 'they' : 'you'} say?`;
      correction.open(caption, doubt);
    },
  };
  panes.forEach((pane, i) => pane.show(caption, isOld, pair[i] === caption.lang ? recorded : undefined));
  small.show(caption, isOld);
  conversation.said.add(caption);
  offerText();
}

const small = new SmallWindow($<HTMLButtonElement>('on-top'), {
  captions: () => conversation.said.latest(20),
  languages() {
    const [one, other] = pair;
    const last = pair.find((language) => language === recall('small-window'));
    return (last ?? preferredLanguage(pair)) === one ? pair : [other, one];
  },
  switched: (language) => remember('small-window', language),
});

const correction = new Correction($('correction'), {
  async others({ id, text, lang }, doubt) {
    const recording = recordings.get(id);
    if (!recording) return [];
    return models.reconsider(await samplesOf(recording.sound), pair, { ...doubt, text, language: lang as Language });
  },
  correct({ id, text: before, lang, at }, text) {
    const other = pair.find((language) => language !== lang)!;
    // The app can have taken it for the wrong language.
    const language = isWrittenIn(other, text) && !isWrittenIn(lang as Language, text) ? other : (lang as Language);
    const recording = recordings.get(id);
    if (recording) recording.doubts = unchanged(recording.doubts, before, text, language);
    const caption = { id, text, final: true, lang: language, at };
    publish(caption);
    translator.add(caption, pair);
    expectFromNowOn(namesAdded(before, text, language));
  },
});

// ---- The text of the conversation ----

/** It stays after leaving, because that is when people remember that they wanted to keep it. */
let conversation = { room: '', said: new Conversation() };

function offerText(): void {
  for (const button of saveButtons) button.hidden = conversation.room !== room || conversation.said.isEmpty;
}

for (const button of saveButtons) {
  button.onclick = async () => {
    const file = conversation.said.asFile(pair);
    // A phone asks where it should go. Computers have a folder for that.
    if (device.phone && navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file] }).catch(() => {}); // they have changed their mind
      return;
    }
    const link = document.createElement('a');
    link.href = URL.createObjectURL(file);
    link.download = file.name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
    say(button, 'Saved');
  };
}

// ---- Names and terms ----

/** Those of this room. */
let terms: string[] = [];
/** During this visit. */
const addedByOthers = new Set<string>();
/** Everyone who is or was here during this visit, because people also talk about those who have left. */
const met = new Set<string>();

function editTerms(event: Event): void {
  if (event instanceof InputEvent && event.isComposing) return; // Japanese that is not in its final characters yet
  changeTerms(withChanges(termsInput, terms), true);
}
function changeTerms(list: string[], isTyping: boolean): void {
  const before = terms;
  terms = list;
  client?.terms(terms, isTyping);
  void ifOwnRoom(() => ownTerms.set(merge(before, terms, ownTerms.get())));
}
/** What somebody has had to correct. Nobody wants to do that twice. */
function expectFromNowOn(names: string[]): void {
  const added = names.filter((name) => !terms.includes(name));
  if (!added.length) return;
  changeTerms([...terms, ...added], false);
  fill(termsInput, terms);
  say($('expect-label'), `Added “${added.join('”, “')}”`, 4000);
}
termsInput.addEventListener('input', editTerms);
termsInput.addEventListener('compositionend', editTerms);
termsInput.onblur = () => {
  client?.terms(terms, false);
  fill(termsInput, terms);
};
$('terms-done').onclick = () => closeTerms();
termsPanel.onkeydown = ({ key, isComposing }) => {
  if (key === 'Escape' && !isComposing) closeTerms();
};
function closeTerms(): void {
  termsPanel.open = false;
  termsPanel.querySelector('summary')!.focus();
}

/**
 * Others have changed the list. Whoever has created the room keeps what they add. What they delete only goes if they have
 * added it themselves, such as a word that was not finished, or anyone could empty a list that has grown for months.
 */
function followTerms(list: string[]): void {
  const added = list.filter((term) => !terms.includes(term));
  const deleted = terms.filter((term) => !list.includes(term) && addedByOthers.delete(term));
  terms = list;
  // Not under the hands of somebody who is typing. Then it comes when they leave the field.
  if (document.activeElement === termsInput && document.hasFocus()) count(termsInput, terms);
  else fill(termsInput, terms);
  void ifOwnRoom(() => {
    const own = ownTerms.get();
    for (const term of added) if (!own.includes(term)) addedByOthers.add(term);
    ownTerms.set([...new Set([...own.filter((term) => !deleted.includes(term)), ...added])]);
  });
}

async function ifOwnRoom(keep: () => void): Promise<void> {
  const { id } = await roomKeys(room);
  if (ownRooms().includes(id)) keep();
}

function leave(notice: string): void {
  history.replaceState(null, '');
  changePage(notice);
}

function closeRoom(): void {
  captioner.stop();
  sound.captioner.stop();
  player.stop();
  recordings.clear();
  voiceModel?.close();
  voices.clear();
  correction.close();
  small.close();
  if (wantsBetter()) freeTranslators(); // somebody who only reads the next time does not need it
  else translator.forget();
  client?.leave();
  sound.client?.leave();
  client = sound.client = null;
  me = sound.person = undefined;
  void wakeLock?.release();
}

function showPeople(people: Person[], myId: string | undefined): void {
  me = people.find((person) => person.id === myId) ?? me;
  for (const { name } of people) met.add(name);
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
  prepareTranslator();
  const ended = 'The microphone was disconnected.';
  void captioner.start({ ...captioning(), microphone: recall('microphone') ?? undefined, speakers, ended });
}

/** What is the same for everything that the page listens to. */
function captioning(): Omit<StartOptions, 'ended'> {
  const here = client;
  return {
    pair,
    wish: wish(),
    terms: () => terms.join('\n'),
    names: () => namesOf([...met]),
    onSound(id, samples, doubts) {
      if (here !== client) return;
      recordings.set(id, { sound: asFile(samples), doubts });
      const [oldest] = recordings.keys();
      if (recordings.size > MAX_RECORDED) recordings.delete(oldest!);
    },
    // The last words may only be ready after leaving. They must not turn up in the next room.
    onCaption(caption) {
      if (here !== client) return;
      voices.set(caption.id, caption.voice);
      publish(caption);
      translator.add(caption, pair);
    },
  };
}

let microphoneInUse = '';

/**
 * Also if there is only one, or people wonder which one it is, and where the others are. But phones have no space for
 * that. Browsers tell the names once people have allowed the microphone.
 */
async function listMicrophones(): Promise<void> {
  const devices = (await navigator.mediaDevices?.enumerateDevices().catch(() => [])) ?? [];
  // Chrome lists these a second time, as "Default - Microphone", but on Linux without a name.
  const microphones = devices.filter(({ kind, label, deviceId }) => kind === 'audioinput' && (label || deviceId === 'default'));
  const real = microphones.filter(({ deviceId }) => !['default', 'communications'].includes(deviceId));
  const isChoice = real.length > 1;
  const offered = isChoice ? microphones : real;
  microphoneSelect.replaceChildren(...offered.map(({ label, deviceId }) => new Option(label || 'Default', deviceId)));
  if (isChoice) microphoneSelect.value = microphoneInUse;
  $('microphones').hidden = !isChoice && (device.phone || !real.length);
}
microphoneSelect.onchange = () => {
  microphoneInUse = microphoneSelect.value; // or will be. If it does not work, choosing the old one again is a change.
  remember('microphone', microphoneInUse);
  if (micOn) startCaptions();
};
navigator.mediaDevices?.addEventListener('devicechange', () => void listMicrophones());

function publish(caption: OwnCaption): void {
  const voice = voices.get(caption.id) || undefined; // by now, it can be another one than when the translation began
  const { client, person } = writerOf(caption.id);
  client?.caption({ ...caption, voice });
  // Shown right away, without waiting for the server to send it back.
  if (person) show({ ...caption, voice, speaker: person.id, name: nameOfVoice(person.name, voice), color: person.color });
}

/** With everything that somebody says, the app knows their voice better. So it can still find out who has said something. */
function itWas(id: string, voice: number): void {
  voices.set(id, voice);
  const { person } = writerOf(id);
  const said = person && conversation.said.find(person.id, id);
  if (!said?.final) return;
  const { text, final, lang, translation, at } = said;
  publish({ id, text, final, lang, translation, at });
}

/** So many captions before help to understand one. */
const MOST_BEFORE = 8;

/** What was said before, by everyone here, in both languages. And names and terms stay as they are on the list. */
function contextOf({ id, lang, text }: OwnCaption): Context {
  const said = conversation.said.before(writerOf(id).person?.id ?? '', id, MOST_BEFORE);
  const before = said.flatMap((caption) => {
    const { text, translation } = caption;
    if (!translation) return [];
    return [caption.lang === lang ? { from: text, to: translation } : { from: translation, to: text }];
  });
  return { before, terms: terms.filter((term) => standsIn(text, term)).map((term) => ({ from: term, to: term })) };
}

function prepareTranslator(): void {
  // Phones have little memory and often a weak connection, so there it is one large download after the other.
  if (device.phone && !micButton.classList.contains('on')) return;
  // Right after the page has opened, it does not know yet whether there is a GPU for the better one.
  if (betterBox.checked && !isDeviceKnown) return void deviceKnown.then(prepareTranslator);
  // Chrome wants a click for each direction, and there was only one. So begin with the more likely one.
  const [one, other] = pair;
  translator.prepare(preferredLanguage(pair) === other ? [other, one] : pair);
  showTranslationStatus();
}

addEventListener('online', () => isListening() && prepareTranslator()); // in case it could not be loaded before

function showTranslationStatus(): void {
  const text = isListening() ? translator.message(pair, wantsBetter() && !plamo.problem ? PLAMO.megabytes : undefined) : '';
  write('translation-status', text);
}

/** Only if it is something else, or a screen reader would read it out again. */
function write(id: string, text: string, isProblem = false): void {
  const line = $(id);
  if (line.textContent !== text) line.textContent = text;
  line.classList.toggle('problem', isProblem);
}

const micStateOf = (status: Status): MicState =>
  status.state === 'off' ? 'off'
  : status.state === 'starting' ? 'loading'
  : status.speaking ? 'speaking'
  : 'listening';

const BEHIND = 'This device is falling behind. Captions will be late.';

/** Of the microphone. */
function showStatus(status: Status): void {
  const wasOn = micStatus.state === 'on';
  micStatus = status;
  micOn = status.state !== 'off';
  micButton.textContent = micOn ? 'Turn microphone off' : 'Turn microphone on';
  micButton.classList.toggle('on', status.state === 'on');
  client?.mic(micStateOf(status));
  switch (status.state) {
    case 'off':
      write('status-text', status.problem ?? 'Your microphone is off.', !!status.problem);
      if (status.problem) void listMicrophones(); // another one may work
      break;
    case 'starting':
      write('status-text', status.step === 'microphone' ? 'Allow the microphone to start.' : 'Getting the speech model ready…');
      break;
    case 'on':
      write(
        'status-text',
        status.paused ? 'Playing what the app heard. It does not listen meanwhile.'
        : status.silent ? 'Listening, but there is no sound at all. Is your microphone muted?'
        : status.behind ? BEHIND
        : status.unclear ? `Listening, but recognising no words. Are you speaking ${names(pair)}?`
        : status.telephone ? 'Listening, but this microphone sounds like a telephone. Another one gives better captions.'
        : 'Listening. Just talk.',
      );
      microphoneInUse = status.microphone;
      if (!wasOn) void listMicrophones();
      if (!wasOn && device.phone) prepareTranslator();
      break;
  }
  showModel();
}

/** The speech model, which is the same for the microphone and for a tab, and the translator. */
function showModel(): void {
  const both = [micStatus, sound.status];
  const status = both.find((each) => each.state === 'starting' && each.plan) ?? both.find(({ state }) => state === 'on');
  let detail = '';
  download.hidden = true;
  if (status?.state === 'starting') {
    const { plan, loaded = 0, total = 0 } = status;
    if (status.trouble) detail = 'The connection broke off. Trying again…';
    else if (plan && loaded < total) {
      detail = `Loading ${plan.name}: ${megabytes(loaded)} of ${megabytes(total)} MB${howFast(plan, loaded)}`;
      download.value = loaded / total;
      download.hidden = false;
    } else if (plan && total) detail = `Starting ${plan.name}…`;
    modelInUse = plan?.id;
  } else if (status?.state === 'on') {
    const { plan, milliseconds, problem } = status;
    detail = `${onDevice(plan)}, ${(milliseconds / 1000).toFixed(1)} s per phrase.`;
    detail += problem ? ` ${problem}` : whyNotBest(plan) + whyNoGpu(plan);
    if (wantsBetter() && plamo.problem) detail += ` ${PLAMO.name} does not work here: ${plamo.problem}`;
    else if (wantsBetter() && plamo.pace) detail += ` ${PLAMO.name} translates, ${(plamo.pace / 1000).toFixed(1)} s per sentence.`;
    modelInUse = plan.id;
  } else modelInUse = undefined;
  write('status-detail', detail);
  showTranslationStatus();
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
  else if (nameInput.value.trim()) startCaptions();
  else leave('Enter your name to speak.'); // reading along does not need one
};
$('leave').onclick = () => history.back(); // to the join page, which is always the step before a room

// ---- The sound of another tab or an app ----

soundButton.hidden = !canShareSound();
soundButton.onclick = () => {
  if (sound.status.state === 'off') void listenToComputer();
  else sound.captioner.stop();
};

async function listenToComputer(): Promise<void> {
  const here = client;
  write('sound-status', 'Choose a tab or an app. The switch for its audio has to be on.');
  try {
    const chosen = await chooseSound();
    if (chosen && here && here === client) return startSound(chosen);
    chosen?.stream.getTracks().forEach((track) => track.stop()); // they have left the room in the meantime
    showSound({ state: 'off' });
  } catch (error) {
    showSound({ state: 'off', problem: (error as Error).message });
  }
}

function startSound({ stream, from }: ComputerSound): void {
  sound.from = from;
  const stop = (problem: string) => {
    sound.captioner.stop();
    showSound({ state: 'off', problem });
  };
  sound.client?.leave(); // it can have another name now
  sound.client = new RoomClient(
    room,
    nameOfSound(nameInput.value, from),
    pair,
    {
      welcome: ({ you, people }) => (sound.person = people.find(({ id }) => id === you)),
      offline: (ended) => ended && stop(ended),
      // The other client gets these as well.
      people() {},
      caption() {},
      terms() {},
    },
    'sound',
  );
  prepareTranslator();
  const ended = `The ${from} is not shared any more.`;
  void sound.captioner.start({ ...captioning(), stream, prefix: SOUND, speakers: sound.speakers, ended });
}

function showSound(status: Status): void {
  sound.status = status;
  const { from } = sound;
  soundButton.textContent = status.state === 'off' ? 'Listen to a tab or app' : `Stop listening to the ${from}`;
  soundButton.classList.toggle('on', status.state === 'on');
  sound.client?.mic(micStateOf(status));
  write(
    'sound-status',
    status.state === 'off' ? (status.problem ?? '')
    : status.state === 'starting' ? `Getting ready to listen to the ${from}…`
    : status.silent ? `Listening to the ${from}, which is silent at the moment.`
    : status.behind ? BEHIND
    : status.unclear ? `Listening to the ${from}, but recognising no words. Is it in ${names(pair)}?`
    : `Listening to the ${from}.`,
    status.state === 'off' && !!status.problem,
  );
  showModel();
}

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
const crashed = PLANS.find((id) => id === before);
if (crashed) localStorage.removeItem('model'); // or it might crash again in every new tab
if (!isReload && !crashed) history.replaceState(null, '');
route(); // at the end, when everything that it uses is there
if (crashed && client) {
  const model = onDevice(planOf(crashed, pair));
  showStatus({ state: 'off', problem: `This page crashed while using ${model}. Your microphone is off.` });
}
