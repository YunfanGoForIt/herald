import {promptLocale} from './locale.mjs';
import * as english from './tasks.en.mjs';
import * as chinese from './tasks.zh.mjs';

export const backgroundFor = locale => promptLocale(locale) === 'en' ? english : chinese;
export const {compactInstructions, distillPrompt, librarianPrompt} = backgroundFor();
