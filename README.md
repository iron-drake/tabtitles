# Tabtitles

Live subtitles in two languages, made in your browser tab. Open a link, talk, and everyone in the room reads along, for
example in English and Japanese. Names and colours tell the speakers apart.

**The server cannot listen in or read the conversation.** Speech is turned into text and translated by models that run in
each speaker's own browser, so no audio leaves the device. The text is then encrypted for the people in the room, and the
server passes it on without having the key. ([What exactly that means](#what-the-server-knows).) There is also no service
to pay for.

## Try it

It runs at <https://tabtitles.com>. To run it yourself, you need Node 22.18 or newer.

```sh
git clone https://github.com/iron-drake/tabtitles.git
cd tabtitles
npm install --ignore-scripts
npm run dev
```

Open <http://localhost:5173>, create a room, join it and allow the microphone. The first time, the browser downloads a
speech model (36 to 264 MB) from Hugging Face, and on computers one for voices (19 MB). After that, they are cached. Open
the invite link in a second window to see what others see. (Without `--ignore-scripts`, older versions of npm load large
files that Tabtitles does not need.)

### With Docker, and without Node

```sh
docker compose up --build --detach
```

Then open <http://localhost:8080>, or another port if you put for example `PORT=9000` in front of the command. This
starts the app and a cache (Valkey), which keeps the rooms when the app restarts. Both start again after a crash or a
reboot, until you stop them with `docker compose down`. Only this computer can open the page.

## Two languages

Whoever creates a room chooses its two languages. Everyone in it sees both side by side, or one above the other where
the window is taller than wide, and can speak either of them at any time. Nobody has to tell the app which one it is. A
room keeps its languages. If you want others, create a new one.

- **The speaker's browser translates.** It sends its captions in both languages, so people who only read need no model
  and no particular browser. The server still just passes encrypted text on.
- **The translation is live too.** Words that come later can change the whole sentence, so it is translated anew each
  time the caption grows.
- **Which translator:** Chrome and Edge on computers have one built in, which is free and works on the device. The first
  time, it needs a click or key press for each direction, so the page asks for another one. Other browsers load the
  models that Firefox uses for web pages (50 MB for English to Japanese, 55 MB back) from Hugging Face. On 600 sentences
  from Japanese and English business dialogues, the one in Chrome was slightly closer to the human translations. Edge has
  another one than Chrome. On computers with a GPU, you can turn on a [better one](#better-translation).
- **Short replies** between English and Japanese have their own translations. Translators learn from web pages, where
  nobody talks like people in a meeting: Firefox's makes 見える (I can see it) of "I see.", nothing at all of "Yep.", and
  "I'm stinging." of かしこまりました。 So `src/translate/phrases.ts` lists about 1,000 such replies, and the translator only
  gets the rest. In business conversations that the list was not made with, it changes one sentence in eight. Those are
  closer to the human translations than before: with Firefox's translator, chrF 34 instead of 23 into Japanese, and 42
  instead of 39 into English. With Chrome's, it is 36 instead of 28, and 41 instead of 39.
- **Mr. Brown:** Firefox's engine takes the dot for the end of the sentence, and made ミスター。ブラウン of him. So it gets the
  title without the dot.
- **Without a translation,** for example because the translator could not be loaded, the other half shows the original
  after a few seconds, in grey and marked "Not translated".
- **How it knows the language:** Cohere's model finds out by itself. If the two languages are written differently, such
  as English and Japanese, the letters of its text show which one it is. In a test with 224 English and 120 Japanese
  recordings, that was never wrong, and with 120 of English with a Russian or Japanese accent only once. If they have
  the same letters, such as English and German, the model names the language before it writes the text. That was never
  wrong with 116 sentences in 9 languages, whichever of the other 8 it could have been. After only two seconds of a
  sentence, it was wrong in 0.3 % of the cases if the speaker had used the same language before, and in 3 % right after
  a change. Either way, it makes just as few mistakes in the text as when it is told the language. TinyASR has a
  detector that listens first. In a room with English and Japanese, it was wrong for 10 of 765 recordings when the
  speaker had used the same language before, and for 7 % of them right after a change. If the language is not clear yet,
  the first words appear a little later, after three seconds at the latest.

## During a video call

There are two ways. If the others open your invite link, each browser writes down what its own person says, so the names
are right and everyone can read along. Or Tabtitles [listens to the call](#listening-to-a-tab-or-an-app), and the others
need not do anything.

"Small window" puts the captions into a window of their own that stays on top of the call. It shows one language, with a
button for the other one, and the button for the microphone. The larger you make it, the larger are the letters. Chrome
and Edge can do that on computers, and Firefox since version 151. Safari cannot.

- **Muting yourself in the call does not mute Tabtitles.** It listens on its own, and the others can still read what you
  say. So turn off the microphone here as well.
- **Several people can share a laptop.** The app tells their voices apart. The first one has the name that was typed, and
  the others are called "Ben 2", "Ben 3" and so on. See [one microphone for several people](#one-microphone-for-several-people).
- **Wear headphones** if you can. Without them, your microphone hears the others, too, and may caption them a second time
  under your name. Browsers remove most of that, but not always what other apps play.

### Listening to a tab or an app

In Chrome and Edge on computers, the button "Listen to a tab or app" writes captions of what another tab plays, such as a
video call or a film. The browser asks which one. In the room, it is somebody of its own, for example "Ben's tab", and
everyone sees its captions in both languages. If the app hears several voices there, the next ones are "Ben's tab 2",
"Ben's tab 3" and so on.

- **The microphone** can be on at the same time, or off. Both use the same speech model, so this takes no more memory.
- **If the others are in the room as well,** leave it off, or everything that they say is there twice.
- **Calls in an app,** such as Zoom or Teams: choose the window of the app instead of a tab. Whether that comes with its
  sound depends on the system: on Windows, and on Macs with macOS 14.2 or newer and version 150 or newer of the browser,
  it should. (That is what Chromium's source says. Only tabs, and the sound of a whole computer with Linux, have been
  tested so far.) If there is no switch for the audio in the dialog, only tabs have sound.
- **Firefox and Safari** cannot pass on the sound of other tabs, so they do not have the button. Phones do not, either.
- **The sound stays in your browser,** like that of the microphone. The browser only offers it together with a picture,
  which Tabtitles switches off at once.

## If the captions are bad

- **Listen to what the model heard:** press ▶ next to one of your own captions. It plays exactly the sound that the
  model was given. Only this page has it, and only for your last 50 captions in each language.
- **Try another microphone.** At the bottom of the room is the one in use, in a list with all others that your browser
  knows. Many Bluetooth headphones switch to telephone quality as soon as their microphone is on. The page notices that
  and says so.
- **If a word is wrong,** correct it: with the pencil next to one of your own captions, or by tapping a word with dots
  under it. Everyone gets the new text and its translation. See [wrong words](#wrong-words).
- **If names or jargon are wrong,** put them on the list of the room, with the button "Names and terms". That helps
  from the next sentence on. Names that you correct in a caption get there by themselves, and the names of the people in
  the room are expected anyway. See [names and terms](#names-and-terms).
- **Look at the model:** its name is next to the microphone button. On a computer with a GPU it should be Cohere's, if
  that knows both languages. If not, the app says why, there or on the page where you join. Phones get TinyASR,
  unless you pick another one.

## Let other people join

Browsers only allow the microphone and encryption on `https://` pages and on `localhost`, so sending people the address
of your computer on the local network is not enough. The quickest way is a temporary tunnel, with
[cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/)
installed:

```sh
npm run build
npm start
cloudflared tunnel --url http://localhost:3000    # in a second terminal; with Docker, the port is 8080
```

It prints an `https://….trycloudflare.com` address that works until you stop it, for anyone who has it. Open it, create
a room, and send the others the invite link, or tell them the address and the code of the room.

For something permanent, the `Dockerfile` runs on any host that keeps a container running and supports WebSockets, such
as Render or Fly.io. Set `PORT` if the host wants something other than 3000. Run exactly **one** instance (on Fly.io:
`fly launch --ha=false --auto-stop=off`), because people on different ones would not see each other. It takes up to 30
people in a room, 500 connections and 1000 rooms, and after 60 new rooms at once only 10 more a minute. (Without
Redis, rooms that come back after a restart do not count, because they all come at once.) These numbers are at the top
of `server/rooms.ts` and in `server/index.ts`.

The page tells search engines and link previews that its address is `https://tabtitles.com`. If yours is another one, tell
the build: `SITE_URL=https://example.org npm run build`, or `docker build --build-arg SITE_URL=https://example.org .`.
Search engines never see rooms, because the part of a link after the `#` is not sent to any server.

### Keep the rooms when the server restarts

By default, rooms are only in the memory of the server. After a restart, whoever still has a room open can go on, but
the captions are gone, and links and codes only work again once one of these people is back. To keep everything, set
`REDIS_URL` to a Redis or anything compatible, such as Valkey. `compose.yaml` already does that. By hand:

```sh
docker run -d -p 127.0.0.1:6379:6379 valkey/valkey valkey-server --save "" --appendonly no
REDIS_URL=redis://localhost:6379 npm start    # in PowerShell: $env:REDIS_URL='redis://localhost:6379'; npm start
```

- It holds the ids of rooms for at least 7 days after their last use, with their lists of names and terms, and the last
  200 captions of a room for at most 10 minutes after the last person has left. Captions, names, languages and lists are
  encrypted there too. With the options above it does not write anything to its disk.
- If it does not answer, live captions go on without it.
- It is a copy for restarts. It does not connect several servers.

## How it works

```
speaker's browser                                                     server         everyone in the room
microphone → voice detector → speech model → text ── encrypted ──→ relay by room ──→ captions
             (WebAssembly)    (WebGPU and/or WebAssembly)
```

1. An audio worklet cuts the microphone signal into 32 ms frames. What [a tab](#listening-to-a-tab-or-an-app) plays takes
   the same way next to it, with a worklet of its own, and the same models.
2. Silero VAD decides which frames are speech. Only speech is transcribed, because speech models invent text when they
   are given silence.
3. While someone talks, the model transcribes what they have said so far, up to twice a second. A pause does not end a
   sentence, because people think while they speak. The models put a full stop at the end of almost everything they
   hear, so the app waits for the next words: the model then hears what came before and after the pause together, and
   if there is a full stop between them, a new caption begins (`src/speech/sentences.ts`). After 3 s of quiet, or 20 s
   without the end of a sentence (12 s on a slow device), a caption is finished in any case.
4. The speaker's browser also translates the text into the other language of the room.
5. The text is encrypted and goes to a small Node server, which passes it to the room and keeps the last 200 captions for people who
   join late. It deletes them ten minutes after the last person has left.

### What the server knows

The browser of whoever creates a room makes up its code, such as `k7mq-x2fp-9rtd`. Invite links have it after the `#`,
which browsers do not send to servers. From the code, each browser calculates two things: an id, which tells the server
which room it is, and a key, which stays in the browser. (PBKDF2 with 600 000 rounds, then HKDF. The code cannot be
calculated back from the id, and trying all codes is out of reach.) Captions, translations, names, the two languages and
the list of terms are encrypted with that key (AES-GCM), also in the server's memory and in Redis.

The server still sees the IP addresses, how many people are in a room, whose microphone is on, when captions are sent or
the list is changed, and roughly how long they are.

There is one limit, which all encrypted web apps share: the page itself comes from the server too. Somebody who controls
the server could change the page so that it gives the key away. So this protects against anybody who reads the traffic,
the memory or the cache of the server, and against a provider who only looks, but not against one who tampers with the
page. If that matters to you, run your own server. And if a code becomes known later, whoever recorded the encrypted
traffic can read it.

### Which model runs where

| | Cohere's model knows both languages | Other pairs |
|---|---|---|
| Computer | Cohere Transcribe 2 Nano (264 MB), on the GPU if possible, or TinyASR if that is too slow | TinyASR |
| Phone | TinyASR | TinyASR |

TinyASR also uses the GPU if there is one that calculates correctly, and otherwise the CPU.

Cohere's model knows English, Arabic, Chinese, Dutch, French, German, Greek, Italian, Japanese, Korean, Polish,
Portuguese, Spanish and Vietnamese. It has two parts. The encoder analyses the sound, which is one large matrix job. The
decoder then writes the text in many small steps, and has to wait for the GPU after each of them. Both run on the GPU
through WebGPU, if there is one. If the decoder needs more than 50 ms per step there, the app compares it with the CPU
once, and from then on uses the faster one. Without a GPU, everything runs on the CPU as WebAssembly.

It can write down everything, or a "clean" version, which the app asks for: without "uh", "you know" and "I mean", words
said twice and broken-off ones. "I mean, I think so. I think, uh, it would be good" becomes "I think so. I think it
would be good". It gets as many of the other words right as before. Repetitions that are meant stay, such as "very,
very", and so do digits that somebody reads out one by one. If nothing is left, the app asks for everything after all,
because "I guess." can be a whole answer. TinyASR has never written "uh", and hardly any repetitions.

The browser downloads [a version of this model](https://huggingface.co/XiaoYunKSJ/cohere-transcribe-2.0-nano-ONNX-263MB)
that a private person has made smaller. On 192 recordings in 14 languages, it wrote the same words as the
[usual one](https://huggingface.co/onnx-community/cohere-transcribe-2.0-nano-ONNX) for 178 of them. It was better for 7
of the others, and worse for 2. If it is not there any more, the app takes the usual one (543 MB) instead. Either way,
the browser keeps the model in pieces of 8 MB. In Safari's engine, loading it that way takes at most 1.6 times its size
in memory, instead of 3.5 to 4 times. And if the page is closed or crashes during the download, it goes on from there the
next time.

[TinyASR](https://github.com/dkaraush/tinyasr) by Telegram consists of small models for a few languages each, and a
detector that hears which language it is. The browser loads what the room needs: 76 MB for English and Japanese, 37 MB
for English and Russian. Its encoder, which does two thirds of the work, runs on the GPU. That code was written for this
app and has [its own repository](https://github.com/iron-drake/tinyasr-webgpu-encoder) with measurements. The rest of it
always runs on the CPU, and without a GPU all of it does. Even then, a phrase of 3 seconds takes only half a second on a
small computer (Intel N300). On an iPhone 15 Pro Max, 12 seconds of Japanese take 0.3 s with its GPU and 0.6 s without.
While somebody is still talking, TinyASR writes with half the effort, because that text will soon be replaced.

Some GPU drivers calculate wrongly without an error. So before a model is used, its encoder listens to a test clip, and
the result has to be the same as on the CPU, up to rounding.

Share of wrong words in a small test with the usual version, so take it as a rough guide (for Japanese: wrong
characters):

| | English, meetings | English, read aloud | Spanish | French | German | Russian | Japanese, television | Japanese, read aloud |
|---|---|---|---|---|---|---|---|---|
| Cohere Transcribe 2 Nano | 10 % | 5 % | 2 % | 3 % | 1 % | – | 17 % | 3 % |
| TinyASR | 17 % | 8 % | 4 % | 8 % | 4 % | 7 % | 19 % | 6 % |

The meetings are 224 turns from the [AMI corpus](https://groups.inf.ed.ac.uk/ami/corpus/), many of them very short,
recorded with headsets. Television is 120 recordings from
[ReazonSpeech](https://research.reazon.jp/projects/ReazonSpeech/). The rest are 12 sentences per language, 24 in
Russian, from [FLEURS](https://huggingface.co/datasets/google/fleurs). There, TinyASR got between 4 % (Thai) and 18 %
(Danish) wrong in the other languages of this app.

Before Cohere's model is used, it has to transcribe a test clip correctly. If it cannot, crashes, or needs longer than
two seconds, the same one on the CPU or TinyASR takes over, and the page says why. Everyone can also pick a model by
hand and turn the GPU off. The browser remembers both, except for a model that the page crashed with. If the connection
breaks off during a download, it goes on from there.

Phones have little memory, so there the translator is only loaded after the speech model. A page that needs too much is
closed by the phone without a word, and then opened again. It remembers that, and uses TinyASR from then on in
that tab.

### Better translation

The translators of browsers only get one sentence at a time. So they have to guess what it is about: "What's the volume
like?" is about loudness, unless somebody has just said "We will be selling automotive parts to them." On a computer with a
GPU, the join page has a switch under "Models and GPU". With it,
[PLaMo 3 Translate](https://huggingface.co/pfnet/plamo-3-translate-0.8b-GGUF) by Preferred Networks translates what you
say, a small language model that was made for nothing else. It gets the last eight captions of the room as well, with their
translations, and the names and terms of the room that are in the sentence. The switch is off at first, because this one is
a large download and needs a good GPU.

| Translator | Good, into Japanese | Wrong | Good, into English | Wrong | Download | Memory |
|---|---|---|---|---|---|---|
| Firefox's | 46 % | 26 % | 58 % | 24 % | 100 MB | 0.4 GB |
| Chrome's | 56 % | 14 % | 72 % | 17 % | built in | |
| Edge's | 75 % | 6 % | 56 % | 22 % | built in | |
| PLaMo | 86 % | 3 % | 92 % | 8 % | 548 MB | 0.7 GB |

These are sentences from business conversations: the same 36 into each language for Edge's and PLaMo (with the four
sentences before), and 50 to 96 others for the first two. An AI rated them next to a human translation, without knowing
which translator they came from. How much does it help to know what was said before? In 48 sentences where it made a
difference, PLaMo got 13 % wrong without it, 4 % with four sentences, and 2 % with eight.

PLaMo knows 17 of the 27 languages that a room can have: all but Czech, Danish, Finnish, Greek, Norwegian, Portuguese,
Romanian, Swedish, Turkish and Ukrainian. It was only tested with English and Japanese here.

Its makers offer it for llama.cpp, in a file with 4 bits for most numbers. ONNX Runtime, which the app already has for the
speech model, cannot read that. So the app writes the plan of how to compute by itself, and brings the numbers into the
order that it wants while it reads the file (`src/translate/plamo/`). That takes 555 MB on the GPU, and 93 MB for a table of
words in the page. On 26 sentences, 23 of its translations were word for word those of llama.cpp. What was said before stays
in its mind, so it only has to read what is new. The memory is given back when you leave the room.

If PLaMo does not work on your device, or stops working twice within a minute, the usual translator takes over, and the
page says why. [Its licence](https://plamo.preferredai.jp/info/plamo-community-license-en) allows personal use for free. For
work, a company has to register, and if it has a revenue of more than one billion yen a year, it needs a licence of its own.
Whoever turns on the switch has to see to that. The browser loads the model from the page of its makers.

### Wrong words

Cohere's model knows which words it was not sure of. In your own captions, these have dots under them. If you tap one,
the model hears the sentence again, and you can choose from what else it has considered (`src/speech/doubts.ts`). Or you
type the right word. TinyASR does not tell how sure it is, so with that one, there is only the pencil.

In 155 recordings of English business calls, about every 20th word is marked, and in 52 from Japanese television, there
is one mark for every 25 characters. More than 60 % of these words are really wrong, and a third of all wrong ones are
among them. In 106 recordings of meetings, where only 5 % of all words are wrong, it is 30 %. For half of the wrong ones,
one of the offers makes the text right, or at least better. Names are harder, because the model can only offer what it has
thought of.

A name that somebody puts into a caption goes on the list of names and terms, so nobody has to correct it twice. The app
recognises names by their letters: by a capital in the middle of a sentence, more than one of them, or a digit. In
Japanese, it is other letters, or a さん after it. In German, where every noun has a capital, that does not work for
ordinary names.

### One microphone for several people

On computers, a small model ([ReDimNet2](https://github.com/PalabraAI/redimnet2), 19 MB) listens to everything between two
pauses and turns it into 192 numbers, which are similar for all that one person says. With every new piece, the app
sorts all of them again (`src/speech/voices.ts`). A voice only counts as another person after about four seconds in at
least two pieces, because anything can sound strange once. Then the sentences before that get the new name as well. If
somebody else goes on after a pause, a new caption begins.

This is for real recordings of meetings, with one microphone on the table between four people. From these, we took
everything that only one or two of them said. The last four of the twelve meetings were not used to choose the settings,
and the results there were just as good.

| | Recordings | Right number of people | Right name |
|---|---|---|---|
| Alone | 29, in all 52 minutes | 29 | all the time |
| Two people | 26 | 25 | 98 % of the time |
| Alone, and changing between Japanese and English | 12 | 12 | all the time |

That is for single pieces. In the whole app, 90 to 99 % of what two people said in five real conversations of four minutes
had the right name. The rest is mostly in captions with both of them, because one went on without a pause, or only said a
word such as "Yes". A voice from a loudspeaker counts as a person, too. What the app knows about a voice stays in the page,
and is gone when you leave the room.

### Names and terms

Whoever creates a room can list names, products and jargon that people will probably use, one per line:

```
Kubernetes
Tabtitles
CS2
```

The list belongs to the room. Everyone in it can change it at any time with the button "Names and terms", also while
somebody is talking. It then helps from the next sentence on, whoever says it. Several people can edit it at once.

The names of the people in the room count as well, without being on the list. If somebody calls themselves "Alex
Burlakov", that also goes for "Alex" and "Burlakov", and for 齋藤一郎, it goes for 齋藤. Two kinds of names are left out,
because they are easily something else:

- Short ones, with fewer than three letters or kana, or two Chinese characters or Korean syllables. With somebody called
  Ai, every "AI" would become "Ai".
- Those in other letters than the text. In Japanese, ビル is more often a building than somebody called Bill.

In 102 recordings of English business calls in which participants are mentioned, Cohere's model got 93 % of their names
right that way, instead of 62 %, and TinyASR 83 % instead of 47 %. With five made-up participants whom nobody mentions,
Cohere's model never wrote a wrong name in 75 minutes of speech, and TinyASR one every ten minutes.

The list also grows from room to room: the browser of whoever created the room keeps it for the next one, with
everything that others have added. What others delete stays in there, so that nobody can empty it by accident. The
browsers of the others keep nothing.

Both speech models find clearly more of these terms. In recordings that were not used to choose the settings:

| | Cohere, without a list | with it | TinyASR, without a list | with it |
|---|---|---|---|---|
| Names and terms in English business calls | 59 % | 82 % | 42 % | 77 % |
| Japanese news | 74 % | 94 % | 58 % | 92 % |
| English terms of Japanese developers | 35 % | 88 % | 23 % | 77 % |

TinyASR listens for the terms while it writes. Cohere's model cannot be told what to expect, so the app takes a second
look at what it has written (`src/speech/second-look.ts`). If some words sound like a term, or if the model would almost
have written the term by itself, it is asked how likely it finds the sentence with the term. So "Hefty Pay" becomes
"HepsiPay", but only if that fits what was said. If nothing is similar, this costs no time, because the app keeps how
likely the model found everything else while it wrote. In Japanese, both models often write English terms in katakana.
The app turns them back if they sound like a term: ウェブフック becomes "Webhook".

Names that nobody says do little harm with Cohere's model: with 40 of them, a wrong one appeared once in 48 minutes of
calls, and three times in 47 minutes of Japanese news. With TinyASR, that is about every two minutes. A long list has
its price, though: with 400 terms instead of about 20, Cohere's model found 82 % instead of 84 % of the names in some
calls, and wrote one more wrong one every 2.5 minutes. TinyASR finds 68 % in the calls with 200 terms. So a room takes
the newest 300. Ordinary words that sound like a term can also turn into it, such as データ into "Dota".

Because anyone in a room can change the list, and it has an effect in the browsers of the others, only names get into
it: up to 50 characters each, letters and digits of any script, and a few signs, such as those in "C++" or "AT&T". Every
browser checks that, also for a list that it gets from somebody else.

### If your GPU is not used

This is about Cohere's model on computers. TinyASR, which phones get, needs less of the browser: any version with WebGPU
will do, such as Safari 26.

The page where you join says why. For the GPU, the app needs Chrome or Edge 137, Firefox 153 or Safari 27, or newer, and
the browser has to offer WebGPU on your system. As of December 2026:

| | Chrome, Edge | Firefox | Safari |
|---|---|---|---|
| Windows | yes | yes | |
| Mac | yes | with Apple chips | yes |
| Linux | Intel from 11th generation Core on, NVIDIA with Wayland and driver 535 or newer | no | |
| Android | most phones | no | |
| iPhone, iPad | | | yes |

Also check that there is a tick at "Use GPU when available" on the page where you join, under "Speech model and GPU", and
that graphics acceleration is turned on in the browser's settings. For other graphics cards on Linux, close Chrome and
start it with `--enable-unsafe-webgpu --ozone-platform=x11 --use-angle=vulkan
--enable-features=Vulkan,VulkanFromANGLE`. The [WebGPU wiki](https://github.com/gpuweb/gpuweb/wiki/Implementation-Status)
has the current state.

## Good to know

- "Save text" puts everything that was said while you were in the room into a text file on your device, with names, times
  and translations. The browser makes it, so the server does not see it. After leaving, the button is still there until
  you go to another room or close the tab. Everyone in the room can do this.
- "Invite" shows the invite link as a QR code, for people who sit next to you.
- People can talk at the same time, as long as each has their own microphone. Every device captions only its own, and
  the captions grow independently, one below the other. If two people share a microphone and talk over each other,
  most of the words are wrong.
- The code of a room is the only protection. Anyone who has it can join and read the recent captions. There are about
  10^17 of them, so nobody finds a room by guessing. If everyone loses it, nobody can open the room again.
- This makes captions, not calls: people do not hear each other through it. If there are several microphones in one room,
  each of them captions everyone that it hears.
- The time next to a name is when they began to say it, by the clock of their device. If somebody goes on talking, it
  appears again every minute.
- Captions contain mistakes, and translations add their own. Do not rely on them where a wrong word does harm. A cough
  or a laugh sometimes becomes a short caption, such as "Yeah.".

## Where things are

| | |
|---|---|
| `src/main.ts`, `src/transcript.ts`, `src/playback.ts` | The page |
| `src/conversation.ts` | The text that people can save |
| `src/correction.ts` | The dialog for correcting a caption |
| `src/small-window.ts` | The window that stays on top of a video call |
| `src/room-client.ts`, `shared/protocol.ts` | The connection to the server, and its messages |
| `src/room-keys.ts` | Room codes, and the encryption |
| `src/term-list.ts` | Puts the changes of several people to the list of terms together |
| `src/speech/captioner.ts` | Microphone in, captions out |
| `src/speech/plans.ts`, `src/speech/crashes.ts` | Which model runs on which device |
| `src/speech/second-look.ts`, `src/speech/sounds.ts` | Finds the terms that a model has misheard |
| `src/speech/voices.ts`, `src/speech/speakers.ts` | Tells apart the people at one microphone |
| `src/speech/doubts.ts` | Finds the words that a model was not sure of, and what else they could be |
| `src/speech/segmenter.ts`, `decode-queue.ts` | When something is transcribed, and what goes first on a slow device |
| `src/speech/*.worker.ts` | The voice detector and the two speech models |
| `src/translate/` | The translators: the browser's own, Firefox's and PLaMo, with our own translations of short replies |
| `src/steady-fetch.ts`, `src/speech/pieces.ts` | Downloads that go on after an interruption, or after a crash |
| `src/speech/firefox-gpu.ts` | Works around a delay of 100 ms in Firefox up to version 163 |
| `tools/merge-steps.ts` | Makes the files in `src/speech/cohere`, which say how Cohere's model computes, so that browsers run it faster |
| `src/speech/tinyasr/` | TinyASR's encoder on the GPU, and the list of terms. The same files as in [tinyasr-webgpu-encoder](https://github.com/iron-drake/tinyasr-webgpu-encoder) |
| `tools/tinyasr/` | Made TinyASR's engine: its source code, our changes to it, and a script that builds it |
| `server/` | The relay with its rooms, their copy in Redis, and the web server for the built page |

`npm test` runs the tests, `npm run typecheck` checks the types.

## Licence

© 2026 Alex Burlakov. Tabtitles is free software without any warranty, under the
[GNU General Public License](LICENSE), version 3 or later. You may use, change and share it, as long as others get the
source code of your version under the same licence. That includes people who only open its page, because their browsers
get a copy of it. So `npm run build` also packs the source code into an archive, and the start page links to it. If you
add a folder to the project, add it to the list in `vite.config.ts`.

The reason for this licence is TinyASR, which has the same. `tools/tinyasr` contains the source code of the version used
here.

## Credits

Speech models: [Cohere Transcribe 2 Nano](https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano) by Cohere
(Apache 2.0) in a [smaller version](https://huggingface.co/XiaoYunKSJ/cohere-transcribe-2.0-nano-ONNX-263MB) by
XiaoYunKSJ, run by a pre-release of [Transformers.js](https://github.com/huggingface/transformers.js) (Apache 2.0) and
ONNX Runtime Web (MIT), and [TinyASR](https://huggingface.co/TelegramMessenger/TinyASR) by Telegram (GPL 3.0 or later).
Voices: [ReDimNet2](https://github.com/PalabraAI/redimnet2) by Palabra.ai (MIT), in the
[version for ONNX Runtime](https://huggingface.co/lzrhahahahaha/ReDimNet2-ONNX) by lzrhahahahaha.
Translation: the engine and models of [Firefox Translations](https://github.com/mozilla/translations) by Mozilla
(MPL 2.0), and [PLaMo 3 Translate](https://huggingface.co/pfnet/plamo-3-translate-0.8b-GGUF) by Preferred Networks
([PLaMo Community License](https://plamo.preferredai.jp/info/plamo-community-license-en)). Built with PLaMo.
QR codes: [uqr](https://github.com/unjs/uqr) by Anthony Fu and Project Nayuki (MIT).

Included in this repository: the engines of TinyASR and Firefox Translations, changed versions of the files that say how
Cohere's model computes (Apache 2.0), the [Silero](https://github.com/snakers4/silero-vad) voice detector (MIT), and a
few seconds of John F. Kennedy's 1961 inaugural address (public domain), which the page uses to check that a model works
on the device. The typeface is [Atkinson Hyperlegible Next](https://github.com/googlefonts/atkinson-hyperlegible-next)
(SIL Open Font License 1.1).
The texts of these licences are in `public/third-party-licences.txt`, and the page has a link to them.
