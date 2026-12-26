// Фоновое обновление IMDb/TMDB-оценок одного фильма пары.
// enqueue — из GET /api/state: OMDb/TMDB отвечают до 8 секунд, и ждать их в
// ответе Mini App нельзя; очередь гарантирует выполнение после ответа.
import { makeEnvAsync } from '../lib/env.js';
import { refreshMovieRatingsForPair } from '../lib/worker.js';

export default async function (input) {
  const pairId = Number(input?.pairId);
  if (!Number.isSafeInteger(pairId) || pairId <= 0) return;
  const env = await makeEnvAsync();
  await refreshMovieRatingsForPair(env, pairId);
}
