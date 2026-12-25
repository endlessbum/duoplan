// Single Mini App endpoint that routes to the ported Worker API.
//
// The Mini App calls `Telegram.WebApp.Serverless.call('api', { path, method,
// query, body, timezone })`; the platform verifies initData and passes the
// caller as `ctx.initData.user`.

import { EndpointError } from 'sdk';
import { api as handleApi, HttpError } from '../lib/worker.js';
import { makeEnvAsync } from '../lib/env.js';

function buildRequest(input, ctx, method, bodyText) {
  const headers = {
    'content-length': String(new TextEncoder().encode(bodyText).length),
    'x-timezone': typeof input?.timezone === 'string' ? input.timezone : '',
    'x-telegram-init-data': '',
  };
  return {
    method,
    tgUser: ctx.initData.user,
    headers: {
      get: (name) => headers[String(name).toLowerCase()] ?? null,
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
  if (!ctx?.initData?.user?.id) {
    throw new EndpointError('Сессия Telegram истекла. Откройте приложение заново.', {
      code: 'AUTH_EXPIRED',
      status: 401,
    });
  }

  const path = String(input?.path || '/api/state');
  const method = String(input?.method || 'GET').toUpperCase();
  const query = input?.query && typeof input.query === 'object' ? input.query : {};
  const body = input?.body === undefined ? {} : input.body;
  const bodyText = JSON.stringify(body);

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
    const response = await handleApi(buildRequest(input, ctx, method, bodyText), await makeEnvAsync(), url, null);
    if (response && typeof response === 'object' && typeof response.body === 'string') {
      return JSON.parse(response.body);
    }
    return response;
  } catch (error) {
    if (error instanceof HttpError) {
      throw new EndpointError(error.message, {
        code: error.code || 'REQUEST_ERROR',
        status: error.status || 400,
      });
    }
    throw error;
  }
}
