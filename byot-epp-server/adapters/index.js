'use strict';

const mockAdapter = require('./mock');
const { aliyunDypnsAdapter } = require('./aliyun-dypns');

/**
 * Built-in SMS/Voice provider adapter registry.
 * To add a new telephony provider (e.g., Twilio, Tencent Cloud, Infobip):
 *   1. Create `./my-provider.js` exporting `{ name, async send({ channel, context, correlationId, timeoutMs, config }) }`
 *   2. Register it in `ADAPTERS` below and select it via `EPP_PROVIDER=my-provider`.
 */
const ADAPTERS = Object.freeze({
    [mockAdapter.name]: mockAdapter,
    [aliyunDypnsAdapter.name]: aliyunDypnsAdapter,
});

function getAdapter(name) {
    const key = String(name || 'mock').trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(ADAPTERS, key) ? ADAPTERS[key] : null;
}

function listAdapters() {
    return Object.keys(ADAPTERS);
}

module.exports = {
    getAdapter,
    listAdapters,
    ADAPTERS,
};
