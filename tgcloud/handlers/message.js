import { processUpdate } from '../lib/bot.js';

export default async function (message, ctx) {
  return await processUpdate(ctx);
}
