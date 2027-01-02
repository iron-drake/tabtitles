// What another tab, an app or the whole computer plays, such as a video call. Chrome and Edge can share that with a page on
// computers, as if it were for a presentation. Firefox and Safari only share the picture.

import type { Origin } from '../shared/protocol.ts';

export interface ComputerSound {
  stream: MediaStream;
  from: Origin;
}

// These are not among TypeScript's types.
declare class CaptureController {
  setFocusBehavior(behavior: 'no-focus-change'): void;
}
type Options = DisplayMediaStreamOptions & Record<string, unknown>;

const ORIGINS: Record<string, Origin> = { browser: 'tab', window: 'app', monitor: 'computer' };

/** Only browsers that share the sound know what this means: whether to go on playing it. */
export const canShareSound = (): boolean =>
  'suppressLocalAudioPlayback' in (navigator.mediaDevices?.getSupportedConstraints() ?? {}) && 'getDisplayMedia' in navigator.mediaDevices;

/**
 * People choose what to share in a dialog of the browser. Call from a click. Undefined if they have changed their mind.
 * Rejects with a message for them.
 */
export async function chooseSound(): Promise<ComputerSound | undefined> {
  const controller = new CaptureController();
  controller.setFocusBehavior('no-focus-change'); // the captions are here
  const options: Options = {
    controller,
    // There is no sound without a picture. It is not used.
    video: { displaySurface: 'browser' },
    // As it is, which is best for the speech model, and people still want to hear it themselves.
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false } as object,
    audioSelection: 'preferred', // turns on the switch for the sound
    windowAudio: 'window',
    systemAudio: 'include',
    selfBrowserSurface: 'exclude',
    surfaceSwitching: 'include',
  };
  const stream = await navigator.mediaDevices.getDisplayMedia(options).catch(explain);
  if (!stream) return undefined;
  const from = ORIGINS[stream.getVideoTracks()[0]?.getSettings().displaySurface ?? ''] ?? 'computer';
  for (const picture of stream.getVideoTracks()) picture.stop();
  if (stream.getAudioTracks().length) return { stream, from };
  throw new Error('That came without sound. Try again, and turn on the switch for its audio. If there is none, choose a tab.');
}

function explain(error: DOMException): undefined {
  if (error.name !== 'NotAllowedError') throw new Error(`That cannot be shared: ${error.message}`);
  // macOS asks people whether the browser may do that, and then the browser has to be restarted.
  if (error.message.includes('system')) {
    throw new Error('Your system does not let this browser record other apps. Allow it in the system settings, or choose a tab.');
  }
}
