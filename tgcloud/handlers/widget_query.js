import { processUpdate } from '../lib/bot.js';

export default async function (widgetQuery, ctx) {
  return await processUpdate(ctx);
}
