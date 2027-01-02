// What people get when they share a tab or an app, with a pretended browser.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LIMITS, isSound, nameOfSound, nameOfVoice } from '../shared/protocol.ts';
import { canShareSound, chooseSound } from '../src/computer-sound.ts';
import { namesOf } from '../src/term-list.ts';

interface Track {
  kind: string;
  isLive: boolean;
  stop(): void;
  getSettings(): { displaySurface?: string };
}

/** What people have chosen. */
let answer: () => Track[];
let asked: Record<string, unknown>;
const constraints: Record<string, boolean> = { suppressLocalAudioPlayback: true };
Object.defineProperty(globalThis, 'navigator', {
  value: {
    mediaDevices: {
      getSupportedConstraints: () => constraints,
      async getDisplayMedia(options: Record<string, unknown>) {
        asked = options;
        const tracks = answer();
        const of = (kind: string) => () => tracks.filter((track) => track.kind === kind);
        return { getVideoTracks: of('video'), getAudioTracks: of('audio') };
      },
    },
  },
});
Object.assign(globalThis, { CaptureController: class { setFocusBehavior() {} } });

function track(kind: string, displaySurface?: string): Track {
  const track = { kind, isLive: true, stop: () => void (track.isLive = false), getSettings: () => ({ displaySurface }) };
  return track;
}

test('the sound of a tab, an app or the whole computer, without the picture', async () => {
  for (const [surface, from] of [['browser', 'tab'], ['window', 'app'], ['monitor', 'computer'], [undefined, 'computer']] as const) {
    const [picture, sound] = [track('video', surface), track('audio')];
    answer = () => [picture, sound];
    const chosen = await chooseSound();
    assert.equal(chosen?.from, from);
    assert.deepEqual([picture.isLive, sound.isLive], [false, true]);
  }
  assert.ok(asked.video, 'browsers refuse without it');
  assert.equal(asked.selfBrowserSurface, 'exclude');
});

test('without sound, they are told what to do', async () => {
  const picture = track('video', 'window');
  answer = () => [picture];
  await assert.rejects(chooseSound(), /without sound.*choose a tab/);
  assert.equal(picture.isLive, false);
});

test('those who change their mind are left alone, and others are told what is wrong', async () => {
  const refuse = (name: string, message: string) => {
    answer = () => {
      throw Object.assign(new Error(message), { name });
    };
  };
  refuse('NotAllowedError', 'Permission denied by user');
  assert.equal(await chooseSound(), undefined);
  refuse('NotAllowedError', 'Permission denied by system');
  await assert.rejects(chooseSound(), /system settings/);
  refuse('NotReadableError', 'Could not start audio source');
  await assert.rejects(chooseSound(), /cannot be shared: Could not start audio source/);
});

test('it is only offered where browsers share the sound', () => {
  assert.ok(canShareSound());
  delete constraints.suppressLocalAudioPlayback; // Firefox and Safari
  assert.ok(!canShareSound());
});

test('it has a name in the room, which nobody is expected to say', () => {
  assert.equal(nameOfSound('Ben', 'tab'), "Ben's tab");
  assert.equal(nameOfSound('', 'app'), "Guest's app");
  const long = nameOfVoice(nameOfSound('Bartholomew Featherstonehaugh', 'computer'), 11);
  assert.ok(long.endsWith("'s computer 12") && long.length <= LIMITS.name, long);
  assert.ok(isSound("Ben's tab") && !isSound('Ben') && !isSound('Ben 2'));
  assert.deepEqual(namesOf(['Ben', "Ben's tab", "Maria's computer"]), ['Ben']);
});
