import { processUpdate } from '../lib/bot.js';

export default async function (callbackQuery, ctx) {
  return await processUpdate(ctx);
}
