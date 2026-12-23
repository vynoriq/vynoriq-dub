/* Static lists: dub languages, voices, engines, progress stages. Must match engine/vdub (translate.LANGS, voices). */
export interface Lang { code: string; name: string; native: string }
export const LANGS: Lang[] = [
  { code: 'ur', name: 'Urdu', native: 'اردو' }, { code: 'hi', name: 'Hindi', native: 'हिन्दी' }, { code: 'en', name: 'English', native: 'English' },
  { code: 'ar', name: 'Arabic', native: 'العربية' }, { code: 'pa', name: 'Punjabi', native: 'پنجابی' }, { code: 'bn', name: 'Bengali', native: 'বাংলা' },
  { code: 'fa', name: 'Persian', native: 'فارسی' }, { code: 'tr', name: 'Turkish', native: 'Türkçe' }, { code: 'es', name: 'Spanish', native: 'Español' },
  { code: 'pt', name: 'Portuguese', native: 'Português' }, { code: 'fr', name: 'French', native: 'Français' }, { code: 'de', name: 'German', native: 'Deutsch' },
  { code: 'it', name: 'Italian', native: 'Italiano' }, { code: 'ru', name: 'Russian', native: 'Русский' }, { code: 'id', name: 'Indonesian', native: 'Bahasa Indonesia' },
  { code: 'ms', name: 'Malay', native: 'Bahasa Melayu' }, { code: 'zh', name: 'Chinese', native: '中文' }, { code: 'ja', name: 'Japanese', native: '日本語' },
  { code: 'ko', name: 'Korean', native: '한국어' }, { code: 'vi', name: 'Vietnamese', native: 'Tiếng Việt' }, { code: 'th', name: 'Thai', native: 'ไทย' },
  { code: 'nl', name: 'Dutch', native: 'Nederlands' }, { code: 'pl', name: 'Polish', native: 'Polski' }, { code: 'uk', name: 'Ukrainian', native: 'Українська' },
  { code: 'ta', name: 'Tamil', native: 'தமிழ்' }, { code: 'te', name: 'Telugu', native: 'తెలుగు' }, { code: 'sw', name: 'Swahili', native: 'Kiswahili' },
];
const VOX = new Set(['ar', 'zh', 'nl', 'en', 'fr', 'de', 'hi', 'id', 'it', 'ja', 'ko', 'ms', 'pl', 'pt', 'ru', 'es', 'sw', 'th', 'tr', 'vi', 'ur']);
export const langOk = (code: string, engine: string) => engine !== 'voxcpm' || VOX.has(code);

export const VOICES = [
  { key: 'auto', label: 'Auto', note: 'man or woman, like the original' },
  { key: 'female_warm', label: 'Warm woman', note: 'clear, friendly' }, { key: 'male_calm', label: 'Calm man', note: 'warm, natural' },
  { key: 'female_bright', label: 'Bright woman', note: 'cheerful' }, { key: 'male_deep', label: 'Confident man', note: 'clear narrator' },
  { key: 'female_soft', label: 'Soft woman', note: 'gentle' }, { key: 'male_bright', label: 'Young man', note: 'energetic' },
];
export const ENGINES = [
  { key: 'voxcpm', label: 'Local voice', note: 'extra download, can copy voices' },
  { key: 'gemini_live', label: 'Gemini Live', note: 'recommended, works on any PC' },
  { key: 'gemini_tts', label: 'Gemini TTS', note: 'short tests, about 10 lines a day' },
];
export const STAGES = [
  { key: 'extract', label: 'Get the sound', note: 'take the audio out of the file' },
  { key: 'separate', label: 'Split voice and music', note: 'background music and effects are kept' },
  { key: 'transcribe', label: 'Listen', note: 'every sentence with its exact start and end' },
  { key: 'speakers', label: 'Tell speakers apart', note: 'who says what' },
  { key: 'translate', label: 'Translate', note: 'Gemini writes each line to fit its time' },
  { key: 'voice', label: 'Speak', note: 'new voice, line by line' },
  { key: 'fit', label: 'Fit to time', note: 'check words, re-word or adjust speed' },
  { key: 'mix', label: 'Mix', note: 'voice on top of the original background' },
  { key: 'verify', label: 'Timing check', note: 'compares the dub with the original' },
];
export const MEDIA_AUDIO = ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'wma'];

export function fmtTime(sec: number, short = false) {
  sec = Math.max(0, sec || 0); const h = Math.floor(sec / 3600); const m = Math.floor((sec % 3600) / 60); const s = Math.floor(sec % 60);
  if (short) return `${h ? h + ':' : ''}${h ? String(m).padStart(2, '0') : m}:${String(s).padStart(2, '0')}`;
  return h ? `${h}h ${m}m` : m ? `${m}:${String(s).padStart(2, '0')} min` : `${s} s`;
}
export function fmtSize(b: number) { return b > 1 << 30 ? (b / 2 ** 30).toFixed(1) + ' GB' : (b / 2 ** 20).toFixed(1) + ' MB'; }
