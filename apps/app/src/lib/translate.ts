// Parent portal translation: values only. Headings, labels and navigation stay in English; the words that
// describe a child's work (status, due dates, summaries) change. Fixed phrases come from this dictionary, never
// from a model. Free text (titles, teacher notes) comes from Backend's cached translations when that lands.
// shortcut: translations written by the UI seat; have a native speaker of each language check them before launch.
import type { WorkState } from "@hallpass/core";

export const LANGS = [["en", "English"], ["hi", "हिन्दी Hindi"], ["kn", "ಕನ್ನಡ Kannada"], ["ta", "தமிழ் Tamil"], ["mr", "मराठी Marathi"], ["bn", "বাংলা Bengali"]] as const;
export type Lang = (typeof LANGS)[number][0];
export const isLang = (x: string | undefined): x is Lang => LANGS.some(([k]) => k === x);
// shortcut: the 9 Dec demo offers English and Hindi only; show all LANGS once each language has had a native check.
export const OFFERED = LANGS.filter(([k]) => k === "en" || k === "hi");

type Phrase = WorkState | "due" | "late" | "onTrack" | "behind" | "handedIn" | "homeOnTrack" | "homeBehind" | "homeFix" | "homeOpen" | "done" | "waiting" | "todo" | "present" | "absent" | "lateMark" | "leave";
type Dict = Record<Phrase, string>;

// {name}, {n}, {done}, {total}, {date} are filled in; English plurals are handled in `t`.
const D: Record<Lang, Dict> = {
  en: {
    assigned: "not started yet", in_progress: "working on it", blocked: "asked the teacher for help", submitted: "handed in, waiting for the teacher",
    revision_requested: "teacher asked for a small fix", completed: "done", due: "due {date}", late: "now late",
    onTrack: "{name} is on track. Nothing is overdue.", behind: "{name} has {n} {pieces} of work past the due date. The teacher already knows.",
    handedIn: "{done} of {total} handed in this week.", homeOnTrack: "{name}: all caught up, nothing to do right now.", homeBehind: "{name}: {n} {pieces} of work past the due date. The teacher already knows.",
    homeFix: "{name}: the teacher asked for a small fix on {n} {pieces} of work.", homeOpen: "{name}: {n} {pieces} of work still to do, nothing overdue.",
    done: "Done", waiting: "Waiting on teacher", todo: "Still to do", present: "Present", absent: "Absent", lateMark: "Late", leave: "Leave",
  },
  hi: {
    assigned: "अभी शुरू नहीं किया", in_progress: "काम चल रहा है", blocked: "शिक्षक से मदद माँगी है", submitted: "जमा कर दिया, शिक्षक के देखने का इंतज़ार",
    revision_requested: "शिक्षक ने छोटा सुधार माँगा है", completed: "पूरा हुआ", due: "जमा करने की तारीख {date}", late: "अब देर हो चुकी है",
    onTrack: "{name} सही रास्ते पर है। कुछ भी तय तारीख से पीछे नहीं है।", behind: "{name} का {n} काम तय तारीख से पीछे है। शिक्षक को पहले से पता है।",
    handedIn: "इस हफ़्ते {total} में से {done} जमा किए।", homeOnTrack: "{name}: सब काम पूरा है, अभी कुछ करना बाकी नहीं।",
    homeFix: "{name}: शिक्षक ने {n} काम में छोटा सुधार माँगा है।", homeOpen: "{name}: {n} काम अभी करना है, कुछ भी तय तारीख से पीछे नहीं।", homeBehind: "{name}: {n} काम तय तारीख से पीछे। शिक्षक को पता है।",
    done: "पूरे", waiting: "शिक्षक के पास", todo: "अभी करना है", present: "उपस्थित", absent: "अनुपस्थित", lateMark: "देर से", leave: "छुट्टी",
  },
  kn: {
    assigned: "ಇನ್ನೂ ಪ್ರಾರಂಭಿಸಿಲ್ಲ", in_progress: "ಕೆಲಸ ನಡೆಯುತ್ತಿದೆ", blocked: "ಶಿಕ್ಷಕರ ಸಹಾಯ ಕೇಳಿದ್ದಾರೆ", submitted: "ಸಲ್ಲಿಸಲಾಗಿದೆ, ಶಿಕ್ಷಕರಿಗಾಗಿ ಕಾಯುತ್ತಿದೆ",
    revision_requested: "ಶಿಕ್ಷಕರು ಸಣ್ಣ ತಿದ್ದುಪಡಿ ಕೇಳಿದ್ದಾರೆ", completed: "ಮುಗಿದಿದೆ", due: "ಕೊನೆಯ ದಿನಾಂಕ {date}", late: "ಈಗ ತಡವಾಗಿದೆ",
    onTrack: "{name} ಸರಿಯಾದ ಹಾದಿಯಲ್ಲಿದ್ದಾರೆ. ಯಾವುದೂ ಕೊನೆಯ ದಿನಾಂಕ ದಾಟಿಲ್ಲ.", behind: "{name} ಅವರ {n} ಕೆಲಸ ಕೊನೆಯ ದಿನಾಂಕ ದಾಟಿದೆ. ಶಿಕ್ಷಕರಿಗೆ ಈಗಾಗಲೇ ತಿಳಿದಿದೆ.",
    handedIn: "ಈ ವಾರ {total} ರಲ್ಲಿ {done} ಸಲ್ಲಿಸಲಾಗಿದೆ.", homeOnTrack: "{name}: ಎಲ್ಲ ಕೆಲಸ ಮುಗಿದಿದೆ, ಈಗ ಮಾಡಲು ಏನೂ ಇಲ್ಲ.",
    homeFix: "{name}: ಶಿಕ್ಷಕರು {n} ಕೆಲಸದಲ್ಲಿ ಸಣ್ಣ ತಿದ್ದುಪಡಿ ಕೇಳಿದ್ದಾರೆ.", homeOpen: "{name}: {n} ಕೆಲಸ ಇನ್ನೂ ಮಾಡಬೇಕಿದೆ, ಯಾವುದೂ ಕೊನೆಯ ದಿನಾಂಕ ದಾಟಿಲ್ಲ.", homeBehind: "{name}: {n} ಕೆಲಸ ಕೊನೆಯ ದಿನಾಂಕ ದಾಟಿದೆ. ಶಿಕ್ಷಕರಿಗೆ ತಿಳಿದಿದೆ.",
    done: "ಮುಗಿದವು", waiting: "ಶಿಕ್ಷಕರ ಬಳಿ", todo: "ಇನ್ನೂ ಮಾಡಬೇಕು", present: "ಹಾಜರು", absent: "ಗೈರು", lateMark: "ತಡ", leave: "ರಜೆ",
  },
  ta: {
    assigned: "இன்னும் தொடங்கவில்லை", in_progress: "செய்து கொண்டிருக்கிறார்", blocked: "ஆசிரியரிடம் உதவி கேட்டுள்ளார்", submitted: "சமர்ப்பிக்கப்பட்டது, ஆசிரியருக்காக காத்திருக்கிறது",
    revision_requested: "ஆசிரியர் சிறு திருத்தம் கேட்டுள்ளார்", completed: "முடிந்தது", due: "கடைசி நாள் {date}", late: "இப்போது தாமதம்",
    onTrack: "{name} சரியான பாதையில் இருக்கிறார். எதுவும் கடைசி நாளைத் தாண்டவில்லை.", behind: "{name} அவர்களின் {n} வேலை கடைசி நாளைத் தாண்டியுள்ளது. ஆசிரியருக்கு ஏற்கனவே தெரியும்.",
    handedIn: "இந்த வாரம் {total} இல் {done} சமர்ப்பிக்கப்பட்டது.", homeOnTrack: "{name}: எல்லா வேலையும் முடிந்தது, இப்போது செய்ய எதுவும் இல்லை.",
    homeFix: "{name}: ஆசிரியர் {n} வேலையில் சிறிய திருத்தம் கேட்டுள்ளார்.", homeOpen: "{name}: {n} வேலை இன்னும் செய்ய வேண்டும், எதுவும் கடைசி நாளைத் தாண்டவில்லை.", homeBehind: "{name}: {n} வேலை கடைசி நாளைத் தாண்டியுள்ளது. ஆசிரியருக்குத் தெரியும்.",
    done: "முடிந்தவை", waiting: "ஆசிரியரிடம்", todo: "இன்னும் செய்ய வேண்டியவை", present: "வருகை", absent: "வரவில்லை", lateMark: "தாமதம்", leave: "விடுப்பு",
  },
  mr: {
    assigned: "अजून सुरू केलेले नाही", in_progress: "काम सुरू आहे", blocked: "शिक्षकांकडे मदत मागितली आहे", submitted: "जमा केले, शिक्षकांची वाट पाहत आहे",
    revision_requested: "शिक्षकांनी छोटी दुरुस्ती सांगितली आहे", completed: "पूर्ण झाले", due: "शेवटची तारीख {date}", late: "आता उशीर झाला आहे",
    onTrack: "{name} योग्य मार्गावर आहे. काहीही शेवटच्या तारखेनंतर नाही.", behind: "{name} चे {n} काम शेवटच्या तारखेनंतर बाकी आहे. शिक्षकांना आधीच माहीत आहे.",
    handedIn: "या आठवड्यात {total} पैकी {done} जमा केले.", homeOnTrack: "{name}: सगळे काम पूर्ण, आत्ता काहीही करायचे नाही.",
    homeFix: "{name}: शिक्षकांनी {n} कामात छोटी दुरुस्ती मागितली आहे.", homeOpen: "{name}: {n} काम अजून करायचे आहे, काहीही शेवटच्या तारखेनंतर नाही.", homeBehind: "{name}: {n} काम शेवटच्या तारखेनंतर बाकी. शिक्षकांना माहीत आहे.",
    done: "पूर्ण", waiting: "शिक्षकांकडे", todo: "अजून करायचे", present: "उपस्थित", absent: "अनुपस्थित", lateMark: "उशिरा", leave: "रजा",
  },
  bn: {
    assigned: "এখনও শুরু করেনি", in_progress: "কাজ চলছে", blocked: "শিক্ষকের কাছে সাহায্য চেয়েছে", submitted: "জমা দিয়েছে, শিক্ষকের অপেক্ষায়",
    revision_requested: "শিক্ষক ছোট একটা সংশোধন চেয়েছেন", completed: "শেষ হয়েছে", due: "জমার তারিখ {date}", late: "এখন দেরি হয়ে গেছে",
    onTrack: "{name} ঠিক পথে আছে। কোনো কাজের তারিখ পেরোয়নি।", behind: "{name}-এর {n}টি কাজ জমার তারিখ পেরিয়ে গেছে। শিক্ষক আগে থেকেই জানেন।",
    handedIn: "এই সপ্তাহে {total}টির মধ্যে {done}টি জমা দিয়েছে।", homeOnTrack: "{name}: সব কাজ শেষ, এখন কিছু করার নেই।",
    homeFix: "{name}: শিক্ষক {n}টি কাজে ছোট সংশোধন চেয়েছেন।", homeOpen: "{name}: {n}টি কাজ এখনো বাকি, কোনোটির তারিখ পেরোয়নি।", homeBehind: "{name}: {n}টি কাজ জমার তারিখ পেরিয়ে গেছে। শিক্ষক জানেন।",
    done: "শেষ", waiting: "শিক্ষকের কাছে", todo: "এখনও বাকি", present: "উপস্থিত", absent: "অনুপস্থিত", lateMark: "দেরিতে", leave: "ছুটি",
  },
};

/** A fixed phrase in the parent's language, with values filled in. */
export function t(lang: Lang, key: Phrase, v: Record<string, string | number> = {}) {
  const n = Number(v.n ?? 0);
  return D[lang][key].replace(/\{(\w+)\}/g, (_, k: string) => (k === "pieces" ? (n === 1 ? "piece" : "pieces") : String(v[k] ?? "")));
}

/** A due date in words, in the parent's language, using the browser's own calendar data (no dictionary needed). */
/** "Late" is said only of work not yet handed in. */
export function dueInWords(lang: Lang, dueAt: number, handedIn = false, now = Date.now()) {
  const date = new Intl.DateTimeFormat(`${lang}-IN`, { weekday: "long", day: "numeric", month: "long", hour: "numeric", minute: "2-digit" }).format(dueAt);
  return dueAt < now && !handedIn ? `${t(lang, "due", { date })}, ${t(lang, "late")}` : t(lang, "due", { date });
}

export const PHRASES = Object.keys(D.en) as Phrase[];
export const DICT = D;

/** The one line a parent sees per child on their home page: overdue first, then a fix asked for, then work still to
 *  do, and "all caught up" only when nothing is open. Handed-in work waiting on the teacher is not the child's to do. */
export function homeSummary(items: { state: WorkState; dueAt: number }[], now = Date.now()): { key: "homeBehind" | "homeFix" | "homeOpen" | "homeOnTrack"; n: number } {
  const open = items.filter((x) => x.state !== "completed" && x.state !== "submitted");
  const late = open.filter((x) => x.dueAt < now).length;
  if (late) return { key: "homeBehind", n: late };
  const fix = open.filter((x) => x.state === "revision_requested").length;
  if (fix) return { key: "homeFix", n: fix };
  return open.length ? { key: "homeOpen", n: open.length } : { key: "homeOnTrack", n: 0 };
}

