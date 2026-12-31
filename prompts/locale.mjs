// Worker-safe. Locale fields only select fixed strings. The deployment owns the fallback language.
import {profile} from '../core/profile.mjs';

const supported = value => value === 'en' || value === 'zh-CN';
export const promptLocale = locale => supported(locale) ? locale
 : supported(profile.defaultLocale) ? profile.defaultLocale : 'en';

export function replyInstruction(task) {
 if (task.mode === 'distill') return '';
 const en = promptLocale(task.locale) === 'en';
 const choice = supported(task.replyLocale) ? task.replyLocale : profile.replyLocale;
 if (supported(choice)) {
  const english = choice === 'en';
  return en
   ? `【Reply language】The user chose ${english ? 'English' : 'Simplified Chinese'}. Use it for replies and progress updates, even when the incoming message is in another language.`
   : `【回复语言】用户已指定使用${english ? '英语' : '简体中文'}。答复和进度消息均使用该语言，即使收到的消息使用其他语言。`;
 }
 const language = profile.language;
 return en
  ? `【Reply language】Match the sender’s own language in the current request. Ignore the language of quoted material, code and interface labels. When unclear, use ${language}.`
  : `【回复语言】根据对方本条请求所用的语言答复，忽略引用、代码和界面的语言。无法判断时使用${language}。`;
}
