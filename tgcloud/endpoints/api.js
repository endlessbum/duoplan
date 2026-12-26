// Single Mini App endpoint that routes to the ported Worker API.
//
// The Mini App calls `Telegram.WebApp.Serverless.call('api', { path, method,
// query, body, timezone })`; the platform verifies initData and passes the
// caller as `ctx.initData.user`.

import { EndpointError } from 'sdk';
import { api as handleApi, HttpError } from '../lib/worker.js';
import { makeEnvAsync } from '../lib/env.js';

function buildRequest(input, ctx, method, bodyText, bodyBytes, requestId) {
  const headers = {
    'content-length': String(bodyBytes.byteLength),
    'x-timezone': typeof input?.timezone === 'string' ? input.timezone : '',
    'x-telegram-init-data': '',
    'x-request-id': requestId,
  };
  return {
    method,
    tgUser: ctx.initData.user,
    headers: {
      get: (name) => headers[String(name).toLowerCase()] ?? null,
    },
    // Тело отдаём уже закодированными байтами: readJson читает поток и не
    // кодирует строку второй раз.
    body: {
      getReader() {
        let sent = false;
        return {
          async read() {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: bodyBytes };
          },
          async cancel() {},
          releaseLock() {},
        };
      },
    },
    async text() {
      return bodyText;
    },
    async json() {
      return JSON.parse(bodyText);
    },
  };
}

export default async function (input, ctx) {
  const requestId = (() => {
    try { return globalThis.crypto?.randomUUID?.() || `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`; }
    catch { return `req-${Date.now()}`; }
  })();
  const path = String(input?.path || '/api/state');
  const method = String(input?.method || 'GET').toUpperCase();
  if (!ctx?.initData?.user?.id) {
    throw new EndpointError('Сессия Telegram истекла. Откройте приложение заново.', {
      code: 'AUTH_EXPIRED',
      status: 401,
    });
  }

  const query = input?.query && typeof input.query === 'object' ? input.query : {};
  const body = input?.body === undefined ? {} : input.body;
  const bodyText = JSON.stringify(body);
  const bodyBytes = new TextEncoder().encode(bodyText);

  const searchParams = {
    get: (key) => (Object.prototype.hasOwnProperty.call(query, key) ? String(query[key]) : null),
    has: (key) => Object.prototype.hasOwnProperty.call(query, key),
    set: (key, value) => { query[String(key)] = String(value); },
    toString: () => Object.entries(query)
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
      .join('&'),
  };

  const url = {
    pathname: path,
    searchParams,
    origin: typeof input?.origin === 'string' ? input.origin : '',
    toString: () => path,
  };

  try {
    const response = await handleApi(buildRequest(input, ctx, method, bodyText, bodyBytes, requestId), await makeEnvAsync(), url, null);
    if (response && typeof response === 'object' && typeof response.body === 'string') {
      return JSON.parse(response.body);
    }
    return response;
  } catch (error) {
    if (error instanceof HttpError) {
      console.error('api_endpoint_error', JSON.stringify({
        requestId, path, method,
        error: String(error.message || error), code: error.code || 'REQUEST_ERROR',
      }));
      throw new EndpointError(error.message, {
        code: error.code || 'REQUEST_ERROR',
        status: error.status || 400,
        requestId,
      });
    }
    console.error('api_endpoint_unexpected_error', JSON.stringify({
      requestId, path, method,
      errorType: error?.name || typeof error, error: String(error?.message || error),
      stack: String(error?.stack || ''),
    }));
    throw new EndpointError(`Не удалось выполнить запрос. Код запроса: ${requestId}`, {
      code: 'INTERNAL_ERROR',
      status: 500,
      requestId,
    });
  }
}
