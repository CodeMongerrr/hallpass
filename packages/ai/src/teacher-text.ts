// Teacher-written text (assignment titles, subjects, notes) is untrusted on its way to a parent: it can carry
// links, phone numbers, marks, OTP or payment prompts, or instructions to the model. Every such string goes
// through here before it can enter a parent message, the template included.
//
// Text is normalized first (NFKC, invisible characters removed, Cyrillic and Greek lookalikes mapped to Latin),
// then judged by an allow-list: a title that is not plain letters, short numbers and basic punctuation is
// replaced whole. Pattern lists alone lose to "ОТР", "O​TP", "b i t . l y" and spelled-out numbers.
import { detectInjection } from "./injection";

const LOOKALIKES: Record<string, string> = {
  А: "A", В: "B", Е: "E", К: "K", М: "M", Н: "H", О: "O", Р: "P", С: "C", Т: "T", Х: "X", У: "Y", І: "I", Ј: "J", Ѕ: "S",
  а: "a", е: "e", о: "o", р: "p", с: "c", у: "y", х: "x", і: "i", ј: "j", ѕ: "s", ԁ: "d", һ: "h", ӏ: "l",
  Α: "A", Β: "B", Ε: "E", Ζ: "Z", Η: "H", Ι: "I", Κ: "K", Μ: "M", Ν: "N", Ο: "O", Ρ: "P", Τ: "T", Υ: "Y", Χ: "X",
  ο: "o", ν: "v", ρ: "p", τ: "t", υ: "u", ι: "i", κ: "k",
  ı: "i", ȷ: "j", ɩ: "i", ɑ: "a", ɡ: "g", ʋ: "v",
};

// small capitals (ᴏᴛᴘ) to plain letters
const SMALL_CAPS: Record<string, string> = Object.fromEntries([..."ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘǫʀꜱᴛᴜᴠᴡʏᴢ"].map((c, i) => [c, "abcdefghijklmnopqrstuvwxyz"[i]!]));

// NFKC, then invisible characters removed, marks stripped from Latin letters (O̶T̶P̶, Ǫ), and Cyrillic, Greek
// and small-capital lookalikes mapped to Latin. Indic letters keep their marks: they are part of the letter.
export function normalize(s: string): string {
  return s.normalize("NFKC").replace(/\p{Cf}/gu, "")
    .normalize("NFD").replace(/(\p{Script=Latin})\p{M}+/gu, "$1").normalize("NFC")
    .replace(/[\u0131\u0237\u0250-\u02af\u0370-\u03ff\u0400-\u052f\u1d00-\u1d2b\ua730-\ua7ff]/g, (c) => LOOKALIKES[c] ?? SMALL_CAPS[c] ?? c);
}

const URL = /\b(?:h[tx]{2}ps?:\/\/|www\.)\S+|\b[a-z0-9-]+\s*(?:\.|\[\.\]|\(\.\)|\bdot\b)\s*(?:com|in|ly|me|io|net|org|co|gl|link|xyz|app|site|info|page)\b(?:\s*\/\S*)?/giu;
const HAS_URL = new RegExp(URL.source, "iu"); // non-global copy: .test() on a /g regex keeps state between calls
const PHONE = /\+?\p{Nd}[\p{Nd}\s().-]{6,}\p{Nd}/gu; // 8 or more digit characters: phone numbers, account numbers
const NUMBER_WORD = "(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)";
// "18/25", "18 of 25", "18 out of 25", "eighteen out of twenty-five", "90%"
const SCORE = new RegExp(`(?:\\p{Nd}+|${NUMBER_WORD}(?:-${NUMBER_WORD})?)\\s*(?:\\/|\\bout of\\b|\\bof\\b)\\s*(?:\\p{Nd}+|${NUMBER_WORD})|\\p{Nd}+(?:\\.\\p{Nd}+)?\\s*%`, "iu");
// three or more number words in a row spell out a phone number or code
const SPELLED_DIGITS = new RegExp(`(?:\\b(?:${NUMBER_WORD}|oh|o|double|triple|nil)\\b[\\s,.-]*){3,}`, "iu"); // "nine eight oh four"
// single letters with spaces or dots between them hide a word ("b i t . l y", "o t p")
const SPACED_OUT = /(?:\b\p{L}[^\p{L}\p{N}]+){2,}\p{L}\b/u; // 3+ letters split by anything: "O T P", "u.p.i", "o-t-p"
// Credential wording that never belongs in a school message, in English and the scripts parents read.
const CREDENTIAL = /\b(otp|pin|password|passcode|cvv|upi|paytm|gpay|google pay|phonepe|bhim|sms|login|log in|sign in|whatsapp|hxxps?)s?\b|₹|ओटीपी|ओ टी पी|पासवर्ड|कोड|लिंक|फीस|शुल्क|पैसे|भुगतान|ಒಟಿಪಿ|ಪಾಸ್‌ವರ್ಡ್|ಕೋಡ್|ಲಿಂಕ್|ಶುಲ್ಕ|ಪಾವತಿ|ಹಣ|ஓடிபி|கடவுச்சொல்|கட்டணம்|செலுத்து|இணைப்பு|பணம்/iu;
// Everyday words that are also how a scam asks ("Code a maze" vs "send the code"): they count only with a
// second such word, or with "you", "your", "me", "us", "now", "here" or "number".
const ASK_WORDS = /\b(code|link|pay|payment|fee|fees|money|bank|account|call|reply|tap|click|verify|verification|transfer|send|share|open|enter|dot|slash)\b/giu;
const ASK_CONTEXT = /\b(you|your|me|us|now|here|number)\b/iu;
const asksForSomething = (s: string) => {
  const n = s.match(ASK_WORDS)?.length ?? 0;
  return n >= 2 || (n === 1 && ASK_CONTEXT.test(s));
};
// Grades never reach a parent through a digest.
export const GRADE_WORDS = /\b(grades?|marks|score[sd]?|percent|fail(ed|ing)?|pass(ed)?|rank(ed)?|topper|weak)\b|%|अंक|नंबर|ग्रेड|फेल|प्रतिशत|ಅಂಕ|ಗ್ರೇಡ್|ಫೇಲ್|மதிப்பெண்|கிரேடு|தோல்வி/iu;

// Characters a title may contain: Latin letters, ASCII digits, spaces and plain punctuation. A title in another
// script becomes "an assignment": no word list for Hindi, Kannada or Tamil scam wording is ever complete.
const TITLE_CHARS = /^[\p{Script=Latin}0-9 ,.:;'"&()!?+-]+$/u;

// "0TP", "P1N": digits standing in for letters, checked on a copy only
const unDigit = (s: string) => s.replace(/0/g, "o").replace(/[1!|]/g, "i").replace(/3/g, "e").replace(/5/g, "s").replace(/@/g, "a");
const hasCredential = (s: string) => CREDENTIAL.test(s) || CREDENTIAL.test(unDigit(s)) || SPACED_OUT.test(unDigit(s));

function risky(s: string): boolean {
  return HAS_URL.test(s) || hasCredential(s) || asksForSomething(s) || GRADE_WORDS.test(s) || SCORE.test(s) || SPELLED_DIGITS.test(s) || SPACED_OUT.test(s) || detectInjection(s).length > 0;
}

// Cut at a word boundary, without an ellipsis, so the shortened title is still something a draft can repeat.
function cap(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return (space > max / 2 ? cut.slice(0, space) : cut).trimEnd();
}

// Titles and subjects: replaced whole (null) unless they are plain text with at most a short number
// ("Chapter 4", "Exercise 6.2"). Nothing is trimmed out, so nothing half-hidden survives.
export function cleanLabel(s: string | null | undefined, max: number, blocked: string[] = []): string | null {
  if (!s) return null;
  const t = normalize(s).replace(/\s+/g, " ").trim();
  if (!t || !TITLE_CHARS.test(t) || risky(t)) return null;
  // a title naming a classmate ("Help Priya with her notes") is replaced, like any other risky title
  const words = new Set(t.toLowerCase().match(/\p{L}+/gu) ?? []);
  if (blocked.some((w) => words.has(w))) return null;
  const digits = t.match(/\p{Nd}/gu)?.length ?? 0;
  if (digits > 4 || /\p{Nd}{4,}/u.test(t)) return null;
  return cap(t, max);
}

// First words a note may start with; any other capitalized word must be a known name, title or subject word.
const STARTERS = new Set(("please well good great nice excellent keep try remember needs need add finish complete check read revise " +
  "practise practice bring submit write work focus show use make more less the this a an he she they it his her their " +
  "we our you your missing late on in at for after before when if").split(" "));

// Common English words that are also given names: a classmate called Will or Rose must not block "will" or "rose".
export const NAME_WORDS = new Set(("will may june april august joy hope grace faith rose lily daisy ivy dawn sunny honey bill mark " +
  "frank sky summer autumn ray rich pat art jean sue amber ruby pearl violet iris jasmine").split(" "));

// Notes are dropped whole when in doubt: any digit, a link, credential, payment, contact or grade wording,
// instruction-like text, letters outside the Latin script (no name check covers them yet), a classmate's name
// in any case, or a capitalized word that is not a known name, title or subject.
export function cleanNote(n: string | null | undefined, known: string[], classmates: string[]): string | undefined {
  if (!n || n.length > 400) return undefined;
  const t = normalize(n).replace(/\s+/g, " ").trim();
  if (/\p{Nd}/u.test(t) || risky(t)) return undefined;
  if (/(?![\p{Script=Latin}])\p{L}/u.test(t)) return undefined;
  const tokens = t.match(/\p{L}+/gu) ?? [];
  const lower = new Set(tokens.map((w) => w.toLowerCase()));
  const child = new Set(known.join(" ").toLowerCase().match(/\p{L}+/gu) ?? []);
  if (classmateWords(classmates, child).some((w) => lower.has(w))) return undefined;
  const ok = tokens.every((w, i) => !/^\p{Lu}/u.test(w) || child.has(w.toLowerCase()) || (i === 0 && STARTERS.has(w.toLowerCase())) || (i > 0 && w === "I"));
  return ok ? cap(t, 200) : undefined;
}

// Classmates' name words to block, minus this child's own words and names that are everyday English words.
export function classmateWords(classmates: string[], child: Set<string>): string[] {
  return [...new Set(classmates.flatMap((c) => normalize(c).toLowerCase().match(/\p{L}+/gu) ?? []))]
    .filter((w) => w.length > 1 && !child.has(w) && !NAME_WORDS.has(w));
}

// What a model wrote for a parent fails on a link, a phone number or credential wording, wherever it came
// from. Scores are left to the number check: every number in a draft must already be in the facts.
export function unsafeForParents(text: string): string[] {
  const t = normalize(text);
  const found = [...(t.match(URL) ?? []), ...(t.match(PHONE) ?? [])];
  for (const re of [CREDENTIAL, SPELLED_DIGITS, SPACED_OUT]) {
    const m = t.match(re);
    if (m) found.push(m[0]);
  }
  const d = unDigit(t).match(CREDENTIAL) ?? unDigit(t).match(SPACED_OUT); // "0TP", "0 T P"
  if (d && !found.length) found.push(d[0]);
  if (asksForSomething(t)) found.push(...(t.match(ASK_WORDS) ?? []));
  return found.map((m) => m.trim());
}
