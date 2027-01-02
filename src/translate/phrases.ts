// Short replies between English and Japanese. The translators of browsers have learned from web pages, where nobody
// talks like this. Firefox's makes 見える (I can see it) of "I see.", nothing at all of "Yep.", and "I'm stinging." of
// "かしこまりました。" So these translations are our own.

import type { Language } from '../../shared/languages.ts';
import type { Translate } from './translator.ts';

/**
 * What people say, and how the others read it. A question mark only matters where there is one. What ends with a comma
 * leads over to something else: "Yeah, sure." And it stays with a sentence that is not in the list, because there the
 * translator knows better what it means.
 */
const ENGLISH_TO_JAPANESE = `
oh | ah | aha = ああ、
um | uh | er | erm = ええと、
hmm | hm = うーん、
well = まあ、
so = それで、
anyway | anyways = とにかく、
wow | oh my god | oh my gosh | oh my goodness | oh my | my god = わあ、
yes | yeah | yep | yup | yea | yah | mm hmm | mm hm | mhm | mhmm | mm | uh huh = はい、
no | nope | nah | yeah no = いいえ、
no no | no no no = いえいえ、
okay | ok | all right = わかりました、
okay everyone | okay guys | all right everyone | all right guys = それでは皆さん、
right | right right = そうですね、
really | oh really = そうなんですか、
oh no = ああ、大変だ、
maybe | perhaps | possibly | could be | it could be = そうかもしれませんね、
i guess so | i guess | i suppose so | i suppose | probably | most likely = たぶんそうですね、
i hope so | hopefully = そうだといいですね、
hi | hello | hey | hi there | hello there | hey there | good afternoon = こんにちは、
good morning = おはようございます、
good evening = こんばんは、
wait = ちょっと待ってください、

i see | i get it = なるほど。
got it | i got it | gotcha | understood | i understand | noted | copy that | roger that = わかりました。
will do | i'll do that = わかりました、そうします。
sure | sure thing | of course | absolutely | definitely | certainly | by all means | for sure = もちろんです。
that's right | that's correct | correct | exactly | exactly right | precisely | you're right = その通りです。
true | that's true | very true | indeed | makes sense | that makes sense | it makes sense | that makes total sense
  | fair enough | that's fair | fair point | good point | that's a good point = 確かにそうですね。
right? | i know right | i know right? = ですよね。
i agree | agreed | i think so too = 私もそう思います。
i think so | i believe so = そう思います。
i doubt it = それはどうでしょうか。
it depends | that depends | depends = 場合によります。
not really = そうでもないです。
not yet = まだです。
of course not | absolutely not | definitely not | certainly not = もちろんそんなことはありません。
no idea | i have no idea | no clue | i have no clue = 全くわかりません。
me too | same here | me neither | neither do i | so do i = 私もです。
really? | seriously? | is that true? | are you serious? = 本当ですか？
oh really? | is that so? | is that right? = そうなんですか？
no way = まさか。
too bad | that's too bad | that's a shame | what a shame | that's unfortunate = それは残念ですね。
i'm sorry to hear that | sorry to hear that | i'm so sorry to hear that = それは大変でしたね。

never mind | forget it = 気にしないでください。
no worries | it's all good | no big deal | it's no big deal = 大丈夫ですよ。
don't worry | don't worry about it = 心配しなくて大丈夫ですよ。
no problem | no problem at all | not a problem = 問題ありません。
my bad | my mistake | my fault = 私のミスです。
not at all = とんでもないです。
you're welcome | you're very welcome | don't mention it | my pleasure | it's my pleasure = どういたしまして。
anytime | any time = いつでもどうぞ。
thanks | thank you = ありがとうございます。
thanks a lot | many thanks | thank you very much | thanks very much = どうもありがとうございます。
thank you so much | thanks so much = 本当にありがとうございます。
thanks for waiting | thank you for waiting | sorry to keep you waiting | sorry for the wait = お待たせしました。
no thanks | no thank you = いいえ、結構です。
excuse me | sorry | i'm sorry | i'm so sorry | so sorry | sorry about that | i'm sorry about that | my apologies
  | i apologize = すみません。
sorry? | excuse me? | pardon? | pardon me? | come again? | sorry what? | sorry what was that?
  = すみません、もう一度お願いします。
say again? | say that again? | can you say that again? | could you say that again? | can you repeat that?
  | could you repeat that? | could you repeat that please? | could you say that again please? = もう一度お願いします。
what was that? = 今のは何ですか？
i didn't catch that | i didn't get that | i didn't hear that | i didn't hear you = 聞き取れませんでした。
hold on | hang on | wait a minute | wait a second | one second | one sec | one moment | one moment please
  | just a second | just a sec | just a moment | just a minute | give me a second | give me a sec | give me a moment
  | give me a minute | hold on a second | hold on a sec | hold on a minute | hang on a second | hang on a sec
  | hang on a minute | please wait | bear with me | please bear with me | bear with me for a second
  | bear with me for a moment = 少々お待ちください。
let me see | let's see = ええと、そうですね。
let me think | let me think about it = ちょっと考えさせてください。
let me check | let me check that | i'll check | let me take a look | let me have a look = 確認しますね。
go ahead | please go ahead | go for it | here you go | here you are = どうぞ。
after you = お先にどうぞ。
go on | please go on | carry on | please continue = 続けてください。

can you hear me? | can you hear me now? | can you hear me okay? | can you guys hear me? | can everyone hear me?
  | do you hear me? = 聞こえますか？
i can hear you | we can hear you | loud and clear = 聞こえます。
i can't hear you | we can't hear you = 聞こえません。
you're on mute | you're muted | i think you're on mute | i think you're muted | you're still on mute
  | you're still muted = ミュートになっていますよ。
i was on mute | i was muted = ミュートになっていました。
can you see my screen? | can you see my screen now? | can you guys see my screen? | can everyone see my screen?
  | do you see my screen? = 私の画面が見えますか？
i can see it | we can see it = 見えます。
i can see your screen | we can see your screen = 画面が見えます。
i can't see it | we can't see it = 見えません。
i can't see your screen | we can't see your screen = 画面が見えません。
hello? = もしもし？
are you there? | you there? | are you still there? | still there? | anyone there? = もしもし、聞こえますか？
you're breaking up | you're cutting out | your voice is breaking up = 音声が途切れています。
you're frozen | you froze | your screen is frozen = 画面が固まっています。
i'm here = はい、います。
i'm back = 戻りました。
speaking = はい、私です。

let's get started | let's start | let's begin = 始めましょう。
shall we? | shall we start? | shall we begin? | shall we get started? = 始めましょうか？
let's move on | moving on = 次に進みましょう。
next slide | next slide please = 次のスライドをお願いします。
that's it | that's all | that's everything | that's about it | that's all i have | that's all i've got = 以上です。
that's it from me | that's all from me | that's it from my side | that's all from my side | that's it for me
  = 私からは以上です。
any questions? | questions? | do you have any questions? | are there any questions? = 何か質問はありますか？
anything else? | is there anything else? = 他に何かありますか？
ready? | are you ready? | are we ready? = 準備はいいですか？
ready | i'm ready | we're ready = 準備できました。
done | i'm done | all done | it's done = 終わりました。

how are you? | how are you doing? | how are you today? | how are you doing today? | how are things?
  | how's everything? = お元気ですか？
how have you been? = お元気でしたか？
how's it going? = 調子はどうですか？
what's up? | what's the matter? | what's wrong? | what happened? = どうしましたか？
i'm good | i'm fine | i'm okay | it's okay | it's fine | that's okay | it's all right | that's all right = 大丈夫です。
i'm good thanks | i'm good thank you | good thanks | good thank you | i'm fine thanks | i'm fine thank you
  | i'm doing well thanks | i'm doing well thank you = おかげさまで、元気です。
i'm doing well | i'm doing good | i'm doing great | i'm doing fine | doing well | doing good | i'm great = 元気です。
pretty good | not bad | not too bad | not bad at all = なかなかいいです。
nice to meet you | pleased to meet you | good to meet you | great to meet you | it's nice to meet you = はじめまして。
nice to meet you too | good to meet you too | great to meet you too = こちらこそ、はじめまして。
nice meeting you | it was nice meeting you | it was nice to meet you | nice talking to you | good talking to you
  | it was nice talking to you = お話しできてよかったです。
good to see you | nice to see you | great to see you | good to see you again | nice to see you again
  | it's good to see you = お会いできてうれしいです。
long time no see | it's been a while | it's been a long time = お久しぶりです。
welcome = ようこそ。
welcome back = おかえりなさい。
goodbye | good bye = さようなら。
bye | bye bye | bye now | bye for now | see you | see ya | see you later | see you then | see you around
  | see you soon | talk to you later | talk to you soon | talk to you then | talk later | talk soon | speak soon
  | catch you later = それではまた。
see you tomorrow | talk to you tomorrow = それではまた明日。
see you next week | talk to you next week = それではまた来週。
take care = お気をつけて。
have a good one | have a nice day | have a good day | have a great day = 良い一日を。
have a good weekend | have a nice weekend | have a great weekend = 良い週末を。
have a good evening | have a nice evening | have a great evening | have a good night = 良い夜を。
good night = おやすみなさい。
you too | same to you = そちらも。
good luck = 頑張ってください。

great | good | that's great | that's good | that's good to hear | good to hear | glad to hear that = 良かったです。
great let's do that | great let's do it = いいですね、そうしましょう。
nice | cool | very nice | very good | lovely | sweet | that's nice | that's cool | sounds good | sounds great
  | sounds good to me | that sounds good | that sounds great | sounds like a plan | looks good | looks great
  | looks good to me = いいですね。
that'd be great | that would be great | that'd be nice | that would be nice | that'd be helpful
  | that would be helpful = それはありがたいです。
awesome | amazing | excellent | wonderful | fantastic | brilliant | that's awesome | that's amazing | that's wonderful
  | that's fantastic | that's excellent = 素晴らしいですね。
perfect | that's perfect = 完璧です。
congrats | congratulations = おめでとうございます。
good job | great job | nice job | well done | good work | great work | nice work = お見事です。
interesting | that's interesting | very interesting = 興味深いですね。
good idea | that's a good idea | great idea | that's a great idea = いい考えですね。
good question | that's a good question | great question | that's a great question = いい質問ですね。
good to know | that's good to know = 参考になります。
that figures = やっぱりそうですか。
that's fine | fine | fine with me | fine by me | that's fine with me
  | that's fine by me | works for me | that works for me | that works | that'll work | okay with me
  | i'm fine with that | i'm okay with that | i'm good with that = それで大丈夫です。
okay? | is that okay? | is that all right? | is that okay with you? | does that work? | does that work for you?
  | does that sound good? = それで大丈夫ですか？
does that make sense? | make sense? = ここまで大丈夫ですか？
up to you | it's up to you | that's up to you | your call | it's your call = お任せします。
let's do it | let's do that | let's go with that = そうしましょう。
kind of | sort of | kinda | more or less | something like that = まあ、そんな感じです。

why? | how come? | why is that? = どうしてですか？
what? = 何ですか？
wait what? = え、何ですか？
which one? | which ones? = どれですか？
when? = いつですか？
by when? = いつまでにですか？
where? = どこですか？
who? = 誰ですか？
how much? = いくらですか？
how many? = いくつですか？
what do you think? | what do you guys think? | any thoughts? | thoughts? = どう思いますか？
how about you? | what about you? | and you? = そちらはどうですか？
`;

const JAPANESE_TO_ENGLISH = `
はい | ええ | うん | うんうん = Yes,
わかりました | わかった | 了解です | 了解しました | 了解いたしました | 了解 = Okay,
もちろんです | もちろん = Of course,
そうです | そう | そうそう | そうなんです | そうなんですよ = That's right,
私もです | 私も | 僕もです | 僕も = Me too,
いいえ | いえ | いや | ううん = No,
どうも | ありがとう | ありがとうございます | ありがとうございました | サンキュー = Thank you,
すみません | すいません | ごめんなさい | ごめん | すみませんでした = Sorry,
申し訳ありません | 申し訳ございません | 申し訳ないです | 申し訳ありませんでした | 申し訳ございませんでした = I'm very sorry,
もしもし | もしもし？ | こんにちは = Hello,
おはようございます | おはよう = Good morning,
こんばんは = Good evening,
あ | ああ | おお | え | えっ = Oh,
ええと | えと | えっと | あの = Um,
うーん | んー = Hmm,
まあ = Well,
では | それでは | じゃあ | じゃ | それじゃあ | それじゃ = All right then,
そうですね | そうだね | そうね | ですよね | だよね | そうですよね | そうだよね = Right,
まあそうですね | まあね = I suppose so,

なるほど | なるほどね | なるほどですね | そうですか | そうなんですか | そうなんですね | そうなんだ | そうか | そっか
  | そうでしたか | そうだったんですね = I see.
あそう | ああそう = Oh, I see.
そうですか？ | そうなんですか？ | 本当ですか？ | 本当に？ | 本当？ | ほんとですか？ | ほんとに？ | ほんと？ | マジですか？
  | まじですか？ | マジで？ | まじで？ | マジ？ | まじ？ = Really?
その通りです | その通り | おっしゃる通りです | おっしゃる通り | まさに | まさにその通りです = Exactly.
確かに | 確かにそうですね | それはそうですね | それもそうですね = That's true.
そう思います = I think so.
私もそう思います | 同感です = I think so, too.
たぶん | たぶんそうです | たぶんそうですね | おそらく | そうでしょうね = Probably.
そうかもしれません | そうかもしれませんね | そうかもしれないですね | かもしれません | かもしれませんね | かもしれないですね
  = That may be.
違います | 違う = That's not right.
そんなことないです | そんなことないですよ | そんなことありません | そんなことありませんよ | とんでもない | とんでもないです
  | とんでもございません | とんでもありません | いえいえ | いやいや = Not at all.
わかりません | わからないです | わからない = I don't know.
ちょっとわからないです | ちょっとわからないですね | ちょっとわかりません = I'm not sure.

承知しました | 承知いたしました | 承知です | 承りました = Understood.
かしこまりました = Certainly.
いいですよ | いいよ = Sure.
いいですか？ | よろしいですか？ | よろしいでしょうか？ | 大丈夫でしょうか？ = Is that okay?
大丈夫です | 大丈夫ですよ | 大丈夫 = That's okay.
大丈夫ですか？ | 大丈夫？ = Is everything okay?
結構です = That's fine.
はいお願いします | ぜひお願いします = Yes, please.
どうぞ | はいどうぞ = Go ahead, please.
いつでもどうぞ = Anytime.
お任せします = I'll leave it to you.
任せてください | お任せください = Leave it to me.
どうですか？ | いかがですか？ | いかがでしょうか？ | どうでしょうか？ | どうでしょう？ = What do you think?
どうしましょうか？ | どうしましょう？ | どうしますか？ = What should we do?
確認します | 確認いたします | 確認してみます | 確認しておきます | 確認しますね = I'll check.
まだです = Not yet.
終わりました | できました | 完了しました = It's done.
準備できました = I'm ready.
なんでもないです | なんでもありません = It's nothing.
しょうがないですね | しょうがない | 仕方ないですね | 仕方がないですね | 仕方ない = It can't be helped.
いつまで？ | いつまでですか？ | いつまでに？ | いつまでにですか？ = By when?
え？ | えっ？ = What?
はい？ = Yes?
何？ | なに？ = What?
何ですか？ | なんですか？ | なんでしょう？ | なんでしょうか？ | 何でしょう？ | 何でしょうか？ = What is it?
なんて？ | 今なんて？ | 今なんて言いました？ | なんて言いました？ = What did you say?
もう一度お願いします | もう一回お願いします | もう一度お願いできますか？ | もう一回お願いできますか？
  | もう一度言ってもらえますか？ | もう一回言ってもらえますか？ | もう一度言っていただけますか？
  | もう一度おっしゃっていただけますか？ = Could you say that again?

どうもありがとうございます | どうもありがとうございました | どうもありがとう = Thank you very much.
本当にありがとうございます | 本当にありがとうございました | 誠にありがとうございます = Thank you so much.
どういたしまして = You're welcome.
こちらこそ = Likewise.
こちらこそありがとうございます | こちらこそありがとうございました = Thank you, too.
助かります | とても助かります | 大変助かります = That helps a lot.
恐れ入ります | 恐縮です = That's very kind of you.
失礼しました | 失礼いたしました | 大変失礼しました | 大変失礼いたしました = I'm sorry about that.
お手数をおかけします | お手数おかけします = Sorry for the trouble.
お待たせしました | お待たせいたしました | 大変お待たせしました | 大変お待たせいたしました = Sorry to keep you waiting.
遅くなりました | 遅れました | 遅くなってすみません | 遅れてすみません | 遅くなって申し訳ありません
  | 遅れて申し訳ありません = Sorry I'm late.
少々お待ちください | 少しお待ちください | ちょっとお待ちください | お待ちください | ちょっと待ってください
  | 少し待ってください | ちょっと待って | 待ってください = One moment, please.

聞こえますか？ | 聞こえてますか？ | 聞こえてる？ | 私の声聞こえますか？ | 私の声が聞こえますか？ | 声聞こえますか？
  = Can you hear me?
聞こえます | 聞こえますよ | 聞こえてます | 聞こえてますよ = I can hear you.
聞こえません | 聞こえないです | 聞こえてません | 聞こえてないです = I can't hear you.
聞こえませんでした | 聞こえなかったです | 聞き取れませんでした = I couldn't hear that.
画面見えますか？ | 画面が見えますか？ | 画面は見えますか？ | 画面見えてますか？ | 画面が見えてますか？
  | 画面は見えてますか？ = Can you see my screen?
見えますか？ | 見えてますか？ = Can you see it?
見えます | 見えますよ | 見えてます | 見えてますよ = I can see it.
見えません | 見えないです | 見えてません | 見えてないです = I can't see it.
画面共有します | 画面共有しますね | 画面を共有します | 画面を共有しますね = I'll share my screen.
ミュートです | ミュートですよ | ミュートになってます | ミュートになってますよ = You're on mute.
ミュートになってました | ミュートでした = I was on mute.
お電話代わりました | お電話かわりました = Hello, speaking.
戻りました = I'm back.

はじめまして = Nice to meet you.
お久しぶりです | 久しぶりです | 久しぶり | ご無沙汰しております | ご無沙汰してます | ご無沙汰です = It's been a while.
お元気ですか？ = How are you?
元気です = I'm doing well.
お疲れ様です = Hello.
お疲れ様でした = Thank you, good work today.
お世話になっております | いつもお世話になっております | お世話になります | いつもお世話になります | お世話様です
  = Hello, and thank you as always.
お世話になりました | 大変お世話になりました = Thank you for everything.
よろしくお願いします | よろしくお願いいたします | どうぞよろしくお願いします | どうぞよろしくお願いいたします
  | ではよろしくお願いします | ではよろしくお願いいたします | それではよろしくお願いします
  | それではよろしくお願いいたします = Thank you very much.
今後ともよろしくお願いします | 今後ともよろしくお願いいたします = I look forward to working with you.
失礼します | 失礼いたします | では失礼します | では失礼いたします | それでは失礼します | それでは失礼いたします | じゃあ失礼します = Goodbye.
お先に失礼します | お先に失礼いたします = I have to go now. Goodbye.
また来週 | ではまた来週 | それではまた来週 | じゃあまた来週 | また来週お願いします | また来週よろしくお願いします
  = See you next week.
また明日 | ではまた明日 | それではまた明日 | じゃあまた明日 = See you tomorrow.
ではまた | それではまた | じゃあまた | じゃあね | またね | また後で | また後ほど = See you later.
さようなら | さよなら | バイバイ = Goodbye.
おやすみなさい | おやすみ = Good night.
お大事に | お大事にしてください | お大事になさってください = Take care of yourself.
お気をつけて | 気をつけて = Take care.
行ってらっしゃい | いってらっしゃい = Have a good trip.
おかえりなさい | おかえり = Welcome back.

始めましょう | では始めましょう | それでは始めましょう = Let's get started.
始めましょうか | 始めましょうか？ | そろそろ始めましょうか | では始めましょうか | それでは始めましょうか = Shall we start?
次お願いします = Next, please.
次のスライドお願いします | 次のスライドをお願いします = Next slide, please.
以上です | 以上になります = That's all.
私からは以上です | 私からは以上になります = That's all from me.
特にないです | 特にありません | 特にございません = Nothing in particular.
そろそろ時間ですね | そろそろお時間ですね | お時間ですね = We're almost out of time.
ちょっといいですか？ | 少しいいですか？ | 今いいですか？ | 今ちょっといいですか？ | 今お時間いいですか？
  = Do you have a moment?
頑張ってください | 頑張って = Good luck.
頑張ります = I'll do my best.
おめでとうございます | おめでとう = Congratulations.
すごい | すごいですね | さすが | さすがです | さすがですね = That's impressive.
面白いですね = That's interesting.
楽しみです | 楽しみですね | 楽しみにしてます | 楽しみにしております = I'm looking forward to it.
残念です | 残念ですね | それは残念ですね | それは残念です = That's too bad.
お邪魔します = Thank you for having me.
いただきます = Thank you for the food.
ごちそうさまでした | ごちそうさま = Thank you for the meal.
`;

const TABLES: Record<string, string> = { 'en-ja': ENGLISH_TO_JAPANESE, 'ja-en': JAPANESE_TO_ENGLISH };

/** Translates short replies itself, and leaves everything else to the translator. */
export function withPhrases(from: Language, to: Language, translate: Translate): Translate {
  const table = TABLES[`${from}-${to}`];
  if (!table) return translate;
  const phrases = new Phrases(table, from === 'en');
  return async (text, context) => {
    const pieces = phrases.split(text).map((piece) => piece.translation ?? translate(piece.text, context));
    return (await Promise.all(pieces)).filter(Boolean).join(to === 'en' ? ' ' : '');
  };
}

/** Each with the space after it. Neither "Mr. Brown" nor "3.5" nor "3 p.m. tomorrow" ends after the dot. */
export const sentencesIn = (text: string): string[] =>
  text.match(/.+?(?:(?<!\b(?:Mr|Mrs|Ms|Dr|Prof|[ap]\.m))[.!?]+(?=\s+[^\d\p{Ll}]|\s*$)|[。！？]+|$)\s*/gsu) ?? [];

/** A piece of a text, with its translation if the list has one. */
interface Piece {
  text: string;
  translation?: string;
}

/** These only lead over to something else if there is a comma: "No good" and "So cool" are not two replies. */
const NEED_COMMA = ['no', 'so', 'well', 'いや'];
/** "Thank you, everyone." */
const TO_EVERYONE = /^(.+) (?:everyone|everybody|all|guys|folks|team)$/;
/** These can also come after something that is not in the list: "Hi Alex, how are you?" */
const CAN_FOLLOW = /^(お元気|調子はどう|はじめまして|それではまた|良い)/;

const ASKS_IN_ENGLISH = /^(any|are|can|could|do|does|how|is|shall|what|when|where|which|who|why)\b/;
const ASKS_IN_JAPANESE = /か$/;

/** Different ways to write the same words. */
const SAME_IN_ENGLISH: [RegExp, string][] = [
  [/\b(that|it|how|what|why) is\b/g, "$1's"], [/\b(you|we) are\b/g, "$1're"], [/\bi am\b/g, "i'm"],
  [/\balright\b/g, 'all right'],
];
const SAME_IN_JAPANESE: [RegExp, string][] = [
  [/分か/g, 'わか'], [/宜しく/g, 'よろしく'], [/致し/g, 'いたし'], [/下さい/g, 'ください'], [/頂/g, 'いただ'], [/有り?難/g, 'ありがと'],
  [/様/g, 'さま'], [/御/g, 'お'], [/良い/g, 'いい'], [/無い/g, 'ない'], [/何(?=[でて])/g, 'なん'], [/多分/g, 'たぶん'], [/恐らく/g, 'おそらく'],
  [/凄い/g, 'すごい'], [/面白/g, 'おもしろ'], [/仰/g, 'おっしゃ'], [/通り/g, 'とおり'], [/是非/g, 'ぜひ'], [/初めまして/g, 'はじめまして'],
  [/お早う/g, 'おはよう'], [/1/g, '一'], [/てい(?=[まるたな])/g, 'て'], [/[ーぁぃぅぇぉ]+$/g, ''],
];

export class Phrases {
  #english: boolean;
  #translations = new Map<string, string>();
  #leading: string[] = [];

  constructor(table: string, english: boolean) {
    this.#english = english;
    for (const line of table.replace(/\n {2}/g, ' ').split('\n')) {
      const [phrases, translation] = line.split(' = ');
      if (!translation) continue;
      for (const phrase of phrases!.split(' | ')) {
        const key = this.#key(phrase) + (/[?？]$/.test(phrase) ? '?' : '');
        this.#translations.set(key, translation);
        if (leadsOver(translation) && !NEED_COMMA.includes(phrase)) this.#leading.push(key);
      }
    }
  }

  /** What is not in the list stays together as it is, so that the translator sees all of it. */
  split(text: string): Piece[] {
    const pieces: Piece[] = [];
    let unknown = '';
    for (const sentence of sentencesIn(text)) {
      for (const piece of this.#read(sentence)) {
        if (piece.translation) {
          if (unknown.trim()) pieces.push({ text: unknown.trim() });
          pieces.push(piece);
          unknown = '';
        } else unknown += piece.text;
      }
    }
    if (unknown.trim()) pieces.push({ text: unknown.trim() });
    return pieces;
  }

  /** What the list knows at the beginning of a sentence, what it does not know, and what it knows at the end. */
  #read(sentence: string): Piece[] {
    const parts = sentence.split(/(?<=[,、]\s*)(?=[^,、\s])/);
    const asks = /[?？]\s*$/.test(sentence);
    const find = (from: number, to: number) => {
      const key = this.#key(parts.slice(from, to).join(''));
      const exactly = to < parts.length ? this.#translations.get(key) : this.#last(key, asks);
      return exactly ? [exactly] : to - from === 1 ? this.#several(key, to === parts.length && asks) : undefined;
    };

    const known: string[] = [];
    let from = 0;
    for (let to = parts.length; to > from; to--) { // "I'm good, thanks." is in the list as a whole
      const found = find(from, to);
      if (!found) continue;
      for (const translation of found) if (translation !== known.at(-1)) known.push(translation); // "Yeah, yeah."
      [from, to] = [to, parts.length + 1]; // the next round begins behind it
    }
    const beginning = { text: parts.slice(0, from).join(''), translation: this.#join(known) };
    if (from === parts.length) return [beginning];

    const rest = parts.slice(from).join('');
    // "Thanks, Ben." belongs together, and so does everything after "Well,".
    const apart = known.length && !leadsOver(known.at(-1)!) && this.#isSentence(rest);
    const before = apart ? [beginning] : [];
    const middle = parts.slice(apart ? from : 0);
    if (apart) middle[0] = middle[0]![0]!.toUpperCase() + middle[0]!.slice(1);
    const last = middle.length > 1 ? find(parts.length - 1, parts.length)?.join('') : undefined;
    if (!last || !CAN_FOLLOW.test(last)) return [...before, { text: middle.join('') }];
    const end = middle.pop()!;
    return [...before, { text: middle.join('').replace(/,\s*$/, '. ') }, { text: end, translation: last }];
  }

  /** At the end of a sentence, speech models sometimes forget the question mark. */
  #last(key: string, asks: boolean): string | undefined {
    const isQuestion = (this.#english ? ASKS_IN_ENGLISH : ASKS_IN_JAPANESE).test(key);
    const translation = this.#translations.get(asks ? `${key}?` : key)
      ?? (isQuestion ? this.#translations.get(asks ? key : `${key}?`) : undefined);
    if (translation || !this.#english) return translation;
    const toEveryone = this.#translations.get(TO_EVERYONE.exec(key)?.[1] ?? '');
    return toEveryone && `皆さん、${toEveryone}`;
  }

  /** Between two commas, people can also say more than one of them: "Oh okay". */
  #several(key: string, asks: boolean): string[] | undefined {
    for (const leading of this.#leading) {
      const before = this.#english ? `${leading} ` : leading;
      if (key.length <= before.length || !key.startsWith(before)) continue;
      const after = key.slice(before.length);
      const last = this.#last(after, asks);
      const others = last ? [last] : this.#several(after, asks);
      if (others) return [this.#translations.get(leading)!, ...others];
    }
    return undefined;
  }

  /** Without marks and capitals. */
  #key(text: string): string {
    let plain = text.normalize('NFKC').toLowerCase().replace(/’/g, "'");
    plain = this.#english ? plain.replace(/[^\p{L}\p{N}']+/gu, ' ').trim() : plain.replace(/[\s\p{P}\p{S}]/gu, '');
    for (const [one, other] of this.#english ? SAME_IN_ENGLISH : SAME_IN_JAPANESE) plain = plain.replace(one, other);
    return plain;
  }

  /** A name is not: "Mr. Brown." And 荒木さん。 is one, too. */
  #isSentence(text: string): boolean {
    if (this.#english) return / [a-z]/.test(text);
    const words = text.replace(/[。！？\s]+$/, '').replace(/(さん|さま|くん|ちゃん)$/, '');
    return /[ぁ-ん].?$/.test(words);
  }

  #join(translations: string[]): string {
    const all = translations.map((translation, i) => {
      const leads = i > 0 && leadsOver(translations[i - 1]!) && !this.#english && !/^I\b/.test(translation);
      return leads ? translation[0]!.toLowerCase() + translation.slice(1) : translation;
    });
    return all.join(this.#english ? '' : ' ').replace(/,$/, '.').replace(/、$/, '。');
  }
}

const leadsOver = (translation: string) => /[,、]$/.test(translation);
